import test, { after, afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { createBillCopies } from "./bill-copies.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// An owner corrects a customer's udhar by hand on a till, and the correction arrives with a push.
// The server refuses one that takes off more than the customer owes. It used to read the balance
// without waiting for another change that was being saved, so two could be let through on the same
// ₹100. The next balance check then added a `system_repair` entry, and the customer owed ₹0.
//
// The correction now waits for the customer's row, as payments and reversals do, and reads
// everything after it. So these tests look at the entries themselves, not only at the balance.
//
// No test relies on luck: the first request is stopped at a chosen database call, and goes on
// when the second has ended or waits for a lock.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("udhar adjustment lock tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { db } = ctx;
  const onSqlite = isSqliteTestDatabaseUrl(TEST_DATABASE_URL);
  const { PIN, envelope, localId, openShop, openTill, sale, queued } = createBillCopies(ctx);

  /** Called for every database call of the server. The first call that fits a hold waits there. */
  let holds = [];
  let attempts = [];
  db.$use(async (params, next) => {
    const hold = holds.find((entry) => !entry.used && entry.at(params));
    if (!hold) return next(params);
    hold.used = true;
    const answer = hold.afterwards ? await next(params) : undefined;
    hold.arrive();
    await hold.released;
    return hold.afterwards ? answer : next(params);
  });
  function holdAt(at, { afterwards = false } = {}) {
    const hold = { at, afterwards, used: false };
    hold.arrived = new Promise((resolve) => { hold.arrive = resolve; });
    hold.released = new Promise((resolve, reject) => { Object.assign(hold, { release: resolve, fail: reject }); });
    hold.released.catch(() => {});
    holds.push(hold);
    return hold;
  }
  const begin = (request) => {
    const answer = request();
    attempts.push(answer);
    return answer;
  };

  const entry = (mode) => ({ model, action, args }) => model === "UdharLedger" && action === "create" && args.data.mode === mode;
  const audit = (name) => ({ model, action, args }) => model === "AuditLog" && action === "create" && args.data.action === name;
  /** The balance is read and found to be enough, and nothing is written. */
  const CHECKED = { adjustment: entry("adjustment"), payment: entry("cash"), reversal: entry("reversal") };
  /** Everything is written but the audit entry, and nothing is committed. */
  const WRITTEN = { adjustment: audit("UDHAR_LEDGER_ADJUSTED"), payment: audit("UDHAR_PAYMENT_RECEIVED"), reversal: audit("UDHAR_PAYMENT_REVERSED") };
  const POINTS = [["has checked the balance", CHECKED], ["has written all but its audit entry", WRITTEN]];
  /** The adjustment is saved. That its event is done is not. */
  const ADJUSTMENT_SAVED = ({ model, action }) => model === "OfflineSyncEvent" && action === "update";
  const LOST_CONNECTION = () => new Error("Server has closed the connection.");
  const NEGATIVE = "UDHAR_ADJUSTMENT_NEGATIVE_BALANCE";
  const TOO_MUCH = "UDHAR_PAYMENT_EXCEEDS_OUTSTANDING";

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));
  afterEach(async () => {
    for (const hold of holds) hold.release();
    await Promise.allSettled(attempts);
    holds = [];
    attempts = [];
  });

  const pushOne = async (shop, event) => (await shop.push(event)).results[0];
  const outcome = (answer) => answer.code ?? answer.status;

  /** Whether `request` ends by itself, or waits for a lock that another one holds. */
  async function endsOrWaits(request) {
    let ended = false;
    request.then(() => { ended = true; }, () => { ended = true; });
    for (const deadline = Date.now() + 4_000; Date.now() < deadline;) {
      if (ended) return "ended";
      const [{ waiting }] = await db.$queryRaw`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting > 0) return "waits";
    }
    throw new Error("the second request neither ends nor waits");
  }

  /** Starts `first` and stops it at `point`. */
  async function stopped(first, point, options) {
    const hold = holdAt(point, options);
    const answer = begin(first);
    await Promise.race([hold.arrived, answer.then((value) => { throw new Error(`it ended without being stopped: ${JSON.stringify(value).slice(0, 400)}`); })]);
    return { answer, hold };
  }

  /** `second` runs while `first` is stopped at `point`. `leave` lets the first go on, or fail. */
  async function overlap(first, point, second, { leave = (hold) => hold.release(), ...options } = {}) {
    const { answer, hold } = await stopped(first, point, options);
    const other = begin(second);
    const meanwhile = await endsOrWaits(other);
    leave(hold);
    return { meanwhile, answers: [await answer, await other] };
  }

  /** What `createLedgerAdjustmentLocalFirst` queues. Less than zero takes off what the customer owes. */
  function adjustment(amount, customer, { ids = "local", id = localId("ledger") } = {}) {
    const customerId = customer[ids];
    const key = `ledger-adjustment:${customerId}:${id}`;
    const event = envelope("CREATE_LEDGER_ADJUSTMENT", "ledger_entry", id, {
      ledgerEntryId: id, localLedgerEntryId: id, local_ledger_entry_id: id, clientLedgerId: id, client_ledger_id: id, idempotencyKey: key, idempotency_key: key,
      customerId, amount, note: "Counted again", ownerPin: PIN, ownerPinProvided: true,
    });
    return { ...event, idempotency_key: key };
  }
  /** What `recordPaymentLocalFirst` queues: the payment and its ledger entry have an id each. */
  function payment(amount, customer) {
    const [id, ledgerId] = [localId("payment"), localId("ledger")];
    const names = { paymentId: id, localPaymentId: id, clientPaymentId: id, ledgerEntryId: ledgerId, localLedgerEntryId: ledgerId, clientLedgerId: ledgerId, idempotencyKey: `record-payment:${id}` };
    return envelope("UDHAR_PAYMENT", "payment", id, { ...names, customerId: customer.local, amount, mode: "cash", payment: { ...names, amount, mode: "cash" } });
  }
  /** What `reversePaymentWithOwnerPinLocalFirst` queues for a payment that was sent. */
  function reversal(paid) {
    const { paymentId, ledgerEntryId, customerId, amount } = paid.payload;
    const reason = "Typed for the wrong customer";
    return envelope("REVERSE_UDHAR_PAYMENT", "ledger_entry", paymentId, {
      paymentId, customerId, ledgerEntryId, localLedgerEntryId: ledgerEntryId, correctionId: localId("ledger"), amount, reason, note: reason, ownerPin: PIN, ownerPinProvided: true,
    });
  }
  /** A bill of ₹1,000 with `owed` of it on udhar. */
  const creditSale = (shop, owed, customer = shop.customer) => queued(shop, sale(shop, (form) => {
    form.customer = customer;
    form.payments = [{ mode: "cash", amount: 1000 - owed }, { mode: "credit", amount: owed }];
    form.buyerPaidAmount = 1000 - owed;
  }));

  /** A shop with two tills, where the customer owes this much from one bill. */
  async function openKhata(owed) {
    const shop = await openShop();
    await shop.apply(creditSale(shop, owed));
    return { shop, other: await openTill(shop.tenant, shop) };
  }

  const entriesOf = (shop, customer = shop.customer) => db.udharLedger.findMany({ where: { shopId: shop.id, customerId: customer.server }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const signed = (row) => (row.type === "payment" ? -row.amount : row.amount);
  const auditsOf = async (shop) => (await db.auditLog.findMany({ where: { shopId: shop.id, action: "UDHAR_LEDGER_ADJUSTED" }, orderBy: { createdAt: "asc" } }))
    .map((row) => ({ entry: row.entityId, before: JSON.parse(row.beforeJson).balance, after: JSON.parse(row.afterJson).balance, amount: JSON.parse(row.afterJson).adjustmentAmount }));
  const openReviews = async (shop) => (await db.syncConflict.findMany({ where: { shopId: shop.id, status: "open" } })).map((row) => [row.sourceEventId, row.reasonCode]);

  /** The entries, one by one, and the saved balance that has to be their sum. */
  async function assertKhata(shop, entries, { customer = shop.customer } = {}) {
    const rows = await entriesOf(shop, customer);
    const found = rows.map((row) => [row.mode, signed(row)]);
    const owed = entries.reduce((sum, [, amount]) => sum + amount, 0);
    assert.deepEqual([...found].sort(), [...entries].sort(), "the entries, without any repair");
    assert.equal(rows.reduce((sum, row) => sum + signed(row), 0), owed);
    const saved = await db.customer.findUniqueOrThrow({ where: { id: customer.server } });
    assert.deepEqual([saved.udharAmount, saved.udharAmountPaise], [owed, BigInt(owed * 100)], "the saved balance is the sum of the entries");
    return rows;
  }
  /** One audit entry for each saved adjustment, and each tells the balance it really changed. */
  async function assertAudited(shop, ...amounts) {
    const audits = await auditsOf(shop);
    assert.deepEqual(audits.map((row) => row.amount).sort(), [...amounts].sort());
    for (const row of audits) assert.equal(row.before + row.amount, row.after, `₹${row.before} and ₹${row.amount} is said to be ₹${row.after}`);
    const saved = (await db.udharLedger.findMany({ where: { shopId: shop.id, mode: "adjustment" } })).map((row) => row.id);
    assert.deepEqual(audits.map((row) => row.entry).sort(), saved.sort());
  }
  /** Refused for good, in a review for the owner. */
  function assertRefused(answer, code) {
    assert.deepEqual([answer.status, answer.success, answer.code, answer.result.retryable], ["conflict", false, code, false], JSON.stringify(answer));
  }

  describe("at the same moment", { skip: onSqlite && "SQLite has one writer" }, () => {
    describe("two deductions", () => {
      for (const [when, at] of POINTS) {
        test(`₹80 and ₹80 of ₹100, the second when the first ${when}: one is saved`, async () => {
          const { shop, other } = await openKhata(100);
          const events = [adjustment(-80, shop.customer), adjustment(-80, shop.customer, { ids: "server" })];

          const { answers } = await overlap(() => pushOne(shop, events[0]), at.adjustment, () => pushOne(other, events[1]));

          await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);
          assert.equal(answers[0].status, "synced");
          assert.equal(answers[0].result.newBalance, 20);
          assertRefused(answers[1], NEGATIVE);
          assert.deepEqual(await openReviews(shop), [[events[1].eventId, NEGATIVE]]);
          await assertAudited(shop, -80);
        });
      }

      test("both have checked the balance, or one waits: one is saved", async () => {
        const { shop, other } = await openKhata(100);
        const both = [holdAt(CHECKED.adjustment), holdAt(CHECKED.adjustment)];
        const answers = [shop, other].map((till) => begin(() => pushOne(till, adjustment(-80, shop.customer))));
        await both[0].arrived;
        await endsOrWaits(both[1].arrived);
        for (const hold of both) hold.release();

        assert.deepEqual((await Promise.all(answers)).map(outcome).sort(), [NEGATIVE, "synced"]);
        await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);
        await assertAudited(shop, -80);
      });

      for (const [when, at] of POINTS) {
        test(`₹80 and ₹80 of ₹200, the second when the first ${when}: both are saved`, async () => {
          const { shop, other } = await openKhata(200);
          const { answers } = await overlap(() => pushOne(shop, adjustment(-80, shop.customer)), at.adjustment, () => pushOne(other, adjustment(-80, shop.customer)));
          assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
          await assertKhata(shop, [["credit", 200], ["adjustment", -80], ["adjustment", -80]]);
          await assertAudited(shop, -80, -80);
        });
      }

      test("a customer whose old balance has no entries yet gets one opening entry", async () => {
        const { shop, other } = await openKhata(100);
        await db.udharLedger.deleteMany({ where: { shopId: shop.id } });
        const { answers } = await overlap(() => pushOne(shop, adjustment(-30, shop.customer)), WRITTEN.adjustment, () => pushOne(other, adjustment(-30, shop.customer)));
        assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
        await assertKhata(shop, [["legacy_opening_balance", 100], ["adjustment", -30], ["adjustment", -30]]);
      });
    });

    describe("a deduction and a payment, ₹80 each of ₹100", () => {
      for (const [when, at] of POINTS) {
        test(`the payment comes when the deduction ${when}: the payment is refused`, async () => {
          const { shop, other } = await openKhata(100);
          const { answers } = await overlap(() => pushOne(shop, adjustment(-80, shop.customer)), at.adjustment, () => pushOne(other, payment(80, shop.customer)));
          await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);
          assert.equal(answers[0].status, "synced");
          assertRefused(answers[1], TOO_MUCH);
          await assertAudited(shop, -80);
        });

        test(`the deduction comes when the payment ${when}: the deduction is refused`, async () => {
          const { shop, other } = await openKhata(100);
          const { answers } = await overlap(() => pushOne(shop, payment(80, shop.customer)), at.payment, () => pushOne(other, adjustment(-80, shop.customer)));
          await assertKhata(shop, [["credit", 100], ["cash", -80]]);
          assert.equal(answers[0].status, "synced");
          assertRefused(answers[1], NEGATIVE);
          await assertAudited(shop);
        });
      }
    });

    describe("a deduction and the reversal of a payment", () => {
      /** The customer owed ₹300 and has paid ₹200 of it, by mistake. */
      async function openPaid() {
        const { shop, other } = await openKhata(300);
        const paid = payment(200, shop.customer);
        await shop.apply(paid);
        return { shop, other, undo: reversal(paid) };
      }
      const PAID_AND_REVERSED = [["credit", 300], ["cash", -200], ["reversal", 200]];

      for (const [when, at] of POINTS) {
        test(`the reversal comes when the deduction ${when}: both are saved`, async () => {
          const { shop, other, undo } = await openPaid();
          const { answers } = await overlap(() => pushOne(shop, adjustment(-80, shop.customer)), at.adjustment, () => pushOne(other, undo));
          assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
          await assertKhata(shop, [...PAID_AND_REVERSED, ["adjustment", -80]]);
          await assertAudited(shop, -80);
        });

        test(`the deduction comes when the reversal ${when}: both are saved`, async () => {
          const { shop, other, undo } = await openPaid();
          const { answers } = await overlap(() => pushOne(shop, undo), at.reversal, () => pushOne(other, adjustment(-80, shop.customer)));
          assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
          await assertKhata(shop, [...PAID_AND_REVERSED, ["adjustment", -80]]);
          await assertAudited(shop, -80);
        });
      }

      test("a deduction that only fits after the reversal waits for it", async () => {
        const { shop, other, undo } = await openPaid();
        const { answers } = await overlap(() => pushOne(shop, undo), WRITTEN.reversal, () => pushOne(other, adjustment(-250, shop.customer)));
        assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
        await assertKhata(shop, [...PAID_AND_REVERSED, ["adjustment", -250]]);
      });
    });

    describe("a deduction and an amount that adds udhar", () => {
      for (const [name, amounts] of [["the addition", [-80, 50]], ["the deduction", [50, -80]]]) {
        for (const [when, at] of POINTS) {
          test(`${name} comes when the other ${when}: both are saved`, async () => {
            const { shop, other } = await openKhata(100);
            const { answers } = await overlap(() => pushOne(shop, adjustment(amounts[0], shop.customer)), at.adjustment, () => pushOne(other, adjustment(amounts[1], shop.customer)));
            assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
            await assertKhata(shop, [["credit", 100], ["adjustment", 50], ["adjustment", -80]]);
            await assertAudited(shop, 50, -80);
          });
        }
      }
    });

    describe("a deduction and a bill on udhar", () => {
      test("the deduction comes when the bill has written the new balance", async () => {
        const { shop, other } = await openKhata(100);
        const { answers } = await overlap(() => pushOne(shop, creditSale(shop, 300)), ({ model, action }) => model === "Customer" && action === "updateMany", () => pushOne(other, adjustment(-80, shop.customer)), { afterwards: true });
        assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
        await assertKhata(shop, [["credit", 100], ["credit", 300], ["adjustment", -80]]);
        await assertAudited(shop, -80);
      });

      test("the bill comes when the deduction has written all but its audit entry", async () => {
        const { shop, other } = await openKhata(100);
        const { answers } = await overlap(() => pushOne(shop, adjustment(-80, shop.customer)), WRITTEN.adjustment, () => pushOne(other, creditSale(other, 300)));
        assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
        await assertKhata(shop, [["credit", 100], ["credit", 300], ["adjustment", -80]]);
        await assertAudited(shop, -80);
      });
    });

    describe("one adjustment, more than once", () => {
      /** One entry, one audit entry, and every answer that says it is done names that entry. */
      async function assertSavedOnce(shop, answers) {
        const [, saved] = await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);
        for (const answer of answers) {
          if (answer.success) assert.deepEqual([answer.result.ledgerEntryId, answer.result.newBalance], [saved.id, 20], JSON.stringify(answer));
          else assert.deepEqual([answer.code, answer.result.retryable], ["SYNC_EVENT_IN_PROGRESS", true], JSON.stringify(answer));
        }
        await assertAudited(shop, -80);
        assert.deepEqual(await openReviews(shop), [], "nothing for the owner to look at");
      }
      const goneStale = (shop, event) => db.offlineSyncEvent.updateMany({ where: { shopId: shop.id, eventId: event.eventId }, data: { updatedAt: new Date(Date.now() - 3 * 60_000) } });

      test("four sends of one event", async () => {
        const { shop } = await openKhata(100);
        const event = adjustment(-80, shop.customer);
        const answers = await Promise.all(Array.from({ length: 4 }, () => pushOne(shop, event)));
        assert.equal(answers.filter((answer) => answer.status === "synced").length, 1);
        await assertSavedOnce(shop, answers);
        const repeat = await pushOne(shop, event);
        assert.deepEqual([repeat.status, repeat.code], ["duplicate", "ALREADY_SYNCED"]);
        await assertSavedOnce(shop, [repeat]);
      });

      test("the event is taken over while the first attempt still saves", async () => {
        const { shop } = await openKhata(100);
        const event = adjustment(-80, shop.customer);
        const first = await stopped(() => pushOne(shop, event), WRITTEN.adjustment);
        await goneStale(shop, event);
        const second = begin(() => pushOne(shop, event));
        assert.equal(await endsOrWaits(second), "waits");
        first.hold.release();
        const answers = [await first.answer, await second];
        assert.deepEqual([answers[1].status, answers[1].result.idempotentReplay], ["synced", true], JSON.stringify(answers[1]));
        await assertSavedOnce(shop, answers);
      });

      test("the first attempt fails while the second waits: the second saves it", async () => {
        const { shop } = await openKhata(100);
        const event = adjustment(-80, shop.customer);
        const first = await stopped(() => pushOne(shop, event), WRITTEN.adjustment);
        await goneStale(shop, event);
        const second = begin(() => pushOne(shop, event));
        assert.equal(await endsOrWaits(second), "waits");
        first.hold.fail(LOST_CONNECTION());
        await first.answer;
        const answer = await second;
        assert.deepEqual([answer.status, answer.result.idempotentReplay], ["synced", undefined], JSON.stringify(answer));
        await assertSavedOnce(shop, [answer]);
      });

      // Queued twice by the till, or sent again from a backup: the entry is the same one, and the event is not.
      for (const [when, at, options] of [
        ["has looked for its key and found none", ({ model, action, args }) => model === "UdharLedger" && action === "findFirst" && Boolean(args.where.idempotencyKey), { afterwards: true }],
        ["has checked the balance", CHECKED.adjustment],
        ["has written all but its audit entry", WRITTEN.adjustment],
      ]) {
        test(`the same entry under a second event, when the first ${when}: both are answered with it`, async () => {
          const { shop, other } = await openKhata(100);
          const id = localId("ledger");
          const { answers } = await overlap(() => pushOne(shop, adjustment(-80, shop.customer, { id })), at, () => pushOne(other, adjustment(-80, shop.customer, { id })), options);
          assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
          await assertSavedOnce(shop, answers);
        });
      }
    });

    describe("nobody waits for a change that is not theirs", () => {
      for (const [name, request] of [["adjustment", (customer) => adjustment(-80, customer)], ["payment", (customer) => payment(80, customer)]]) {
        test(`another customer's ${name} is saved while the first one is still open`, async () => {
          const { shop, other } = await openKhata(100);
          await shop.apply(creditSale(shop, 100, shop.neighbour));
          const { meanwhile, answers } = await overlap(() => pushOne(shop, adjustment(-80, shop.customer)), WRITTEN.adjustment, () => pushOne(other, request(shop.neighbour)));
          assert.equal(meanwhile, "ended");
          assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
          await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);
          await assertKhata(shop, [["credit", 100], [name === "payment" ? "cash" : name, -80]], { customer: shop.neighbour });
        });
      }

      test("nor does another shop", async () => {
        const [mine, theirs] = [await openKhata(100), await openKhata(100)];
        const { meanwhile, answers } = await overlap(() => pushOne(mine.shop, adjustment(-80, mine.shop.customer)), WRITTEN.adjustment, () => pushOne(theirs.shop, adjustment(-80, theirs.shop.customer)));
        assert.equal(meanwhile, "ended");
        assert.deepEqual(answers.map(outcome), ["synced", "synced"]);
        for (const { shop } of [mine, theirs]) await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);
      });
    });

    test("the first one's audit entry cannot be stored: nothing of it is left, and the one that waited is saved", async () => {
      const { shop, other } = await openKhata(100);
      const second = adjustment(-80, shop.customer);
      const { answers: [failed, saved] } = await overlap(
        () => pushOne(shop, adjustment(-70, shop.customer)), WRITTEN.adjustment, () => pushOne(other, second),
        { leave: (hold) => hold.fail(LOST_CONNECTION()) },
      );
      assert.deepEqual([failed.status, failed.result.retryable], ["failed", true], JSON.stringify(failed));
      assert.equal(saved.status, "synced");
      await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);
      await assertAudited(shop, -80);
    });

    test("everything at once for the same two customers, for six rounds: no deadlock, and every rupee is there", { timeout: 90_000 }, async () => {
      const { shop, other } = await openKhata(500);
      await shop.apply(creditSale(shop, 500, shop.neighbour));
      const customers = [shop.customer, shop.neighbour];
      const deadlocks = async () => Number((await db.$queryRaw`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`)[0].deadlocks);
      const before = await deadlocks();
      const expected = new Map(customers.map((customer) => [customer, [["credit", 500]]]));

      for (let round = 0; round < 6; round += 1) {
        const paid = customers.map((customer) => payment(60, customer));
        for (const event of paid) await shop.apply(event);
        const requests = customers.flatMap((customer, index) => [
          [customer, ["adjustment", -20], adjustment(-20, customer)],
          [customer, ["adjustment", -30], adjustment(-30, customer)],
          [customer, ["adjustment", 40], adjustment(40, customer)],
          [customer, ["cash", -10], payment(10, customer)],
          [customer, ["reversal", 60], reversal(paid[index])],
          [customer, ["credit", 100], creditSale(shop, 100, customer)],
        ]);
        await Promise.all(requests.map(async ([customer, row, event], index) => {
          const till = index % 2 ? other : shop;
          // A bill that lost to another write three times is sent again, as the till does.
          let answer = await pushOne(till, event);
          for (let resend = 0; !answer.success && answer.result.retryable && resend < 5; resend += 1) {
            if (event.type !== "CREATE_BILL") assert.doesNotMatch(String(answer.error), /deadlock/i);
            answer = await pushOne(till, event);
          }
          assert.ok(answer.success, `${event.type}: ${JSON.stringify(answer).slice(0, 500)}`);
          expected.get(customer).push(row);
        }));
        for (const customer of customers) {
          expected.get(customer).push(["cash", -60]);
          await assertKhata(shop, expected.get(customer), { customer });
        }
      }
      // Those that a retry has hidden too. PostgreSQL counts them with a delay of about a second.
      assert.equal(await deadlocks(), before);
    });
  });

  test("the reply is lost: the retry names the same entry, and so does every later one", async () => {
    const { shop } = await openKhata(100);
    const event = adjustment(-80, shop.customer);
    await stopped(() => pushOne(shop, event), ADJUSTMENT_SAVED);
    await db.offlineSyncEvent.updateMany({ where: { shopId: shop.id, eventId: event.eventId }, data: { updatedAt: new Date(Date.now() - 3 * 60_000) } });
    const [, saved] = await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);

    const retry = await pushOne(shop, event);
    assert.deepEqual([retry.status, retry.result.ledgerEntryId, retry.result.newBalance, retry.result.idempotentReplay], ["synced", saved.id, 20, true], JSON.stringify(retry));
    const repeat = await pushOne(shop, event);
    assert.deepEqual([repeat.status, repeat.code, repeat.result.ledgerEntryId], ["duplicate", "ALREADY_SYNCED", saved.id]);
    await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);
    await assertAudited(shop, -80);
  });

  test("a refused one stays refused when there is room later, and a new one is saved", async () => {
    const { shop } = await openKhata(50);
    const event = adjustment(-80, shop.customer);
    assertRefused(await pushOne(shop, event), NEGATIVE);
    await shop.apply(creditSale(shop, 300));

    assertRefused(await pushOne(shop, event), NEGATIVE);
    await assertKhata(shop, [["credit", 50], ["credit", 300]]);
    assert.deepEqual(await openReviews(shop), [[event.eventId, NEGATIVE]]);

    // Also under the same key: a refusal saves no entry that could answer for it.
    const again = await shop.apply(adjustment(-80, shop.customer, { id: event.entity_id }));
    assert.deepEqual([again.result.newBalance, again.result.idempotentReplay], [270, undefined]);
    await assertKhata(shop, [["credit", 50], ["credit", 300], ["adjustment", -80]]);
    await assertAudited(shop, -80);
  });

  test("the audit entry cannot be stored: nothing is saved, and the retry saves it", async () => {
    const { shop } = await openKhata(100);
    const event = adjustment(-80, shop.customer);
    const { answer, hold } = await stopped(() => pushOne(shop, event), WRITTEN.adjustment);
    hold.fail(LOST_CONNECTION());
    const failed = await answer;
    assert.deepEqual([failed.status, failed.result.retryable], ["failed", true], JSON.stringify(failed));
    await assertKhata(shop, [["credit", 100]]);
    await assertAudited(shop);

    await shop.apply(event);
    await assertKhata(shop, [["credit", 100], ["adjustment", -80]]);
    await assertAudited(shop, -80);
  });
}
