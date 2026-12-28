import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, assertSuccess } from "./setup.js";
import { createTenant, createProduct, login, billPayload } from "./factories.js";
import { formatDateInTimeZone } from "../../src/utils/dates.js";

const ctx = await createIntegrationContext();
if (ctx.skip) test("long offline recovery", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());

  test("two tills recover 30 business days after an interrupted upload and lost acknowledgements", async t => {
    await resetDatabase(ctx.db);
    const tenant = await createTenant(ctx.db);
    const shopId = tenant.shop.id;
    const product = await createProduct(ctx.db, shopId, { stockBaseQty: 150, defaultPricePerRateUnit: 50 });
    const now = Date.now();
    const dates = Array.from({ length: 30 }, (_, i) =>
      formatDateInTimeZone(new Date(now - (30 - i) * 86_400_000), "Asia/Kolkata"));
    async function till(deviceId) {
      const { accessToken: token } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword, {
        device: { deviceId, deviceName: deviceId, deviceType: "desktop" },
      });
      const auth = { token, headers: { "x-device-id": deviceId } };
      // Exercise both sides of local midnight, where the UTC date alone is wrong.
      const queue = dates.flatMap(date => ["00:01", "23:59"].map(time => {
        const id = [deviceId, date, time].join("-");
        const identity = { localBillId: id, clientBillId: id, idempotencyKey: id };
        return {
          eventId: id, type: "CREATE_BILL", client_created_at: date + "T" + time + ":00+05:30",
          payload: { ...identity, bill: { ...billPayload(product, { quantity: 1 }), ...identity } },
        };
      }));
      return { deviceId, queue, auth, async push(events, duplicates) {
        const result = assertSuccess(await ctx.post("/api/sync/push", { events }, auth));
        const diagnostic = JSON.stringify(result.summary);
        assert.equal(result.summary.synced, events.length - duplicates, diagnostic);
        assert.equal(result.summary.duplicates, duplicates, diagnostic);
      } };
    }
    const a = await till("counter-morning");
    const b = await till("counter-evening");
    const start = performance.now();
    await Promise.all([a.push(a.queue.slice(0, 20), 0), b.push(b.queue, 0)]);
    // A restarts from the beginning. B resends its entire already accepted queue.
    await Promise.all([a.push(a.queue, 20), b.push(b.queue, 60)]);
    const elapsed = performance.now() - start;
    const bills = await ctx.db.bill.findMany({ where: { shopId }, select: {
      clientBillId: true, deviceId: true, billNo: true, businessDate: true, grandTotal: true,
      payments: { select: { mode: true, amount: true, status: true } },
    } });
    assert.equal(bills.length, 120);
    assert.equal(new Set(bills.map(b => b.billNo)).size, 120);
    const byId = new Map(bills.map(row => [row.clientBillId, row]));
    for (const { deviceId, queue } of [a, b]) {
      for (const event of queue) {
        const row = byId.get(event.eventId);
        assert.ok(row, event.eventId);
        assert.equal(row.deviceId, deviceId);
        assert.equal(row.businessDate.toISOString(), new Date(event.client_created_at).toISOString());
        assert.equal(row.grandTotal, 50);
        assert.deepEqual(row.payments, [{ mode: "cash", amount: 50, status: "confirmed" }]);
      }
    }
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 30);
    for (const date of dates) {
      const report = assertSuccess(await ctx.get("/api/reports/daily-closing?source=live&date=" + date, a.auth));
      assert.equal(report.expectedCashPaise, 20000, date);
    }
    t.diagnostic(`120 offline sales and 80 repeated events synced in ${elapsed.toFixed(1)} ms`);
  });
}
