import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, assertSuccess } from "./setup.js";
import { activateDeviceViaApi, billPayload, createProduct, createTenant, login } from "./factories.js";

const ctx = await createIntegrationContext();
if (ctx.skip) test("offline exchanges", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());
  beforeEach(() => resetDatabase(ctx.db));

  async function fixture() {
    const tenant = await createTenant(ctx.db);
    const shopId = tenant.shop.id;
    const { accessToken: token } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
    const { deviceId } = await activateDeviceViaApi(ctx, token);
    const auth = { token, headers: { "x-device-id": deviceId } };
    const product = price => createProduct(ctx.db, shopId, { defaultPricePerRateUnit: price, stockBaseQty: 10 });
    const small = await product(500);
    const large = await product(600);
    const line = product => billPayload(product, { quantity: 1 }).items[0];
    const original = assertSuccess(await ctx.post("/api/bills/confirm", billPayload(small, { quantity: 1 }), auth), 201);
    const event = {
      eventId: "exchange-1", type: "CREATE_EXCHANGE", entity_type: "bill", entity_id: "bill_ret",
      payload: {
        localBillId: "bill_ret", clientBillId: "bill_ret", idempotencyKey: "return-1",
        returnOfBillId: original.id, originalBillId: original.id, ownerPin: tenant.ownerPin,
        reason: "Changed size", refundMode: "cash", refundAmount: 500, gstMode: "inclusive",
        customerId: null, items: [{ ...line(small), originalBillItemId: original.items[0].id, hsn: null }],
        replacement: {
          localBillId: "bill_new", clientBillId: "bill_new", idempotencyKey: "replacement-1",
          items: [line(large)], payments: [{ mode: "cash", amount: 600 }],
        },
      },
    };
    const push = async (body = event) => assertSuccess(await ctx.post("/api/sync/push", { events: [body] }, auth));
    const balances = async () => {
      const stock = async product => (await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty;
      return {
        bills: await ctx.db.bill.count({ where: { shopId } }),
        payments: await ctx.db.payment.count({ where: { shopId } }),
        postings: await ctx.db.financialLedger.count({ where: { shopId } }),
        movements: await ctx.db.stockLedger.count({ where: { shopId } }),
        returned: await stock(small), replacement: await stock(large),
      };
    };
    return { push, event, shopId, balances };
  }

  test("both receipts settle once, with both mappings, even after a lost reply", async () => {
    const { push, event, balances, shopId } = await fixture();
    const first = await push();
    assert.equal(first.summary.synced, 1, JSON.stringify(first.results));
    const pair = first.results[0].result;
    assert.equal(pair.bill.grandTotal, -500);
    assert.equal(pair.replacement.bill.grandTotal, 600);
    assert.equal(pair.bill.payments[0].amount + pair.replacement.bill.payments[0].amount, 100);
    assert.equal(first.idMappings.bills.bill_ret, pair.bill.id);
    assert.equal(first.idMappings.bills.bill_new, pair.replacement.bill.id);
    const saved = await balances();
    assert.equal(saved.bills, 3);
    assert.equal(saved.movements, 3);
    assert.equal(saved.payments, 3);
    assert.deepEqual([saved.returned, saved.replacement], [10, 9]);
    event.retry_count = 2;
    const retry = await push();
    assert.equal(retry.summary.duplicates, 1);
    assert.deepEqual(retry.results[0].result, pair);
    const stored = await ctx.db.offlineSyncEvent.findFirstOrThrow({ where: { shopId, eventId: event.eventId } });
    assert.doesNotMatch(stored.requestJson + stored.resultJson, /ownerPin/i);
    event.payload.replacement.payments[0].amount = 610;
    assert.equal((await push()).summary.conflicts, 1, "changed request must not receive the saved success");
    assert.deepEqual(await balances(), saved);
  });

  for (const [mode, amount] of [["upi", 400], ["bank", 500]]) {
    test(`a ${mode} exchange records the correct balance for a ₹${amount} replacement`, async () => {
      const { push, event } = await fixture();
      event.payload.refundMode = mode;
      event.payload.replacement.items[0].ratePerRateUnit = amount;
      event.payload.replacement.payments = [{ mode, amount }];
      const response = await push();
      assert.equal(response.summary.synced, 1, JSON.stringify(response.results));
      const pair = response.results[0].result;
      const [refund, sale] = [pair.bill.payments[0], pair.replacement.bill.payments[0]];
      assert.deepEqual([refund.mode, sale.mode, refund.amount + sale.amount], [mode, mode, amount - 500]);
    });
  }

  test("a delayed offline exchange books both receipts on the till business date", async () => {
    const { push, event } = await fixture();
    event.client_created_at = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
    const response = await push();
    assert.equal(response.summary.synced, 1, JSON.stringify(response.results));
    const pair = response.results[0].result;
    assert.equal(pair.replacement.bill.businessDate, event.client_created_at);
    assert.equal(pair.bill.businessDate, event.client_created_at);
    const entries = await ctx.db.financialLedger.findMany({
      where: { billId: { in: [pair.bill.id, pair.replacement.bill.id] } },
      select: { billId: true, businessDate: true },
    });
    assert.equal(new Set(entries.map(entry => entry.billId)).size, 2);
    for (const entry of entries) assert.equal(entry.businessDate.toISOString(), event.client_created_at);
  });

  test("two submissions of the same exchange leave one pair of receipts", async () => {
    const { push, balances } = await fixture();
    const results = await Promise.all([push(), push()]);
    assert.equal(results.reduce((total, response) => total + response.summary.synced, 0), 1);
    const replay = await push();
    assert.equal(replay.summary.duplicates, 1);
    const saved = await balances();
    assert.deepEqual([saved.bills, saved.payments, saved.movements, saved.returned, saved.replacement], [3, 3, 3, 10, 9]);
  });

  test("an unavailable replacement after the refund is staged rolls back stock, receipts and money", async () => {
    const { push, event, balances, shopId } = await fixture();
    const before = await balances();
    event.payload.replacement.items[0].sellingUnitCode = "retired-size";
    const result = await push();
    assert.equal(result.results[0].code, "SELLING_UNIT_UNAVAILABLE", JSON.stringify(result.results));
    assert.equal(result.summary.conflicts, 1);
    assert.deepEqual(await balances(), before);
    assert.equal(await ctx.db.syncIdMapping.count({ where: { shopId, sourceEventId: event.eventId } }), 0);
  });

  test("a reused receipt, invalid refund amount or denied approval cannot apply either side", async () => {
    const { push, event, balances } = await fixture();
    const before = await balances();
    const bad = structuredClone(event);
    bad.payload.refundAmount = 499;
    assert.equal((await push(bad)).summary.conflicts, 1);
    const denied = structuredClone(event);
    denied.eventId = "wrong-pin";
    denied.payload.ownerPin = "9999";
    assert.equal((await push(denied)).results[0].success, false);
    assert.deepEqual(await balances(), before);
    event.eventId = "legitimate";
    assert.equal((await push()).summary.synced, 1);
    const saved = await balances();
    event.eventId = "reused-return";
    Object.assign(event.payload.replacement, { idempotencyKey: "new", localBillId: "bill_other", clientBillId: "bill_other" });
    assert.equal((await push()).summary.conflicts, 1);
    assert.deepEqual(await balances(), saved);
  });
}
