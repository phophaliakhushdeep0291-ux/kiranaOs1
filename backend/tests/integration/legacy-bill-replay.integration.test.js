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
    return resetDatabase(ctx.db);
  });

  // Observe returned payload rows. Counting queries alone misses a 100x
  // difference in the number of historic receipts decoded per push.
  let observe = null;
  let afterSale = null;
  ctx.db.$use(async (params, next) => {
    const result = await next(params);
    if (observe && params.model === "OfflineSyncEvent" && params.action === "findMany") {
      await observe(result);
    }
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

  test("only a possible alias match reloads a known receipt body", async () => {
    const { sale, push, shopId, product } = await counter();
    const [original] = await push([sale("original", "old-local-key")]);
    const historic = await ctx.db.offlineSyncEvent.findFirstOrThrow({ where: { shopId, eventId: "original" } });
    const reply = JSON.parse(historic.resultJson);
    delete reply.localBillId;
    await ctx.db.offlineSyncEvent.update({ where: { id: historic.id }, data: {
      requestJson: JSON.stringify({ payload: { bill: { local_bill_id: "old-local-key" } } }),
      resultJson: JSON.stringify(reply),
    } });
    let fullRows = 0;
    let queries = 0;
    observe = rows => {
      queries++;
      fullRows += rows.filter(r => r.requestJson != null || r.resultJson != null).length;
    };
    const fresh = Array.from({ length: 12 }, (_, i) => sale("fresh-" + i));
    try {
      const results = await push([...fresh, sale("retry-alias", "old-local-key")]);
      assert.equal(results.at(-1).bill.id, original.bill.id);
      assert.equal(await ctx.db.bill.count({ where: { shopId } }), 13);
      assert.equal(await ctx.db.payment.count({ where: { shopId } }), 13);
      assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 87);
      assert.ok(fullRows <= 2, "Re-read " + fullRows + " full receipt payloads during one push");
      assert.ok(queries <= 14, "Expected at most one additional query for the possible duplicate");
    } finally {
      observe = null;
    }
  });

  test("an alias arriving from another till between two sales prevents a second charge", async () => {
    const { sale, push, shopId, connect } = await counter();
    const sendFromPeer = await connect("register-b");
    let peerBill;
    afterSale = async () => {
      [peerBill] = await sendFromPeer([sale("from-peer", "receipt-on-peer")]);
    };
    const [first, retry] = await push([sale("warm"), sale("second-try", "receipt-on-peer")]);
    assert.notEqual(first.bill.id, peerBill.bill.id);
    assert.equal(retry.bill.id, peerBill.bill.id);
    assert.equal(await ctx.db.bill.count({ where: { shopId } }), 2);
    assert.equal(await ctx.db.payment.count({ where: { shopId } }), 2);
  });

  test("re-checks changed aliases, honours newest match and isolates shops", async () => {
    const { sale, push, shopId } = await counter();
    const other = await counter();
    const [unrelated] = await other.push([other.sale("other-shop", "foreign-alias")]);
    const [old, newer] = await push([sale("old"), sale("newer")]);
    const alias = "corrected-alias";
    afterSale = async () => {
      for (const [eventId, offset] of [["old", 1000], ["newer", 2000]]) {
        await ctx.db.offlineSyncEvent.update({
          where: { shopId_eventId: { shopId, eventId } },
          data: { requestJson: JSON.stringify({ local_bill_id: alias }), updatedAt: new Date(Date.now() + offset) },
        });
      }
    };
    const [local, retry] = await push([sale("local", "foreign-alias"), sale("retry-change", alias)]);
    assert.notEqual(local.bill.id, unrelated.bill.id);
    assert.notEqual(retry.bill.id, old.bill.id);
    assert.equal(retry.bill.id, newer.bill.id);
    assert.equal(await ctx.db.bill.count({ where: { shopId } }), 3);
  });

  test("a receipt falling out of the recent window cannot match a new sale by an old alias", async () => {
    const { sale, push, shopId } = await counter();
    const [old] = await push([sale("origin", "reused-number")]);
    afterSale = async () => {
      await ctx.db.offlineSyncEvent.createMany({ data: Array.from({ length: 100 }, (_, i) => ({
        shopId, eventId: "intervening-" + i, type: "CREATE_BILL", status: "synced",
        requestJson: JSON.stringify({ localBillId: "different-" + i }),
        resultJson: "{}", updatedAt: new Date(Date.now() + i + 1),
      })) });
    };
    const [, distinct] = await push([sale("first"), sale("distinct", "reused-number")]);
    assert.notEqual(distinct.bill.id, old.bill.id);
    assert.equal(await ctx.db.bill.count({ where: { shopId } }), 3);
  });

  test("a receipt replaced during the second read causes a fresh lookup", async () => {
    const { sale, push, shopId } = await counter();
    const [original, replacement] = await push([sale("original", "shared-number"), sale("replacement")]);
    let replaced = false;
    observe = async rows => {
      if (replaced || !rows.length || "requestJson" in rows[0]) return;
      replaced = true;
      await ctx.db.offlineSyncEvent.delete({
        where: { shopId_eventId: { shopId, eventId: "original" } },
      });
      await ctx.db.offlineSyncEvent.update({
        where: { shopId_eventId: { shopId, eventId: "replacement" } },
        data: { requestJson: JSON.stringify({ localBillId: "shared-number" }) },
      });
    };
    try {
      const [, retry] = await push([sale("warm"), sale("retry-during-repair", "shared-number")]);
      assert.ok(replaced);
      assert.notEqual(retry.bill.id, original.bill.id);
      assert.equal(retry.bill.id, replacement.bill.id);
      assert.equal(await ctx.db.payment.count({ where: { shopId } }), 3);
    } finally {
      observe = null;
    }
  });
}
