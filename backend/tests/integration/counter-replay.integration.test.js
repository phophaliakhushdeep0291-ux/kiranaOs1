import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, assertSuccess } from "./setup.js";
import { activateDeviceViaApi, billPayload, createCustomer, createProduct, createTenant, login } from "./factories.js";
import { formatDateInTimeZone } from "../../src/utils/dates.js";

const ctx = await createIntegrationContext();
if (ctx.skip) test("two-counter offline sync", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());
  beforeEach(() => resetDatabase(ctx.db));

  async function shop() {
    const tenant = await createTenant(ctx.db);
    const shopId = tenant.shop.id;
    async function counter(deviceId) {
      const { accessToken: token } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
      await activateDeviceViaApi(ctx, token, { deviceId });
      const auth = { token, headers: { "x-device-id": deviceId } };
      return {
        push: async event => assertSuccess(await ctx.post("/api/sync/push", { events: [event] }, auth)),
        closing: async () => assertSuccess(await ctx.get("/api/reports/daily-closing?source=live&date=" + date, auth)),
      };
    }
    const date = formatDateInTimeZone(new Date(Date.now() - 86400000), "Asia/Kolkata");
    const a = await counter("counter-a");
    const b = await counter("counter-b");
    const customer = await createCustomer(ctx.db, shopId, { type: "udhar" });
    const product = await createProduct(ctx.db, shopId, { defaultPricePerRateUnit: 100, stockBaseQty: 10 });
    const stock = async (id = product.id) => (await ctx.db.product.findUniqueOrThrow({ where: { id } })).stockBaseQty;
    const identity = id => ({ localBillId: id, clientBillId: id, idempotencyKey: "till:" + id });
    const event = (eventId, type, payload) => ({ eventId, type, payload, client_created_at: date + "T12:00:00+05:30" });
    const sale = (id, overrides = {}) => event(id, "CREATE_BILL", {
      ...identity(id), bill: { ...billPayload(product, { quantity: 1, ...overrides }), ...identity(id) },
    });
    const refund = (id, bill, itemProduct = product) => event(id, "SALE_RETURN", {
      ...identity(id), ownerPin: tenant.ownerPin, refundMode: "cash", reason: "Changed size",
      returnOfBillId: bill.id,
      items: [{ ...billPayload(itemProduct, { quantity: 1 }).items[0], originalBillItemId: bill.items[0].id }],
    });
    const collect = id => event(id, "UDHAR_PAYMENT", {
      customerId: customer.id, idempotencyKey: id, localLedgerEntryId: "ledger-" + id,
      payment: { amount: 75, mode: "cash", idempotencyKey: id },
    });
    return { a, b, sale, refund, stock, shopId, customer, collect };
  }

  function synced(response) {
    assert.equal(response.summary.synced, 1, JSON.stringify(response.results));
    return response.results[0].result;
  }

  function conflict(response, code) {
    assert.equal(response.summary.conflicts, 1, JSON.stringify(response.results));
    const [rejected] = response.results;
    assert.equal(rejected.code, code);
    assert.equal(rejected.result.retryable, false);
    assert.ok(rejected.result.conflict_id);
  }

  async function postingCounts(shopId) {
    const query = { where: { shopId } };
    return {
      bills: await ctx.db.bill.count(query),
      payments: await ctx.db.payment.count(query),
      financial: await ctx.db.financialLedger.count(query),
      stock: await ctx.db.stockLedger.count(query),
    };
  }

  test("identical sales survive simultaneous sync and a lost acknowledgement cannot repost either sale", async () => {
    const { a, b, sale, stock, shopId } = await shop();
    const first = sale("sale-a");
    const second = sale("sale-b");
    const results = await Promise.all([a.push(first), b.push(second)]);
    const [left, right] = results.map(synced);
    assert.notEqual(left.bill.id, right.bill.id);
    const posted = await postingCounts(shopId);
    const retry = await Promise.all([a.push(first), b.push(second)]);
    for (const result of retry) assert.equal(result.summary.duplicates, 1);
    assert.deepEqual(await postingCounts(shopId), posted);
    assert.equal(posted.bills, 2);
    assert.equal(await stock(), 8);
    assert.equal((await a.closing()).expectedCashPaise, 20000);
  });

  test("resending the same refund from a recovered counter posts once even while the original retries", async () => {
    const { a, b, sale, refund, stock, shopId } = await shop();
    const { bill } = synced(await a.push(sale("original")));
    const returned = refund("shared-return", bill);
    const replies = await Promise.all([a.push(returned), b.push(returned)]);
    assert.equal(replies.filter(r => r.summary.synced === 1).length, 1);
    const saved = synced(replies.find(r => r.summary.synced === 1));
    const other = replies.find(r => !r.summary.synced).results[0];
    assert.ok(["SYNC_EVENT_IN_PROGRESS", "ALREADY_SYNCED"].includes(other.code), other.code);
    const posted = await postingCounts(shopId);
    const replay = await b.push(returned);
    assert.equal(replay.summary.duplicates, 1);
    assert.equal(replay.results[0].result.billId, saved.billId);
    assert.deepEqual(await postingCounts(shopId), posted);
    assert.equal(posted.bills, 2);
    assert.equal(await stock(), 10);
    assert.equal((await b.closing()).expectedCashPaise, 0);
  });

  test("only one counter can return the final unit of a sale", async () => {
    const { a, b, sale, refund, stock, shopId } = await shop();
    const { bill } = synced(await a.push(sale("original")));
    const results = await Promise.all([a.push(refund("refund-a", bill)), b.push(refund("refund-b", bill))]);
    assert.equal(results.filter(r => r.summary.synced === 1).length, 1);
    conflict(results.find(r => !r.summary.synced), "RETURN_EXCEEDS_ORIGINAL_SALE");
    assert.equal(await ctx.db.bill.count({ where: { shopId, returnOfBillId: bill.id } }), 1);
    assert.equal(await stock(), 10);
    assert.equal((await b.closing()).expectedCashPaise, 0);
  });

  test("two offline collections cannot jointly exceed the outstanding udhar", async () => {
    const { a, b, sale, customer, collect, shopId } = await shop();
    synced(await a.push(sale("credit-sale", {
      customerId: customer.id, customerName: customer.name, buyerPaidAmount: 0, payments: [{ mode: "credit", amount: 100 }],
    })));
    const results = await Promise.all([a.push(collect("payment-a")), b.push(collect("payment-b"))]);
    assert.equal(results.filter(r => r.summary.synced === 1).length, 1);
    conflict(results.find(r => !r.summary.synced), "UDHAR_PAYMENT_EXCEEDS_OUTSTANDING");
    assert.equal(await ctx.db.udharLedger.count({ where: { shopId, customerId: customer.id, type: "payment" } }), 1);
    assert.equal((await ctx.db.customer.findUniqueOrThrow({ where: { id: customer.id } })).udharAmount, 25);
    assert.equal((await b.closing()).expectedCashPaise, 7500);
  });

  test("a second till cannot refund a different product under the first till's receipt line", async () => {
    const { a, b, sale, refund, stock, shopId } = await shop();
    const { bill } = synced(await a.push(sale("original")));
    const other = await createProduct(ctx.db, shopId, { defaultPricePerRateUnit: 100, stockBaseQty: 5 });
    const posted = await postingCounts(shopId);
    const result = await b.push(refund("wrong-product", bill, other));
    conflict(result, "RETURN_PRODUCT_MISMATCH");
    const replay = await b.push(refund("wrong-product", bill, other));
    conflict(replay, "RETURN_PRODUCT_MISMATCH");
    assert.equal(replay.results[0].result.conflict_id, result.results[0].result.conflict_id);
    assert.deepEqual(await postingCounts(shopId), posted);
    assert.equal(await ctx.db.bill.count({ where: { shopId, returnOfBillId: bill.id } }), 0);
    assert.equal(await stock(), 9);
    assert.equal(await stock(other.id), 5);
    assert.equal((await b.closing()).expectedCashPaise, 10000);
    synced(await b.push(refund("corrected", bill)));
    assert.equal(await stock(), 10);
    assert.equal((await a.closing()).expectedCashPaise, 0);
  });

  test("an incorrect return line also blocks the replacement side of an offline exchange", async () => {
    const { a, b, sale, refund, stock, shopId } = await shop();
    const { bill } = synced(await a.push(sale("original")));
    const other = await createProduct(ctx.db, shopId, { defaultPricePerRateUnit: 100, stockBaseQty: 5 });
    const posted = await postingCounts(shopId);
    const exchange = refund("exchange", bill, other);
    exchange.type = "CREATE_EXCHANGE";
    exchange.payload.refundAmount = 100;
    exchange.payload.replacement = sale("replacement").payload.bill;
    conflict(await b.push(exchange), "RETURN_PRODUCT_MISMATCH");
    assert.deepEqual(await postingCounts(shopId), posted);
    assert.equal(await stock(), 9);
    assert.equal(await stock(other.id), 5);
    assert.equal((await b.closing()).expectedCashPaise, 10000);
  });

  test("a receipt line alone still works when the counter omits the product ID", async () => {
    const { a, b, sale, refund, stock } = await shop();
    const { bill } = synced(await a.push(sale("original")));
    const legacy = refund("legacy", bill);
    delete legacy.payload.items[0].productId;
    synced(await b.push(legacy));
    assert.equal(await stock(), 10);
    assert.equal((await a.closing()).expectedCashPaise, 0);
  });
}
