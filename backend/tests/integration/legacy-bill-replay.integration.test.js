import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, assertSuccess } from "./setup.js";
import { createTenant, createProduct, login, billPayload } from "./factories.js";

const ctx = await createIntegrationContext();
if (ctx.skip) test("legacy bill replay", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());
  beforeEach(() => {
    afterSale = null;
    eventsRead = null;
    return resetDatabase(ctx.db);
  });

  // Count the rows of earlier events that a push reads. Counting queries alone misses a 100x
  // difference in the number of historic receipts decoded per push.
  let eventsRead = null;
  let afterSale = null;
  ctx.db.$use(async (params, next) => {
    const result = await next(params);
    if (eventsRead !== null && params.model === "OfflineSyncEvent" && params.action === "findMany") eventsRead += result.length;
    // Interleave a competing write only after the first sale has committed.
    if (afterSale && params.model === "OfflineSyncEvent" && params.action === "update"
        && params.args.data.status === "synced") {
      const callback = afterSale;
      afterSale = null;
      await callback();
    }
    return result;
  });

  async function counter() {
    const { shop, ownerMobile, ownerPassword } = await createTenant(ctx.db);
    const product = await createProduct(ctx.db, shop.id, { stockBaseQty: 100, defaultPricePerRateUnit: 50 });
    const sale = (id, localBillId = id) => ({
      eventId: id, type: "CREATE_BILL",
      payload: { localBillId, clientBillId: id, idempotencyKey: "key-" + id, bill: billPayload(product, { quantity: 1 }) },
    });
    async function connect(deviceId) {
      const { accessToken: token } = await login(ctx, ownerMobile, ownerPassword, { device: { deviceId } });
      const auth = { token, headers: { "x-device-id": deviceId } };
      return async events => {
        const { summary, results } = assertSuccess(await ctx.post("/api/sync/push", { events }, auth));
        assert.equal(summary.synced, events.length, JSON.stringify(results));
        return results.map(r => r.result);
      };
    }
    return { shopId: shop.id, sale, push: await connect("register-a"), product, connect };
  }

  // A sale is known by its own key, or by its till and client id. The till has sent all three since
  // its first version, and makes the key from the client id, so a retry always brings the same ones.
  // A short local number is not such a name: two sales may share it, and both are real.
  // `bill-cross-counter.integration.test.js` has the full list of cases.

  test("a push of new sales reads no earlier receipt, and a shared local number is not a retry", async () => {
    const { sale, push, shopId, product } = await counter();
    const [original] = await push([sale("original", "old-local-key")]);
    eventsRead = 0;
    const fresh = Array.from({ length: 12 }, (_, i) => sale("fresh-" + i));
    const results = await push([...fresh, sale("own-key", "old-local-key")]);
    assert.equal(eventsRead, 0);
    assert.notEqual(results.at(-1).bill.id, original.bill.id);
    assert.equal(await ctx.db.bill.count({ where: { shopId } }), 14);
    assert.equal(await ctx.db.payment.count({ where: { shopId } }), 14);
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 86);

    // The same sale again, under a new event: the first receipt, and nothing moves.
    const [retry] = await push([{ ...sale("original", "old-local-key"), eventId: "original-again" }]);
    assert.equal(retry.bill.id, original.bill.id);
    assert.equal(await ctx.db.bill.count({ where: { shopId } }), 14);
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 86);
  });

  test("another till's sale that arrives between two sales does not swallow the second", async () => {
    const { sale, push, shopId, connect } = await counter();
    const sendFromPeer = await connect("register-b");
    let peerBill;
    afterSale = async () => {
      [peerBill] = await sendFromPeer([sale("from-peer", "receipt-7")]);
    };
    const [first, second] = await push([sale("warm"), sale("mine", "receipt-7")]);
    assert.equal(new Set([first.bill.id, second.bill.id, peerBill.bill.id]).size, 3);
    assert.equal(await ctx.db.bill.count({ where: { shopId } }), 3);
    assert.equal(await ctx.db.payment.count({ where: { shopId } }), 3);
  });

  test("what an old event says of its local number, here or in another shop, answers no new sale", async () => {
    const { sale, push, shopId } = await counter();
    const other = await counter();
    const [unrelated] = await other.push([other.sale("other-shop", "foreign-number")]);
    const [old] = await push([sale("old")]);
    await ctx.db.offlineSyncEvent.update({
      where: { shopId_eventId: { shopId, eventId: "old" } },
      data: { requestJson: JSON.stringify({ local_bill_id: "corrected-number" }) },
    });
    const sold = await push([sale("local", "foreign-number"), sale("new", "corrected-number")]);
    for (const { bill } of sold) assert.ok(![old.bill.id, unrelated.bill.id].includes(bill.id));
    assert.equal(await ctx.db.bill.count({ where: { shopId } }), 3);
  });
}
