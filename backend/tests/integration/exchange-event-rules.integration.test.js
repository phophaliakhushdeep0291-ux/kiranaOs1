import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, assertSuccess } from "./setup.js";
import { activateDeviceViaApi, billPayload, createProduct, createTenant, login } from "./factories.js";

// An exchange saves two receipts and ends its own event in one transaction. These tests hold it
// to the rules every other event follows: what counts as the same event, who may end it, and
// which record a till's own id means.

const ctx = await createIntegrationContext();
if (ctx.skip) test("exchange event rules", { skip: ctx.reason }, () => {});
else {
  let beforeExchange = null;
  ctx.db.$use(async (params, next) => {
    // The first read that only an exchange makes before its transaction opens.
    if (beforeExchange && params.model === "Product" && params.action === "findFirst") {
      const callback = beforeExchange;
      beforeExchange = null;
      await callback();
    }
    return next(params);
  });
  after(() => ctx.close());
  beforeEach(() => {
    beforeExchange = null;
    return resetDatabase(ctx.db);
  });

  async function shopWithTills() {
    const tenant = await createTenant(ctx.db);
    const shopId = tenant.shop.id;
    const product = (price) => createProduct(ctx.db, shopId, { defaultPricePerRateUnit: price, stockBaseQty: 50 });
    const [small, large] = [await product(500), await product(600)];
    const line = (of) => billPayload(of, { quantity: 1 }).items[0];
    async function till(deviceId) {
      const { accessToken: token } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
      const device = await activateDeviceViaApi(ctx, token, { deviceId });
      const headers = { "x-device-id": device.deviceId };
      return async (...events) => assertSuccess(await ctx.post("/api/sync/push", { events }, { token, headers }));
    }
    const sale = (id, key = id) => ({
      eventId: `event-${key}`, type: "CREATE_BILL", entity_type: "bill", entity_id: id,
      payload: { localBillId: id, clientBillId: id, idempotencyKey: `key-${key}`, bill: billPayload(small, { quantity: 1 }) },
    });
    const exchange = (of, name = "one", ids = ["local_back", "local_new"]) => ({
      eventId: `exchange-${name}`, type: "CREATE_EXCHANGE", entity_type: "bill", entity_id: ids[0],
      payload: {
        localBillId: ids[0], clientBillId: ids[0], idempotencyKey: `back-${name}`,
        returnOfBillId: of, originalBillId: of, ownerPin: tenant.ownerPin,
        reason: "Changed size", refundMode: "cash", refundAmount: 500, gstMode: "inclusive", customerId: null,
        items: [line(small)],
        replacement: {
          localBillId: ids[1], clientBillId: ids[1], idempotencyKey: `new-${name}`,
          items: [line(large)], payments: [{ mode: "cash", amount: 600 }],
        },
      },
    });
    const cancel = (id, name) => ({
      eventId: `cancel-${name}`, type: "CANCEL_BILL", entity_type: "bill", entity_id: id, ownerPin: tenant.ownerPin,
      payload: { billId: id, localBillId: id, reason: "Typed wrong", ownerPin: tenant.ownerPin },
    });
    const books = async () => {
      const stock = async ({ id }) => (await ctx.db.product.findUniqueOrThrow({ where: { id } })).stockBaseQty;
      return {
        bills: await ctx.db.bill.count({ where: { shopId } }),
        payments: await ctx.db.payment.count({ where: { shopId } }),
        postings: await ctx.db.financialLedger.count({ where: { shopId } }),
        movements: await ctx.db.stockLedger.count({ where: { shopId } }),
        small: await stock(small),
        large: await stock(large),
      };
    };
    const event = (eventId) => ctx.db.offlineSyncEvent.findUniqueOrThrow({ where: { shopId_eventId: { shopId, eventId } } });
    return { shopId, small, large, till, sale, exchange, cancel, books, event };
  }

  const only = ({ results }) => results.at(-1);

  test("an exchange sent again with the server's ids, after a lost reply, is the same exchange", async () => {
    const { till, sale, exchange, books } = await shopWithTills();
    const push = await till("till-a");
    // The sale was made offline too, so the first send names it by the till's own id.
    const first = await push(sale("local_sale"), exchange("local_sale"));
    assert.equal(first.summary.synced, 2, JSON.stringify(first.results));
    const saved = await books();

    const again = only(await push(exchange(first.results[0].serverId)));
    assert.equal(again.status, "duplicate", JSON.stringify(again));
    assert.deepEqual(again.result, only(first).result);
    assert.deepEqual(await books(), saved);
  });

  for (const [what, change] of Object.entries({
    "another refund": (payload) => { payload.refundAmount = 400; },
    "another replacement price": (payload) => { payload.replacement.payments[0].amount = 610; },
    "another replacement quantity": (payload) => { payload.replacement.items[0].quantity = 2; },
    "another returned quantity": (payload) => { payload.items[0].quantity = 2; },
    "another refund mode": (payload) => { payload.refundMode = "upi"; payload.replacement.payments[0].mode = "upi"; },
    "another replacement receipt": (payload) => { Object.assign(payload.replacement, { localBillId: "local_x", clientBillId: "local_x" }); },
    "another returned receipt": (payload) => { Object.assign(payload, { localBillId: "local_x", clientBillId: "local_x" }); },
  })) {
    test(`an exchange that comes back with ${what} is refused and gets a review of its own`, async () => {
      const { shopId, till, sale, exchange, books, event } = await shopWithTills();
      const push = await till("till-a");
      await push(sale("local_sale"), exchange("local_sale"));
      const [saved, stored] = [await books(), await event("exchange-one")];

      const changed = exchange("local_sale");
      change(changed.payload);
      const answer = only(await push(changed));
      assert.equal(answer.status, "conflict", JSON.stringify(answer));
      assert.equal(answer.code, "SYNC_EVENT_CONTENT_CHANGED");
      assert.equal(answer.result.retryable, false);
      assert.deepEqual(await books(), saved);
      assert.deepEqual(await event("exchange-one"), stored);
      const reviews = await ctx.db.syncConflict.findMany({ where: { shopId } });
      assert.deepEqual(reviews.map((row) => [row.reasonCode, row.status]), [["SYNC_EVENT_CONTENT_CHANGED", "open"]]);
    });
  }

  test("the line that comes back is part of what an exchange says", async () => {
    const { shopId, till, sale, exchange, small } = await shopWithTills();
    const push = await till("till-a");
    const twoLines = sale("local_sale");
    twoLines.payload.bill = billPayload(small, { quantity: 2 });
    twoLines.payload.bill.items = [1, 2].map(() => ({ ...twoLines.payload.bill.items[0], quantity: 1 }));
    await push(twoLines);
    const [one, other] = await ctx.db.billItem.findMany({ where: { bill: { shopId } } });
    const naming = (id) => { const event = exchange("local_sale"); event.payload.items[0].originalBillItemId = id; return event; };
    const first = only(await push(naming(one.id)));
    assert.equal(first.status, "synced", JSON.stringify(first));
    assert.equal(only(await push(naming(one.id))).status, "duplicate");
    assert.equal(only(await push(naming(other.id))).code, "SYNC_EVENT_CONTENT_CHANGED");
  });

  test("another operation under an exchange's event id is refused, and the other way round", async () => {
    const { shopId, till, sale, exchange, books } = await shopWithTills();
    const push = await till("till-a");
    await push(sale("local_sale"), exchange("local_sale"));
    const saved = await books();
    const asSale = { ...sale("local_other"), eventId: "exchange-one" };
    const asExchange = { ...exchange("local_sale", "two", ["local_b2", "local_n2"]), eventId: "event-local_sale" };
    const { results } = await push(asSale, asExchange);
    assert.deepEqual(results.map((row) => row.code), ["SYNC_EVENT_CONTENT_CHANGED", "SYNC_EVENT_CONTENT_CHANGED"]);
    assert.deepEqual(await books(), saved);
    assert.equal(await ctx.db.syncConflict.count({ where: { shopId, status: "open" } }), 2);
  });

  test("two tills that give one id to their exchanges each keep their own receipts", async () => {
    const { till, sale, exchange, cancel, books } = await shopWithTills();
    const [a, b] = [await till("till-a"), await till("till-b")];
    const first = await a(sale("local_sale_a"), exchange("local_sale_a", "a"));
    assert.equal(only(first).status, "synced", JSON.stringify(first.results));
    const second = await b(sale("local_sale_b"), exchange("local_sale_b", "b"));
    assert.equal(only(second).status, "synced", JSON.stringify(second.results));
    assert.equal((await books()).bills, 6);

    const [mine, theirs] = [only(second).result.replacement.billId, only(first).result.replacement.billId];
    assert.equal(second.idMappings.bills.local_new, mine);
    assert.equal(first.idMappings.bills.local_new, theirs);
    const cancelled = only(await b(cancel("local_new", "b")));
    assert.equal(cancelled.status, "synced", JSON.stringify(cancelled));
    const statusOf = async (id) => (await ctx.db.bill.findUniqueOrThrow({ where: { id } })).status;
    assert.deepEqual([await statusOf(mine), await statusOf(theirs)], ["cancelled", "active"]);

    // A repeat gives each till its own receipts back.
    const repeat = await b(exchange("local_sale_b", "b"));
    assert.equal(only(repeat).status, "duplicate");
    assert.equal(repeat.idMappings.bills.local_new, mine);
  });

  test("what names an exchange that was not saved waits, and never reaches another till's receipt", async () => {
    const { till, sale, exchange, cancel } = await shopWithTills();
    const [a, b] = [await till("till-a"), await till("till-b")];
    const first = await a(sale("local_sale_a"), exchange("local_sale_a", "a"));
    const theirs = only(first).result;
    const refused = exchange("local_sale_b", "b");
    refused.payload.refundAmount = 499;
    const { results } = await b(sale("local_sale_b"), refused, cancel("local_new", "new"), cancel("local_back", "back"));
    assert.equal(results[1].success, false);
    assert.deepEqual(results.slice(2).map((row) => row.code), ["SYNC_DEPENDENCY_PENDING", "SYNC_DEPENDENCY_PENDING"], JSON.stringify(results));
    const bills = await ctx.db.bill.findMany({ where: { id: { in: [theirs.billId, theirs.replacement.billId] } } });
    assert.deepEqual(bills.map((row) => row.status), ["active", "active"]);
  });

  test("a slow attempt at an exchange answers with what the other attempt saved", async () => {
    const { shopId, till, sale, exchange, books, event } = await shopWithTills();
    const push = await till("till-a");
    const [{ serverId }] = (await push(sale("local_sale"))).results;
    let other;
    beforeExchange = async () => {
      // Two minutes have passed: the event may be taken over.
      await ctx.db.offlineSyncEvent.update({
        where: { shopId_eventId: { shopId, eventId: "exchange-one" } },
        data: { updatedAt: new Date(Date.now() - 10 * 60_000) },
      });
      other = only(await push(exchange(serverId)));
    };
    const late = only(await push(exchange(serverId)));
    assert.equal(other.status, "synced", JSON.stringify(other));
    assert.equal(late.status, "duplicate", JSON.stringify(late));
    assert.deepEqual(late.result, other.result);
    assert.equal((await books()).bills, 3);
    assert.equal((await event("exchange-one")).status, "synced");
    assert.equal(await ctx.db.syncConflict.count({ where: { shopId } }), 0);
  });
}
