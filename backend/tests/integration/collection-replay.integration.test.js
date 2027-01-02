import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { assertFailure, assertSuccess, createIntegrationContext, resetDatabase } from "./setup.js";
import { createCustomer, createTenant, login } from "./factories.js";
import { formatDateInTimeZone } from "../../src/utils/dates.js";

const ctx = await createIntegrationContext();
if (ctx.skip) test("collection replay", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());
  beforeEach(() => resetDatabase(ctx.db));

  async function scenario() {
    const tenant = await createTenant(ctx.db);
    const shopId = tenant.shop.id;
    const customer = await createCustomer(ctx.db, shopId, { type: "udhar", udharAmount: 500 });
    const customerId = customer.id;
    const date = formatDateInTimeZone(new Date(), "Asia/Kolkata");
    async function till(deviceId) {
      const { accessToken } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword, { device: { deviceId } });
      const auth = { token: accessToken, headers: { "x-device-id": deviceId } };
      return {
        push: async (...events) => assertSuccess(await ctx.post("/api/sync/push", { events }, auth)).results,
        pay: (body, id = customerId) => ctx.post("/api/customers/" + id + "/udhar-payment", body, auth),
        closing: async () => assertSuccess(await ctx.get("/api/reports/daily-closing?source=live&date=" + date, auth)),
      };
    }
    const a = await till("counter-a");
    const b = await till("counter-b");
    function payment(id = "one", patch = {}) {
      return { amount: 200, mode: "cash", localLedgerEntryId: "ledger_" + id, idempotencyKey: "collect:" + id, ...patch };
    }
    function collect(id = "one", patch = {}) {
      const body = payment(id);
      return {
        eventId: "event-" + id, type: "UDHAR_PAYMENT",
        payload: { customerId, idempotencyKey: body.idempotencyKey, localLedgerEntryId: body.localLedgerEntryId,
          localPaymentId: "payment_" + id, payment: body, ...patch },
      };
    }
    function reverse(ledgerEntryId) {
      return { eventId: "undo", type: "REVERSE_UDHAR_PAYMENT",
        payload: { customerId, ledgerEntryId, amount: 200, reason: "Cash handed back", ownerPin: tenant.ownerPin } };
    }
    async function check(balance, cash, count = 1) {
      const where = { shopId, customerId, type: "payment" };
      assert.equal(await ctx.db.udharLedger.count({ where }), count);
      assert.equal((await ctx.db.customer.findUniqueOrThrow({ where: { id: customerId } })).udharAmount, balance);
      assert.equal((await a.closing()).expectedCashPaise, cash * 100);
    }
    return { a, b, payment, collect, reverse, shopId, customerId, check };
  }

  function blocked(row) {
    assert.deepEqual([row.status, row.success, row.code, row.result?.retryable, row.serverId],
      ["conflict", false, "IDEMPOTENCY_KEY_REUSED", false, null]);
    assert.ok(row.result.conflict_id);
    assert.ok(!row.result.ledgerEntryId && !row.result.reversalLedgerEntryId);
  }

  test("lost collection acknowledgement survives retry from a second till and a rebuilt queue", async () => {
    const { a, b, collect, shopId, check } = await scenario();
    const event = collect();
    const [first] = await a.push(event);
    assert.equal(first.status, "synced");
    assert.equal(first.result.newBalance, 300);
    const [retry] = await b.push(event);
    assert.equal(retry.status, "duplicate");
    const [remapped] = await b.push(collect("one", {
      localLedgerEntryId: first.serverId, localPaymentId: first.serverId,
      payment: { ...event.payload.payment, localLedgerEntryId: first.serverId, note: "Receipt printed" },
    }));
    assert.equal(remapped.status, "duplicate");
    assert.equal(remapped.serverId, first.serverId);
    await ctx.db.offlineSyncEvent.deleteMany({ where: { shopId } });
    const [rebuilt] = await a.push({ ...event, eventId: "rebuilt" });
    assert.equal(rebuilt.result.idempotentReplay, true);
    assert.equal(retry.serverId, first.serverId);
    assert.equal(rebuilt.serverId, first.serverId);
    await check(300, 200);
  });

  test("an approved collection event cannot acknowledge a different amount, account or tender", async () => {
    const { a, b, collect, payment, customerId, shopId, check } = await scenario();
    const other = await createCustomer(ctx.db, shopId, { type: "udhar", udharAmount: 500 });
    const event = collect();
    const [first] = await a.push(event);
    const where = { shopId_eventId: { shopId, eventId: event.eventId } };
    const before = await ctx.db.offlineSyncEvent.findUniqueOrThrow({ where });
    for (const patch of [
      { payment: payment("one", { amount: 199.99 }) },
      { payment: payment("one", { mode: "upi" }) },
      { customerId: other.id },
      { localPaymentId: "payment_different" },
      { amount: 199.99 },
      { mode: "bank" },
      { payment: { ...payment(), localLedgerEntryId: "ledger_different" } },
    ]) blocked((await b.push(collect("one", patch)))[0]);
    assert.deepEqual(await ctx.db.offlineSyncEvent.findUniqueOrThrow({ where }), before);
    assert.equal(await ctx.db.syncIdMapping.count({ where: { shopId, localId: "payment_different" } }), 0);
    const [valid] = await b.push(event);
    assert.equal(valid.serverId, first.serverId);
    assert.equal(valid.result.customerId, customerId);
    assert.equal((await ctx.db.customer.findUniqueOrThrow({ where: { id: other.id } })).udharAmount, 500);
    await check(300, 200);
  });

  test("after event expiry the ledger refuses different cash or UPI details under a reused collection key", async () => {
    const { a, b, shopId, collect, payment, check } = await scenario();
    const [first] = await a.push(collect());
    await ctx.db.offlineSyncEvent.deleteMany({ where: { shopId } });
    for (const patch of [{ amount: 400 }, { mode: "upi" }]) {
      const [changed] = await b.push({ ...collect("one", { payment: payment("one", patch) }), eventId: "retry-" + Object.keys(patch)[0] });
      blocked(changed);
    }
    const [valid] = await b.push({ ...collect(), eventId: "valid" });
    assert.equal(valid.serverId, first.serverId);
    await check(300, 200);
  });

  test("online collection compares financial facts but accepts equal new payments with independent IDs", async () => {
    const { a, b, shopId, payment, check } = await scenario();
    const other = await createCustomer(ctx.db, shopId, { type: "udhar", udharAmount: 500 });
    const saved = assertSuccess(await a.pay(payment()));
    for (const change of [{ amount: 201 }, { mode: "bank" }]) {
      assert.equal(assertFailure(await b.pay(payment("one", change)), 409).code, "IDEMPOTENCY_KEY_REUSED");
    }
    assert.equal(assertFailure(await b.pay(payment(), other.id), 409).code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal(assertSuccess(await b.pay(payment())).ledgerEntryId, saved.ledgerEntryId);
    assert.notEqual(assertSuccess(await b.pay(payment("two"))).ledgerEntryId, saved.ledgerEntryId);
    await check(100, 400, 2);
  });

  // Tills name their own correcting row localCorrectionId. Before 2 January 2027 it was correctionId.
  for (const field of ["localCorrectionId", "correctionId"]) {
    test(`a reversal resent with the same ${field} is a duplicate and one with another is refused`, async () => {
      const { a, b, collect, reverse, check } = await scenario();
      const [paid] = await a.push(collect());
      const undo = (id) => { const event = reverse(paid.serverId); event.payload[field] = id; return event; };
      const [saved] = await a.push(undo("ledger_undo"));
      assert.equal(saved.status, "synced");
      assert.equal((await b.push(undo("ledger_undo")))[0].status, "duplicate");
      assert.equal((await b.push(undo(saved.result.reversalLedgerEntryId)))[0].status, "duplicate");
      blocked((await b.push(undo("ledger_other")))[0]);
      await check(500, 0);
    });
  }

  test("retrying a reversal recovers its correction but a reused event cannot undo a different payment", async () => {
    const { a, b, collect, reverse, shopId, check } = await scenario();
    const [first, second] = await a.push(collect(), collect("two"));
    const undo = reverse(first.serverId);
    const [saved] = await a.push(undo);
    assert.equal(saved.status, "synced");
    blocked((await b.push(reverse(second.serverId)))[0]);
    await ctx.db.offlineSyncEvent.deleteMany({ where: { shopId, eventId: undo.eventId } });
    const [changed] = await b.push(reverse(second.serverId));
    blocked(changed);
    await ctx.db.offlineSyncEvent.deleteMany({ where: { shopId, eventId: undo.eventId } });
    const [recovered] = await b.push(undo);
    assert.equal(recovered.result.idempotentReplay, true);
    assert.equal(recovered.result.reversalLedgerEntryId, saved.result.reversalLedgerEntryId);
    const [valid] = await b.push(undo);
    assert.equal(valid.status, "duplicate");
    assert.equal(valid.serverId, saved.serverId);
    assert.equal(await ctx.db.udharLedger.count({ where: { shopId, reversalOfLedgerId: first.serverId } }), 1);
    assert.equal(await ctx.db.udharLedger.count({ where: { shopId, reversalOfLedgerId: second.serverId } }), 0);
    await check(300, 200, 2);
  });

  test("a simultaneous cash and UPI submission with one key can only post one tender", async () => {
    const { a, b, payment, check } = await scenario();
    const [cash, upi] = await Promise.all([a.pay(payment()), b.pay(payment("one", { mode: "upi" }))]);
    assert.deepEqual([cash.status, upi.status].sort(), [200, 409]);
    assert.equal(assertFailure(cash.ok ? upi : cash, 409).code, "IDEMPOTENCY_KEY_REUSED");
    await check(300, cash.ok ? 200 : 0);
  });

  test("a stale amount cannot reverse a payment, and losing the saved reply does not double the debit", async () => {
    const { a, b, collect, reverse, shopId, check } = await scenario();
    const [first] = await a.push(collect());
    const undo = reverse(first.serverId);
    const wrong = { ...undo, payload: { ...undo.payload, amount: 199.99 } };
    const [stale] = await b.push({ ...wrong, eventId: "stale" });
    assert.equal(stale.code, "UDHAR_PAYMENT_AMOUNT_MISMATCH");
    await check(300, 200);
    const [saved] = await a.push(undo);
    assert.equal(saved.status, "synced");
    blocked((await b.push(wrong))[0]);
    await ctx.db.offlineSyncEvent.deleteMany({ where: { shopId, eventId: undo.eventId } });
    const [recovered] = await b.push(undo);
    assert.equal(recovered.result.reversalLedgerEntryId, saved.result.reversalLedgerEntryId);
    assert.equal(recovered.result.idempotentReplay, true);
    const [again] = await b.push({ ...undo, eventId: "another" });
    assert.equal(again.code, "UDHAR_PAYMENT_ALREADY_REVERSED");
    assert.equal(await ctx.db.udharLedger.count({ where: { shopId, reversalOfLedgerId: first.serverId } }), 1);
    await check(500, 0);
  });
}
