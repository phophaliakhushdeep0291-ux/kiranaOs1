import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, assertSuccess, assertFailure } from "./setup.js";
import { createTenant, createProduct, createCustomer, login, billPayload } from "./factories.js";

const ctx = await createIntegrationContext();
if (ctx.skip) test("sale identity", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());
  beforeEach(() => resetDatabase(ctx.db));

  async function setup() {
    const { shop, ownerMobile, ownerPassword, ownerPin } = await createTenant(ctx.db);
    const shopId = shop.id;
    const product = await createProduct(ctx.db, shopId, { stockBaseQty: 10, defaultPricePerRateUnit: 50 });
    const { accessToken } = await login(ctx, ownerMobile, ownerPassword, { device: { deviceId: "counter-a" } });
    const auth = { token: accessToken, headers: { "x-device-id": "counter-a" } };
    const body = (overrides = {}) => ({
      ...billPayload(product, { quantity: 1, ...overrides }), clientBillId: "sale-a", idempotencyKey: "key-a",
    });
    const event = (eventId, bill = body()) => ({
      eventId, type: "CREATE_BILL", payload: { localBillId: bill.clientBillId, bill },
    });
    const push = async (...events) => assertSuccess(await ctx.post("/api/sync/push", { events }, auth)).results;
    const confirm = bill => ctx.post("/api/bills/confirm", bill, auth);
    async function checkOriginal() {
      const where = { shopId };
      assert.equal(await ctx.db.bill.count({ where }), 1);
      assert.equal(await ctx.db.stockLedger.count({ where: { ...where, action: "sale" } }), 1);
      const payments = await ctx.db.payment.findMany({ where, select: { mode: true, amount: true } });
      assert.deepEqual(payments, [{ mode: "cash", amount: 50 }]);
      assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 9);
    }
    return { shopId, ownerPin, product, body, event, push, confirm, checkOriginal };
  }

  function mismatch(row) {
    assert.deepEqual([row.status, row.success, row.code, row.result?.retryable, row.serverId],
      ["conflict", false, "IDEMPOTENCY_KEY_REUSED", false, null]);
    assert.ok(!row.bill && !row.result?.bill, "a different sale must never receive the old receipt");
  }

  test("a changed quantity under the same event cannot consume the original receipt", async () => {
    const { push, event, body, checkOriginal, shopId } = await setup();
    const [original] = await push(event("first"));
    assert.equal(original.status, "synced");
    const where = { shopId_eventId: { shopId, eventId: "first" } };
    const before = await ctx.db.offlineSyncEvent.findUniqueOrThrow({ where });
    const [changed, valid] = await push(event("first", body({ quantity: 2 })), event("first"));
    mismatch(changed);
    assert.equal(valid.status, "duplicate");
    assert.equal(valid.bill.id, original.bill.id);
    assert.deepEqual(await ctx.db.offlineSyncEvent.findUniqueOrThrow({ where }), before);
    await checkOriginal();
  });

  test("a new event reusing a sale key for another tender conflicts even after sync history expires", async () => {
    const { push, event, body, checkOriginal, shopId } = await setup();
    const [original] = await push(event("first"));
    await ctx.db.offlineSyncEvent.deleteMany({ where: { shopId } });
    const wrong = event("different", body({ payments: [{ mode: "upi", amount: 50 }] }));
    const [changed, valid] = await push(wrong, event("retry"));
    mismatch(changed);
    assert.ok(changed.result.conflict_id);
    mismatch((await push(wrong))[0]);
    assert.equal(valid.bill.id, original.bill.id);
    await checkOriginal();
  });

  test("a legacy local number cannot silently merge two different products at the same price", async () => {
    const { push, event, body, checkOriginal, shopId } = await setup();
    const other = await createProduct(ctx.db, shopId, { stockBaseQty: 20, defaultPricePerRateUnit: 50 });
    const changed = event("different", { ...body(), ...billPayload(other, { quantity: 1 }), clientBillId: "sale-b", idempotencyKey: "key-b" });
    changed.payload.localBillId = "old-number";
    const original = event("first");
    original.payload.localBillId = "old-number";
    const [first, second] = await push(original, changed);
    assert.equal(first.status, "synced");
    mismatch(second);
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: other.id } })).stockBaseQty, 20);
    await checkOriginal();
  });

  test("online confirmation rejects a changed bill and still accepts the exact retry", async () => {
    const { confirm, body, checkOriginal } = await setup();
    const original = assertSuccess(await confirm(body()), 201);
    assert.equal(assertFailure(await confirm(body({ quantity: 2 })), 409).code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal(assertSuccess(await confirm(body()), 201).id, original.id);
    await checkOriginal();
  });

  test("a recovered till can replace local IDs and reorder split tenders", async () => {
    const { shopId, product, push, event, body } = await setup();
    const customer = await createCustomer(ctx.db, shopId);
    const tender = [{ mode: "cash", amount: 20 }, { mode: "upi", amount: 30, upiReference: "123456789123" }];
    await ctx.db.syncIdMapping.createMany({ data: [
      { shopId, entityType: "product", localId: "product_local", serverId: product.id },
      { shopId, entityType: "customer", localId: "customer_local", serverId: customer.id },
    ] });
    const local = body({ customerId: "customer_local", payments: tender });
    local.items[0].productId = "product_local";
    const [original] = await push(event("first", local));
    assert.equal(original.status, "synced");
    const resolved = body({ customerId: customer.id, payments: [...tender].reverse() });
    const retries = await push(event("first", resolved), event("rebuilt", resolved), event("local-again", local));
    assert.deepEqual(retries.map(r => r.status), ["duplicate", "synced", "synced"]);
    for (const row of retries) assert.equal(row.bill.id, original.bill.id);
    const differentReference = structuredClone(resolved);
    differentReference.payments[0].upiReference = "123456789124";
    mismatch((await push(event("changed-utr", differentReference)))[0]);
    const changed = body({ customerId: customer.id, payments: [{ mode: "cash", amount: 30 }, { ...tender[1], amount: 20 }] });
    mismatch((await push(event("different-split", changed)))[0]);
    assert.equal(await ctx.db.payment.count({ where: { shopId } }), 2);
    assert.equal(await ctx.db.stockLedger.count({ where: { shopId, action: "sale" } }), 1);
  });

  test("legacy and separate credit agree, changing the debtor conflicts", async () => {
    const { shopId, push, event, body } = await setup();
    const customer = await createCustomer(ctx.db, shopId, { type: "udhar" });
    const other = await createCustomer(ctx.db, shopId, { type: "udhar" });
    const legacy = body({ customerId: customer.id, buyerPaidAmount: 0, payments: [{ mode: "credit", amount: 50 }] });
    const current = { ...legacy, payments: [], creditAmount: 50 };
    const [original, replay, changed] = await push(event("first", legacy), event("again", current),
      event("another", { ...current, customerId: other.id }));
    assert.equal(original.status, "synced");
    assert.equal(replay.bill.id, original.bill.id);
    mismatch(changed);
    const ledger = await ctx.db.udharLedger.findMany({ where: { shopId }, select: { customerId: true, amount: true } });
    assert.deepEqual(ledger, [{ customerId: customer.id, amount: 50 }]);
  });

  test("reordered equal-value lines must still match each product exactly once", async () => {
    const { shopId, push, event, body } = await setup();
    const other = await createProduct(ctx.db, shopId, { stockBaseQty: 20, defaultPricePerRateUnit: 50 });
    const two = body({ quantity: 2 });
    two.items = [body().items[0], billPayload(other, { quantity: 1 }).items[0]];
    const [original, reordered, changed] = await push(event("first", two), event("again", { ...two, items: [...two.items].reverse() }),
      event("different", { ...two, items: [two.items[0], two.items[0]] }));
    assert.equal(original.status, "synced");
    assert.equal(reordered.bill.id, original.bill.id);
    mismatch(changed);
  });

  test("a posted event cannot switch operation or remap a new bill", async () => {
    const { push, event, body, shopId, checkOriginal } = await setup();
    const [original] = await push(event("first"));
    assert.equal(original.status, "synced");
    mismatch((await push({ eventId: "first", type: "CREATE_EXPENSE", payload: { amount: 50 } }))[0]);
    mismatch((await push(event("first", { ...body(), clientBillId: "other", idempotencyKey: "key-other" })))[0]);
    assert.equal(await ctx.db.syncIdMapping.count({ where: { shopId, localId: "other" } }), 0);
    await checkOriginal();
  });

  // The app closed before the reply, and the next pull brought the receipt in. From
  // then on the till names it by our id, and may still have the original to resend.
  test("a till that pulled the receipt first can resend the sale and its return under our id", async () => {
    const { push, event, product, shopId, ownerPin } = await setup();
    const renamed = (row, id) => {
      const copy = structuredClone(row);
      copy.payload.localBillId = id;
      (copy.payload.bill ?? copy.payload).clientBillId = id;
      return copy;
    };
    const [sale] = await push(event("first"));
    const refund = { eventId: "return", type: "SALE_RETURN", payload: {
      localBillId: "return-a", clientBillId: "return-a", idempotencyKey: "key-return", returnOfBillId: sale.bill.id, refundMode: "cash", ownerPin,
      items: [{ originalBillItemId: sale.bill.items[0].id, productId: product.id, name: product.name, quantity: 1,
        enteredUnit: "piece", ratePerRateUnit: 50, damaged: false }],
    } };
    const [note] = await push(refund);
    assert.deepEqual([sale.status, note.status], ["synced", "synced"]);

    for (const expired of [false, true]) {
      if (expired) await ctx.db.offlineSyncEvent.deleteMany({ where: { shopId } });
      const [saleAgain, noteAgain] = await push(renamed(event("first"), sale.bill.id), renamed(refund, note.bill.id));
      assert.deepEqual([saleAgain.success, noteAgain.success], [true, true]);
      assert.deepEqual([saleAgain.bill.id, noteAgain.bill.id], [sale.bill.id, note.bill.id]);
    }
    // Our id for some other receipt is still a different transaction.
    mismatch((await push(renamed(event("first"), note.bill.id)))[0]);
    mismatch((await push(renamed(refund, sale.bill.id)))[0]);

    const where = { shopId };
    assert.equal(await ctx.db.bill.count({ where }), 2);
    assert.equal(await ctx.db.payment.count({ where }), 2);
    assert.equal(await ctx.db.stockLedger.count({ where: { ...where, action: { in: ["sale", "return"] } } }), 2);
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 10);
  });

  test("two racing confirmations with one key and different carts cannot both succeed", async () => {
    const { confirm, body, shopId, product } = await setup();
    const requests = [body(), body({ quantity: 2 })];
    const responses = await Promise.all(requests.map(confirm));
    const winner = responses.findIndex(r => r.status === 201);
    assert.ok(winner >= 0);
    assert.equal(assertFailure(responses[1 - winner], 409).code, "IDEMPOTENCY_KEY_REUSED");
    const expected = requests[winner].items[0].quantity;
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 10 - expected);
    const payments = await ctx.db.payment.findMany({ where: { shopId }, select: { amount: true } });
    assert.deepEqual(payments, [{ amount: 50 * expected }]);
  });
}
