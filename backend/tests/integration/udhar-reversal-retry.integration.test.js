import test, { after, afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { createBillCopies } from "./bill-copies.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// The reversal of an udhar payment is saved in one transaction, and its sync event is marked done
// in another. A server that stops in between has moved the money, and the till sends the event
// again. That retry used to be refused, because the payment was reversed already: by itself.
//
// The reversal now carries the event that asked for it, so the event finds its own work. Any
// other request to reverse the same payment is still refused.
//
// No test sleeps: an attempt is stopped at a chosen database call. Every test goes through the
// routes the tills use.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("udhar reversal retry tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { db } = ctx;
  const onSqlite = isSqliteTestDatabaseUrl(TEST_DATABASE_URL);
  const { PIN, envelope, localId, openShop, openTill, sale, queued } = createBillCopies(ctx);

  /** Called for every database call of the server. The first call that fits a hold waits there. */
  let holds = [];
  let attempts = [];
  db.$use(async (params, next) => {
    const hold = holds.find((entry) => !entry.used && entry.at(params));
    if (hold) {
      hold.used = true;
      hold.arrive();
      await hold.released;
    }
    return next(params);
  });
  function holdAt(at) {
    const hold = { at, used: false };
    hold.arrived = new Promise((resolve) => { hold.arrive = resolve; });
    hold.released = new Promise((resolve, reject) => { Object.assign(hold, { release: resolve, fail: reject }); });
    hold.released.catch(() => {});
    holds.push(hold);
    return hold;
  }
  const writes = (model, action = "create") => (params) => params.model === model && params.action === action;
  /** The reversal is saved. That its event is done is not. */
  const REVERSAL_SAVED = writes("OfflineSyncEvent", "update");
  /** All rows of the reversal are written but the last, and none is committed. */
  const BEFORE_COMMIT = ({ model, action, args }) => model === "AuditLog" && action === "create" && args.data.action === "UDHAR_PAYMENT_REVERSED";
  const LOST_CONNECTION = () => new Error("Server has closed the connection.");

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));
  afterEach(async () => {
    for (const hold of holds) hold.release();
    await Promise.allSettled(attempts);
    holds = [];
    attempts = [];
  });

  const pushOne = async (shop, event) => (await shop.push(event)).results[0];
  const rowOf = (shop, event) => db.offlineSyncEvent.findUniqueOrThrow({ where: { shopId_eventId: { shopId: shop.id, eventId: event.eventId } } });

  /** Sends the event and stops that attempt at `point`. By now it has been away for three minutes. */
  async function stoppedAt(point, shop, event) {
    const hold = holdAt(point);
    const answer = shop.push(event).then(({ results }) => results.at(-1));
    attempts.push(answer);
    await Promise.race([hold.arrived, answer.then((value) => { throw new Error(`it ended without being stopped: ${JSON.stringify(value).slice(0, 400)}`); })]);
    await db.offlineSyncEvent.updateMany({ where: { shopId: shop.id, eventId: event.eventId }, data: { updatedAt: new Date(Date.now() - 3 * 60_000) } });
    return { resume: () => { hold.release(); return answer; }, breakDown: () => { hold.fail(LOST_CONNECTION()); return answer; } };
  }

  /** What `recordPaymentLocalFirst` queues: the payment and its ledger entry have an id each. */
  function payment(shop, amount, customer = shop.customer) {
    const [id, ledgerId] = [localId("payment"), localId("ledger")];
    const names = { paymentId: id, localPaymentId: id, clientPaymentId: id, ledgerEntryId: ledgerId, localLedgerEntryId: ledgerId, clientLedgerId: ledgerId, idempotencyKey: `record-payment:${id}` };
    return envelope("UDHAR_PAYMENT", "payment", id, { ...names, customerId: customer.local, amount, mode: "cash", payment: { ...names, amount, mode: "cash" } });
  }
  async function pay(shop, amount, customer = shop.customer) {
    const event = payment(shop, amount, customer);
    const { serverId } = await shop.apply(event);
    return { event, amount, customer, local: { payment: event.entity_id, ledger: event.payload.ledgerEntryId }, server: serverId };
  }
  /** What `reversePaymentWithOwnerPinLocalFirst` queues. A till that pulled the payment only has the server's id. */
  function reversal(paid, { ids = "local", reason = "Typed for the wrong customer" } = {}) {
    const [paymentId, ledgerEntryId, customerId] = ids === "local" ? [paid.local.payment, paid.local.ledger, paid.customer.local] : [paid.server, paid.server, paid.customer.server];
    const event = envelope("REVERSE_UDHAR_PAYMENT", "ledger_entry", paymentId, {
      paymentId, customerId, ledgerEntryId, localLedgerEntryId: ledgerEntryId, correctionId: localId("ledger"), amount: paid.amount, reason, note: reason, ownerPin: PIN, ownerPinProvided: true,
    });
    return { ...event, idempotency_key: `reverse-payment:${paymentId}` };
  }
  const direct = (shop, paid) => ctx.post(`/api/customers/${paid.customer.server}/udhar-payment/${paid.server}/reverse`, { reason: "Typed for the wrong customer" }, { ...shop.options, ownerPin: PIN });

  /** A customer who owed ₹300 and has paid ₹100 of it. */
  async function openKhata() {
    const shop = await openShop();
    await shop.apply(queued(shop, sale(shop)));
    return { shop, paid: await pay(shop, 100) };
  }

  /** All that a reversal writes. */
  async function money(shop) {
    const query = { where: { shopId: shop.id }, orderBy: { id: "asc" } };
    return {
      udhar: await db.udharLedger.findMany(query),
      ledger: await db.financialLedger.findMany(query),
      journals: await db.journalEntry.findMany(query),
      audits: await db.auditLog.findMany({ ...query, where: { shopId: shop.id, action: "UDHAR_PAYMENT_REVERSED" } }),
      owed: (await db.customer.findMany(query)).map((row) => [row.id, row.udharAmount, row.udharAmountPaise]),
    };
  }
  const openReviews = (shop) => db.syncConflict.findMany({ where: { shopId: shop.id, status: "open" } });

  /** One correcting entry, one posting, one audit entry, and the customer owes what they owed before. */
  async function assertReversedOnce(shop, paid, reversalId, { owed = 300, reviews = 0 } = {}) {
    const { udhar, ledger, journals, audits } = await money(shop);
    const paise = BigInt(paid.amount * 100);
    assert.deepEqual(udhar.filter((row) => row.reversalOfLedgerId === paid.server).map((row) => [row.id, row.type, row.mode, row.amountPaise]), [[reversalId, "debit", "reversal", paise]], "one correcting entry");
    const postingsOf = (id) => ledger.filter((row) => row.sourceId === id).map((row) => [row.entryType, row.amountPaise]).sort();
    assert.deepEqual(postingsOf(reversalId), [["cash_in", -paise], ["udhar_credit", -paise]], "one posting");
    assert.deepEqual(postingsOf(paid.server), [["cash_in", paise], ["udhar_credit", paise]], "which takes back exactly the payment's");
    assert.equal(journals.filter((row) => row.sourceId.startsWith(`${reversalId}:`)).length, 1, "one journal");
    assert.deepEqual(audits.filter((row) => row.entityId === paid.server).map((row) => JSON.parse(row.afterJson).reversalLedgerEntryId), [reversalId], "one audit entry");
    const customer = await db.customer.findUniqueOrThrow({ where: { id: paid.customer.server } });
    assert.deepEqual([customer.udharAmount, customer.udharAmountPaise], [owed, BigInt(owed * 100)], "what the customer owes");
    assert.equal((await openReviews(shop)).length, reviews, "open reviews");
  }
  const reversalIdOf = async (paid) => (await db.udharLedger.findFirstOrThrow({ where: { reversalOfLedgerId: paid.server } })).id;

  /** The event is done, with the reversal it made before. */
  async function assertFoundItsOwn(shop, event, answer, paid, reversalId, { owed = 300 } = {}) {
    assert.deepEqual([answer.status, answer.success, answer.code ?? null], ["synced", true, null], JSON.stringify(answer));
    const { reversedAt } = await db.udharLedger.findUniqueOrThrow({ where: { id: paid.server } });
    assert.deepEqual(answer.result, {
      type: "REVERSE_UDHAR_PAYMENT", customerId: paid.customer.server, reversedLedgerEntryId: paid.server, reversalLedgerEntryId: reversalId,
      amountReversed: paid.amount, newBalance: owed, reversedAt: reversedAt.toISOString(), idempotentReplay: true,
    });
    assert.equal(answer.serverId, reversalId);
    assert.equal((await rowOf(shop, event)).status, "synced");
  }
  const ALREADY_REVERSED = "UDHAR_PAYMENT_ALREADY_REVERSED";
  /** For the owner to look at, and nothing has moved. */
  async function assertRefused(shop, event, answer, before, code = ALREADY_REVERSED) {
    assert.deepEqual([answer.status, answer.success, answer.code, answer.result.retryable], ["conflict", false, code, false], JSON.stringify(answer));
    assert.deepEqual(await money(shop), before, "nothing was posted");
    assert.deepEqual((await openReviews(shop)).map((row) => [row.sourceEventId, row.reasonCode]), [[event.eventId, code]]);
  }

  describe("the reversal is saved, and its event is not", () => {
    test("the server stops: the retry gets the same reversal, and so does every later one", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      await stoppedAt(REVERSAL_SAVED, shop, event);
      const reversalId = await reversalIdOf(paid);
      const before = await money(shop);
      assert.equal((await rowOf(shop, event)).status, "processing");

      await assertFoundItsOwn(shop, event, await pushOne(shop, event), paid, reversalId);

      assert.deepEqual(await money(shop), before);
      await assertReversedOnce(shop, paid, reversalId);
      const repeat = await pushOne(shop, event);
      assert.deepEqual([repeat.status, repeat.code, repeat.serverId], ["duplicate", "ALREADY_SYNCED", reversalId]);
      await assertReversedOnce(shop, paid, reversalId);
    });

    test("the connection is lost: the event is open, and the retry closes it", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      const failure = await (await stoppedAt(REVERSAL_SAVED, shop, event)).breakDown();
      assert.deepEqual([failure.status, failure.result.retryable], ["failed", true]);
      const reversalId = await reversalIdOf(paid);
      await assertFoundItsOwn(shop, event, await pushOne(shop, event), paid, reversalId);
      await assertReversedOnce(shop, paid, reversalId);
    });

    test("another attempt takes the event over: the late one answers with the same reversal", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      const late = await stoppedAt(REVERSAL_SAVED, shop, event);
      const reversalId = await reversalIdOf(paid);
      await assertFoundItsOwn(shop, event, await pushOne(shop, event), paid, reversalId);
      const answer = await late.resume();
      assert.deepEqual([answer.status, answer.serverId, answer.result.reversalLedgerEntryId], ["duplicate", reversalId, reversalId]);
      await assertReversedOnce(shop, paid, reversalId);
    });

    test("a payment and its reversal made offline, in one push", async () => {
      const { shop } = await openKhata();
      const event = payment(shop, 50);
      const paid = { event, amount: 50, customer: shop.customer, local: { payment: event.entity_id, ledger: event.payload.ledgerEntryId } };
      const undo = reversal(paid);
      const together = { ...shop, push: () => shop.push(event, undo) };
      await stoppedAt((params) => REVERSAL_SAVED(params) && params.args.data.resultJson?.includes("REVERSE_UDHAR_PAYMENT"), together, undo);
      paid.server = (await db.udharLedger.findFirstOrThrow({ where: { clientLedgerId: paid.local.ledger } })).id;
      const reversalId = await reversalIdOf(paid);

      const { results: [first, second] } = await shop.push(event, undo);

      assert.deepEqual([first.status, first.serverId], ["duplicate", paid.server]);
      await assertFoundItsOwn(shop, undo, second, paid, reversalId, { owed: 200 });
      await assertReversedOnce(shop, paid, reversalId, { owed: 200 });
    });

    test("the till has learned the server's ids by the time it sends it again", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      await stoppedAt(REVERSAL_SAVED, shop, event);
      const reversalId = await reversalIdOf(paid);
      const again = { ...event, payload: { ...reversal(paid, { ids: "server" }).payload, correctionId: event.payload.correctionId } };
      await assertFoundItsOwn(shop, event, await pushOne(shop, again), paid, reversalId);
      await assertReversedOnce(shop, paid, reversalId);
    });

    test("a till restored from a backup sends it as another device", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      await stoppedAt(REVERSAL_SAVED, shop, event);
      const reversalId = await reversalIdOf(paid);
      const restored = await openTill(shop.tenant, shop);
      assert.notEqual(restored.deviceId, shop.deviceId);
      await assertFoundItsOwn(shop, event, await pushOne(restored, event), paid, reversalId);
      await assertReversedOnce(shop, paid, reversalId);
    });

    test("the customer has paid the rest and been deleted since", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      await stoppedAt(REVERSAL_SAVED, shop, event);
      const reversalId = await reversalIdOf(paid);
      await pay(shop, 300);
      await shop.apply(envelope("DELETE_CUSTOMER", "customer", shop.customer.local, { customerId: shop.customer.local, reason: "Moved away", ownerPin: PIN }));
      await assertFoundItsOwn(shop, event, await pushOne(shop, event), paid, reversalId, { owed: 0 });
      await assertReversedOnce(shop, paid, reversalId, { owed: 0 });
    });

    test("the finished event was cleaned up long ago, and an old backup sends it once more", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      const { serverId } = await shop.apply(event);
      await db.offlineSyncEvent.deleteMany({ where: { shopId: shop.id, status: "synced" } });
      await assertFoundItsOwn(shop, event, await pushOne(shop, event), paid, serverId);
      await assertReversedOnce(shop, paid, serverId);
    });
  });

  describe("the reversal is not saved", () => {
    for (const [name, point] of [
      ["its entry", (params) => writes("UdharLedger")(params) && params.args.data.mode === "reversal"],
      ["its posting", writes("FinancialLedger")],
      ["its audit entry", BEFORE_COMMIT],
    ]) {
      test(`the server fails at ${name}: nothing is left, and the retry makes it once`, async () => {
        const { shop, paid } = await openKhata();
        const event = reversal(paid);
        const before = await money(shop);
        const failure = await (await stoppedAt(point, shop, event)).breakDown();
        assert.deepEqual([failure.status, failure.result.retryable], ["failed", true]);
        assert.deepEqual(await money(shop), before, "no entry, no posting, no audit entry and no receipt");

        const { serverId, result } = await pushOne(shop, event);

        assert.equal(result.idempotentReplay, undefined, "it was made now, not found");
        await assertReversedOnce(shop, paid, serverId);
      });
    }
  });

  describe("at the same moment", { skip: onSqlite && "SQLite has one writer" }, () => {
    /** Until a request waits for a row that another one has locked. */
    async function untilOneWaits() {
      for (const deadline = Date.now() + 4_000; Date.now() < deadline;) {
        const [{ waiting }] = await db.$queryRaw`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (waiting > 0) return;
      }
      throw new Error("nothing waits");
    }

    test("the event is taken over while the first attempt still saves the reversal", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      const first = await stoppedAt(BEFORE_COMMIT, shop, event);
      const second = pushOne(shop, event);
      await untilOneWaits();
      const late = await first.resume();
      const answer = await second;
      const reversalId = await reversalIdOf(paid);
      await assertFoundItsOwn(shop, event, answer, paid, reversalId);
      // The first has lost its event. Whether the second has ended it by then is not ordered.
      if (late.success) assert.deepEqual([late.status, late.serverId], ["duplicate", reversalId]);
      else assert.deepEqual([late.code, late.result.retryable], ["SYNC_EVENT_IN_PROGRESS", true]);
      await assertReversedOnce(shop, paid, reversalId);
    });

    test("the first attempt fails while the second waits: the second makes it", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      const first = await stoppedAt(BEFORE_COMMIT, shop, event);
      const second = pushOne(shop, event);
      await untilOneWaits();
      await first.breakDown();
      const answer = await second;
      assert.deepEqual([answer.status, answer.result.idempotentReplay], ["synced", undefined], JSON.stringify(answer));
      await assertReversedOnce(shop, paid, answer.serverId);
    });

    test("four sends of one event", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      const answers = await Promise.all(Array.from({ length: 4 }, () => pushOne(shop, event)));
      const reversalId = await reversalIdOf(paid);
      for (const answer of answers) {
        if (answer.success) assert.equal(answer.serverId, reversalId);
        else assert.deepEqual([answer.code, answer.result.retryable], ["SYNC_EVENT_IN_PROGRESS", true]);
      }
      assert.equal(answers.filter((answer) => answer.status === "synced").length, 1);
      await assertReversedOnce(shop, paid, reversalId);
    });

    test("two tills: one reverses it, and the other is refused", async () => {
      const { shop, paid } = await openKhata();
      const other = await openTill(shop.tenant, shop);
      const events = [reversal(paid), reversal(paid, { ids: "server" })];
      const answers = await Promise.all([pushOne(shop, events[0]), pushOne(other, events[1])]);
      assert.deepEqual(answers.map((answer) => answer.code ?? answer.status).sort(), [ALREADY_REVERSED, "synced"]);
      await assertReversedOnce(shop, paid, answers.find((answer) => answer.success).serverId, { reviews: 1 });
    });
  });

  describe("another request to reverse the same payment", () => {
    for (const [state, begin] of [
      ["done", (shop, event) => shop.apply(event)],
      ["not marked done", (shop, event) => stoppedAt(REVERSAL_SAVED, shop, event)],
    ]) {
      test(`another till, while the first event is ${state}`, async () => {
        const { shop, paid } = await openKhata();
        await begin(shop, reversal(paid));
        const before = await money(shop);
        const other = await openTill(shop.tenant, shop);
        // Alike in payment, amount, reason and, for a payment both have pulled, in the till's own key.
        const event = { ...reversal(paid, { ids: "server" }), idempotency_key: `reverse-payment:${paid.local.payment}` };
        await assertRefused(shop, event, await pushOne(other, event), before);
        await assertReversedOnce(shop, paid, await reversalIdOf(paid), { reviews: 1 });
      });
    }

    test("the same till, as a new event under the same key", async () => {
      const { shop, paid } = await openKhata();
      await shop.apply(reversal(paid));
      const before = await money(shop);
      const event = reversal(paid);
      await assertRefused(shop, event, await pushOne(shop, event), before);
    });

    test("one event takes back one payment: it cannot come back for another", async () => {
      const { shop, paid } = await openKhata();
      const event = reversal(paid);
      const neighbours = [await pay(shop, 100)];
      await shop.apply(queued(shop, sale(shop, (form) => { form.customer = shop.neighbour; })));
      neighbours.push(await pay(shop, 100, shop.neighbour));
      await stoppedAt(REVERSAL_SAVED, shop, event);
      const before = await money(shop);
      for (const other of neighbours) {
        await db.offlineSyncEvent.updateMany({ where: { eventId: event.eventId }, data: { status: "failed" } });
        await db.syncConflict.deleteMany({ where: { shopId: shop.id } });
        const changed = { ...event, payload: reversal(other).payload };
        await assertRefused(shop, event, await pushOne(shop, changed), before, "SYNC_EVENT_CONTENT_CHANGED");
      }
    });
  });

  describe("the counter's own route", () => {
    for (const state of ["done", "not marked done"]) {
      test(`after an event that is ${state}: refused, and the event still finds its reversal`, async () => {
        const { shop, paid } = await openKhata();
        const event = reversal(paid);
        if (state === "done") await shop.apply(event);
        else await stoppedAt(REVERSAL_SAVED, shop, event);
        const reversalId = await reversalIdOf(paid);
        const answer = await direct(shop, paid);
        assert.deepEqual([answer.status, answer.body.code], [409, ALREADY_REVERSED], answer.text);
        const repeat = await pushOne(shop, event);
        assert.deepEqual([repeat.success, repeat.serverId], [true, reversalId], JSON.stringify(repeat));
        await assertReversedOnce(shop, paid, reversalId);
      });
    }

    test("before the event: the event is refused, and refused again", async () => {
      const { shop, paid } = await openKhata();
      const second = await pay(shop, 50);
      for (const row of [paid, second]) {
        const answer = await direct(shop, row);
        assert.equal(answer.status, 200, answer.text);
        assert.equal(answer.body.data.reversalLedgerEntryId, await reversalIdOf(row));
      }
      const before = await money(shop);
      const event = reversal(paid);
      await assertRefused(shop, event, await pushOne(shop, event), before);
      await assertRefused(shop, event, await pushOne(shop, event), before);
      await assertReversedOnce(shop, paid, await reversalIdOf(paid), { reviews: 1 });
    });
  });

  test("a reversal by an older release says nothing of its event: refused, for the owner to look at", async () => {
    const { shop, paid } = await openKhata();
    const event = reversal(paid);
    await stoppedAt(REVERSAL_SAVED, shop, event);
    await db.udharLedger.updateMany({ where: { reversalOfLedgerId: paid.server }, data: { idempotencyKey: null } });
    const before = await money(shop);
    await assertRefused(shop, event, await pushOne(shop, event), before);
    await assertReversedOnce(shop, paid, await reversalIdOf(paid), { reviews: 1 });
  });

  test("two shops with one event id: each has its own reversal", async () => {
    const [mine, theirs] = [await openKhata(), await openKhata()];
    const event = reversal(mine.paid);
    const same = { ...reversal(theirs.paid), ...Object.fromEntries(["op_id", "eventId", "clientEventId"].map((key) => [key, event.eventId])) };
    await stoppedAt(REVERSAL_SAVED, mine.shop, event);
    const untouched = await money(mine.shop);

    const first = await theirs.shop.apply(same);

    assert.equal(first.result.idempotentReplay, undefined, "the other shop's reversal is not theirs");
    await assertReversedOnce(theirs.shop, theirs.paid, first.serverId);
    assert.deepEqual(await money(mine.shop), untouched);
    const reversalId = await reversalIdOf(mine.paid);
    await assertFoundItsOwn(mine.shop, event, await pushOne(mine.shop, event), mine.paid, reversalId);
    await assertReversedOnce(mine.shop, mine.paid, reversalId);
  });

  test("the till's ids of the payment go on meaning the payment", async () => {
    const { shop, paid } = await openKhata();
    const names = () => db.syncIdMapping.findMany({ where: { shopId: shop.id, entityType: "ledger_entry" }, orderBy: { id: "asc" } });
    const before = await names();
    assert.deepEqual(before.map((row) => [row.localId, row.serverId]).sort(), [[paid.local.ledger, paid.server], [paid.local.payment, paid.server]].sort());
    const event = reversal(paid);
    await stoppedAt(REVERSAL_SAVED, shop, event);
    const reversalId = await reversalIdOf(paid);

    for (const status of ["synced", "duplicate"]) {
      const { results: [answer], idMappings } = await shop.push(event);
      assert.equal(answer.status, status, JSON.stringify(answer));
      assert.ok(!JSON.stringify(idMappings).includes(reversalId), "no id of the till is said to be the reversal");
      assert.deepEqual(await names(), before);
    }
    // By those ids another request still finds the payment, and that it is reversed.
    const later = await pushOne(shop, reversal(paid));
    assert.equal(later.code, ALREADY_REVERSED);
  });
}
