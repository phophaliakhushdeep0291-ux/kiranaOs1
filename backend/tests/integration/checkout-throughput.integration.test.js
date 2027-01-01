import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createIntegrationContext, resetDatabase, assertSuccess, TEST_DATABASE_URL } from "./setup.js";
import { createTenant, createProduct, login, billPayload } from "./factories.js";
import { pushSaleBatch } from "./push-sale-batch.js";

const ctx = await createIntegrationContext();
if (ctx.skip) test("sequential checkout", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());

  // Guard the access paths without imposing a machine-dependent latency threshold.
  // A shop-only index can still look like a SEARCH while reading the entire ledger.
  if (TEST_DATABASE_URL.startsWith("file:")) {
    test("SQLite offline replay seeks recent sale events and a single bill's movements in order", async () => {
      const events = await ctx.db.$queryRaw`
        EXPLAIN QUERY PLAN SELECT * FROM "OfflineSyncEvent"
        WHERE "shopId" = ${"shop"} AND "type" = ${"CREATE_BILL"} AND "status" = ${"synced"}
        ORDER BY "updatedAt" DESC LIMIT 100`;
      const movements = await ctx.db.$queryRaw`
        EXPLAIN QUERY PLAN SELECT * FROM "StockLedger"
        WHERE "shopId" = ${"shop"} AND "billId" = ${"bill"} AND "action" = ${"sale"}
        ORDER BY "createdAt" ASC`;
      const plan = rows => rows.map(row => row.detail).join("\n");
      assert.match(plan(events), /SEARCH .*shopId=\? AND type=\? AND status=\?/);
      assert.match(plan(movements), /SEARCH .*shopId=\? AND billId=\? AND action=\?/);
      assert.doesNotMatch(plan([...events, ...movements]), /TEMP B-TREE/i);
    });
  } else {
    // Small fixtures may legitimately use a sequential scan in PostgreSQL.
    // Check the migrated access path instead of forcing a planner decision.
    test("PostgreSQL has the ordered offline replay index after migration", async () => {
      const rows = await ctx.db.$queryRaw`
        SELECT indexdef FROM pg_indexes
        WHERE schemaname = current_schema() AND tablename = 'OfflineSyncEvent'
          AND indexname = 'OfflineSyncEvent_shopId_type_status_updatedAt_idx'`;
      assert.equal(rows.length, 1);
      assert.ok(rows[0].indexdef.replaceAll('"', '').includes('(shopId, type, status, updatedAt DESC)'));
    });
  }

  test("100 consecutive cash checkouts and a lost response preserve receipts, cash and stock", async t => {
    await resetDatabase(ctx.db);
    const tenant = await createTenant(ctx.db);
    const shopId = tenant.shop.id;
    const product = await createProduct(ctx.db, shopId, { stockBaseQty: 150, defaultPricePerRateUnit: 50 });
    const auth = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
    const confirm = body => ctx.post("/api/bills/confirm", body, { token: auth.accessToken });
    const payloads = Array.from({ length: 100 }, () => ({
      ...billPayload(product, { quantity: 1 }), clientBillId: randomUUID(),
    }));
    const ids = new Set();
    const timings = [];
    const start = performance.now();
    for (const body of payloads) {
      const sent = performance.now();
      const result = await confirm(body);
      timings.push(performance.now() - sent);
      const bill = assertSuccess(result, 201);
      assert.equal(bill.grandTotal, 50);
      ids.add(bill.id);
    }
    const elapsed = performance.now() - start;
    assert.equal(ids.size, 100);
    // Retry the first request after the entire queue drains, outside the timed sample.
    assert.equal(assertSuccess(await confirm(payloads[0]), 201).id, ids.values().next().value);
    const bills = await ctx.db.bill.findMany({ where: { shopId }, select: { id: true, billNo: true } });
    assert.equal(bills.length, 100);
    assert.deepEqual(new Set(bills.map(bill => bill.id)), ids);
    assert.equal(new Set(bills.map(bill => bill.billNo)).size, 100);
    const payments = await ctx.db.payment.findMany({ where: { bill: { shopId } } });
    assert.equal(payments.length, 100);
    assert.deepEqual(new Set(payments.map(p => p.billId)), ids);
    assert.ok(payments.every(p => p.mode === "cash" && p.status === "confirmed" && p.amount === 50));
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 50);

    // Keep machine-dependent timings diagnostic. Correctness is the release condition.
    timings.sort((a, b) => a - b);
    t.diagnostic(`100 sequential HTTP confirmations (ms) total=${elapsed.toFixed(1)} p50=${timings[49].toFixed(1)} p95=${timings[94].toFixed(1)} max=${timings[99].toFixed(1)}`);
  });
}

