import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createIntegrationContext, resetDatabase, assertSuccess } from "./setup.js";
import { createTenant, createProduct, login, billPayload } from "./factories.js";

const ctx = await createIntegrationContext();
if (ctx.skip) test("sequential checkout", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());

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