// Opt in with ARTHA_VOLUME_TEST=1 on the isolated integration runner.
// Keep this separate from the short, always-on sequential latency check.
if (!ctx.skip && process.env.ARTHA_VOLUME_TEST === "1") {
  test("two simultaneous tills recover 10,000 distinct sales with overlapping retries", async t => {
    await resetDatabase(ctx.db);
    const tenant = await createTenant(ctx.db);
    const shopId = tenant.shop.id;
    const product = await createProduct(ctx.db, shopId, { stockBaseQty: 10_100, defaultPricePerRateUnit: 50 });
    const batch = 50;
    async function makeTill(deviceId) {
      const { accessToken: token } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword, {
        device: { deviceId, deviceName: deviceId, deviceType: "desktop" },
      });
      return async (offset, replay) => {
        const events = Array.from({ length: batch }, (_, i) => {
          const id = deviceId + "-" + (offset + i);
          const identity = { localBillId: id, clientBillId: id, idempotencyKey: id };
          return { eventId: id, type: "CREATE_BILL", payload: {
            ...identity, bill: { ...billPayload(product, { quantity: 1 }), ...identity },
          } };
        });
        const auth = { token, headers: { "x-device-id": deviceId } };
        await pushSaleBatch(ctx, auth, events, 0, t);
        if (replay) await pushSaleBatch(ctx, auth, events, batch, t);
      };
    }
    const first = await makeTill("volume-first");
    const second = await makeTill("volume-second");
    const start = performance.now();
    for (let offset = 0; offset < 5000; offset += batch) {
      await Promise.all([first(offset, offset % 500 === 0), second(offset, offset % 500 === 0)]);
      if ((offset + batch) % 500 === 0) t.diagnostic("Recorded " + (offset + batch) * 2 + " sales");
    }
    const elapsed = performance.now() - start;
    const bills = await ctx.db.bill.findMany({ where: { shopId }, select: {
      id: true, deviceId: true, clientBillId: true, billNo: true, grandTotal: true,
    } });
    assert.equal(bills.length, 10000);
    assert.equal(new Set(bills.map(row => row.billNo)).size, 10000);
    const deviceById = new Map(bills.map(row => [row.clientBillId, row.deviceId]));
    for (const device of ["volume-first", "volume-second"]) {
      for (let i = 0; i < 5000; i++) assert.equal(deviceById.get(device + "-" + i), device);
    }
    assert.ok(bills.every(row => row.grandTotal === 50));
    const payments = await ctx.db.payment.findMany({ where: { bill: { shopId } },
      select: { billId: true, amount: true, mode: true, status: true } });
    assert.equal(payments.length, bills.length);
    assert.deepEqual(new Set(payments.map(row => row.billId)), new Set(bills.map(row => row.id)));
    assert.ok(payments.every(row => row.amount === 50 && row.mode === "cash" && row.status === "confirmed"));
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 100);
    t.diagnostic(`10,000 sales and 1,000 repeated events in ${(elapsed / 1000).toFixed(2)} seconds`);
  });
}
