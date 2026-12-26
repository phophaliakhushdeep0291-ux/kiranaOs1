import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { createProduct, createTenant, unique } from "./factories.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// One real supplier payment reduces a purchase balance once, however many sync
// events carry it. The event id names a delivery; `paymentId` names the payment.
// The ledger used to be keyed by the event, so one ₹250 payment delivered under
// two event ids took ₹500 off the due. Two genuine payments may share an amount,
// so nothing here may ever be recognised by amount or time.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("supplier payment identity tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { PrismaClient } = await import("../../src/db.js");
  const { pushOfflineActions } = await import("../../src/modules/sync/sync.service.js");
  const { recordSupplierPayment } = await import("../../src/modules/suppliers/supplierPayments.service.js");
  const { postFinancialLedgerRows } = await import("../../src/modules/finance/general-ledger.service.js");
  const { resolveOperationalLocation } = await import("../../src/modules/stores/location-context.service.js");
  const db = ctx.db;

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));

  async function counter() {
    const tenant = await createTenant(db);
    const shopId = tenant.shop.id;
    const product = await createProduct(db, shopId);
    // The first request in a shop creates its primary location. Do that here, so
    // a race below is between two payments and nothing else.
    await resolveOperationalLocation(shopId);
    const user = { userId: tenant.owner.id, role: "owner", shopId, deviceId: "till-1" };
    const push = async (...events) => (await pushOfflineActions(shopId, events, user)).results;
    const buy = () => db.purchaseHistory.create({ data: {
      shopId, productId: product.id, supplierName: "Ledger Supplier", qtyBase: 2, pricePerRateUnit: 500, totalCost: 1000,
      billAmount: 1000, purchasePaidAmount: 0, purchaseDueAmount: 1000, purchasePaymentStatus: "due",
    } });
    return { shopId, user, ownerPin: tenant.ownerPin, push, buy, purchase: await buy() };
  }

  /** What the till queues for a payment. A new event id each time; the payment's own id is the caller's. */
  function delivery(purchase, paymentId, overrides = {}) {
    const eventId = unique("event");
    return { eventId, clientEventId: eventId, type: "RECORD_SUPPLIER_PAYMENT", entity_type: "payment", entity_id: paymentId, payload: {
      purchaseHistoryId: purchase.id, paymentId, amount: 250, mode: "upi", reference: "UTR-1001", paidAt: "2026-12-20T06:30:00.000Z", ...overrides,
    } };
  }

  function reversal(paymentId, ownerPin) {
    const eventId = unique("event-reverse");
    return { eventId, clientEventId: eventId, type: "REVERSE_SUPPLIER_PAYMENT", ownerPin, payload: { paymentId, reason: "Wrong supplier", ownerPin } };
  }

  const paymentRows = (shopId) => db.financialLedger.findMany({ where: { shopId, sourceType: "supplier_payment" }, orderBy: { createdAt: "asc" } });

  async function books(shopId, purchase) {
    const [row, payments, journals, audits, reversals] = await Promise.all([
      db.purchaseHistory.findUniqueOrThrow({ where: { id: purchase.id } }),
      db.financialLedger.count({ where: { shopId, sourceType: "supplier_payment" } }),
      db.journalEntry.count({ where: { shopId, sourceType: "supplier_payment" } }),
      db.auditLog.count({ where: { shopId, action: "SUPPLIER_PAYMENT_RECORDED" } }),
      db.financialLedger.count({ where: { shopId, sourceType: "supplier_payment_reversal" } }),
    ]);
    assert.equal(row.purchaseDueAmountPaise ?? BigInt(row.purchaseDueAmount * 100), BigInt(row.purchaseDueAmount * 100), "the paise shadow agrees");
    return { due: row.purchaseDueAmount, paid: row.purchasePaidAmount, payments, journals, audits, reversals };
  }

  const PAID_ONCE = { due: 750, paid: 250, payments: 1, journals: 1, audits: 1, reversals: 0 };

  /**
   * Put a posted row back in the shape an earlier release left it: keyed by the
   * event that delivered it, and before 14 October 2026 with no details hash.
   */
  async function asHistorical(row, idempotencyKey, { hash = true } = {}) {
    const evidence = JSON.parse(row.evidenceJson);
    if (!hash) delete evidence.paymentDetailsHash;
    return db.financialLedger.update({ where: { id: row.id }, data: { idempotencyKey, evidenceJson: JSON.stringify(evidence) } });
  }

  /** The damage the old key could do: the same payment posted a second time, under another event. */
  async function postHistoricalDuplicate(shopId, purchase, original) {
    const [copy] = await postFinancialLedgerRows(db, [{
      shopId, purchaseBillId: purchase.id, sourceType: "supplier_payment", sourceId: original.sourceId, entryType: "supplier_payment",
      direction: "debit", amountPaise: original.amountPaise, paymentMode: original.paymentMode, businessDate: original.businessDate,
      idempotencyKey: `supplier-payment:${unique("old-event")}`, evidenceJson: original.evidenceJson,
    }]);
    await db.purchaseHistory.update({ where: { id: purchase.id }, data: { purchasePaidAmount: 500, purchaseDueAmount: 500, purchasePaidAmountPaise: 50000n, purchaseDueAmountPaise: 50000n } });
    return copy;
  }

  describe("one payment, any number of deliveries", () => {
    test("one ₹250 payment under two event ids leaves ₹750 due", async () => {
      const { shopId, purchase, push } = await counter();
      const [first] = await push(delivery(purchase, "payment-a"));
      const [second] = await push(delivery(purchase, "payment-a"));

      assert.equal(first.status, "synced");
      assert.equal(second.status, "synced", "the second delivery is an answer, not an error to park");
      assert.equal(second.result.idempotentReplay, true);
      assert.equal(second.serverId, first.serverId, "both deliveries name the same ledger row");
      assert.deepEqual(await books(shopId, purchase), PAID_ONCE);
    });

    test("two deliveries in one push post once", async () => {
      const { shopId, purchase, push } = await counter();
      const results = await push(delivery(purchase, "payment-a"), delivery(purchase, "payment-a"));
      assert.deepEqual(results.map((row) => row.status), ["synced", "synced"]);
      assert.deepEqual(await books(shopId, purchase), PAID_ONCE);
    });

    // Once a delivery is acknowledged the till maps the payment's local id to the
    // server's ledger row id and rewrites it inside every payload still queued.
    test("a queued delivery whose paymentId became the ledger row id is the same payment", async () => {
      const { shopId, purchase, push } = await counter();
      const [first] = await push(delivery(purchase, "payment-a"));
      const [second] = await push(delivery(purchase, first.serverId));
      assert.equal(second.status, "synced");
      assert.equal(second.result.paymentId, "payment-a", "the payment keeps its own id");
      assert.deepEqual(await books(shopId, purchase), PAID_ONCE);
    });

    test("a different paymentId for the same ₹250 is a second payment", async () => {
      const { shopId, purchase, push } = await counter();
      await push(delivery(purchase, "payment-a"));
      const [second] = await push(delivery(purchase, "payment-b"));
      assert.equal(second.status, "synced");
      assert.equal(second.result.idempotentReplay, undefined);
      assert.deepEqual(await books(shopId, purchase), { due: 500, paid: 500, payments: 2, journals: 2, audits: 2, reversals: 0 });
    });

    test("another shop's identical paymentId is its own payment", async () => {
      const one = await counter();
      const two = await counter();
      await one.push(delivery(one.purchase, "payment-a"));
      await two.push(delivery(two.purchase, "payment-a"));
      assert.deepEqual(await books(one.shopId, one.purchase), PAID_ONCE);
      assert.deepEqual(await books(two.shopId, two.purchase), PAID_ONCE);
    });

    test("the database refuses a second posting from a writer that never looked", async () => {
      const { shopId, purchase, push } = await counter();
      await push(delivery(purchase, "payment-a"));
      const [{ id, createdAt, ...row }] = await paymentRows(shopId);
      assert.equal(row.idempotencyKey, "supplier-payment-id:payment-a", "the key follows the payment, not its delivery");
      await assert.rejects(postFinancialLedgerRows(db, [row]), { code: "P2002" });
      assert.deepEqual(await books(shopId, purchase), PAID_ONCE);
    });

    test("the assistant and the till cannot post one payment between them", async () => {
      const { shopId, user, purchase, push } = await counter();
      const { payload } = delivery(purchase, "assistant:plan-1:0");
      await recordSupplierPayment(shopId, payload, user);
      const [synced] = await push(delivery(purchase, payload.paymentId));
      assert.equal(synced.result.idempotentReplay, true);
      assert.equal((await recordSupplierPayment(shopId, payload, user)).idempotentReplay, true);
      assert.deepEqual(await books(shopId, purchase), PAID_ONCE);
    });
  });

  describe("the same paymentId with changed details", () => {
    for (const [name, change] of [
      ["amount", { amount: 300 }],
      ["mode", { mode: "cash" }],
      ["reference", { reference: "UTR-9999" }],
    ]) {
      test(`a changed ${name} is refused for review and changes nothing`, async () => {
        const { shopId, purchase, push } = await counter();
        await push(delivery(purchase, "payment-a"));
        const changed = delivery(purchase, "payment-a", change);
        const [result] = await push(changed);
        assert.equal(result.status, "conflict");
        assert.equal(result.code, "IDEMPOTENCY_KEY_REUSED");
        assert.equal(result.result.retryable, false);
        assert.equal(await db.syncConflict.count({ where: { shopId, sourceEventId: changed.eventId, status: "open" } }), 1);
        assert.deepEqual(await books(shopId, purchase), PAID_ONCE);
      });
    }

    test("a changed purchase is refused and neither purchase moves", async () => {
      const { shopId, purchase, buy, push } = await counter();
      const other = await buy();
      await push(delivery(purchase, "payment-a"));
      const [result] = await push(delivery(other, "payment-a"));
      assert.equal(result.code, "IDEMPOTENCY_KEY_REUSED");
      assert.deepEqual(await books(shopId, purchase), PAID_ONCE);
      assert.equal((await books(shopId, other)).due, 1000);
    });
  });

  test("retrying a payment that was reversed does not pay again", async () => {
    const { shopId, purchase, ownerPin, push } = await counter();
    const [paid] = await push(delivery(purchase, "payment-a"));
    const [reversed] = await push(reversal("payment-a", ownerPin));
    assert.equal(reversed.status, "synced");
    for (const paymentId of ["payment-a", paid.serverId]) {
      const [retry] = await push(delivery(purchase, paymentId));
      assert.equal(retry.result.idempotentReplay, true);
    }
    assert.deepEqual(await books(shopId, purchase), { due: 1000, paid: 0, payments: 1, journals: 1, audits: 1, reversals: 1 });
  });

  describe("rows an earlier release keyed by event id", () => {
    for (const [name, key, options] of [
      ["with a details hash", "supplier-payment:old-event", {}],
      ["without a details hash", "supplier-payment:old-event", { hash: false }],
      ["posted by the assistant", "payment-a", {}],
    ]) {
      test(`a row ${name} is recognised on replay`, async () => {
        const { shopId, purchase, push } = await counter();
        await push(delivery(purchase, "payment-a"));
        const row = await asHistorical((await paymentRows(shopId))[0], key, options);

        const [replay] = await push(delivery(purchase, "payment-a"));
        assert.equal(replay.status, "synced");
        assert.equal(replay.serverId, row.id);
        const [changed] = await push(delivery(purchase, "payment-a", { amount: 300 }));
        assert.equal(changed.code, "IDEMPOTENCY_KEY_REUSED");
        assert.deepEqual(await books(shopId, purchase), PAID_ONCE);
        assert.equal((await paymentRows(shopId))[0].idempotencyKey, key, "the historical row is left as it was");
      });
    }

    test("a payment already posted twice goes to review, untouched", async () => {
      const { shopId, purchase, buy, push } = await counter();
      const checkDuplicates = () => {
        const run = spawnSync(process.execPath, ["scripts/check-supplier-payment-duplicates.js"], { env: process.env, encoding: "utf8" });
        return { status: run.status, lines: `${run.stdout}${run.stderr}`.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)) };
      };
      await push(delivery(purchase, "payment-a"));
      await push(delivery(await buy(), "payment-b"));
      assert.equal(checkDuplicates().status, 0, "two payments of one amount are not a duplicate");

      const original = await asHistorical((await paymentRows(shopId)).find((row) => row.sourceId === "payment-a"), "supplier-payment:old-event");
      const copy = await postHistoricalDuplicate(shopId, purchase, original);
      const before = await paymentRows(shopId);

      const again = delivery(purchase, "payment-a");
      const [result] = await push(again);
      assert.equal(result.status, "conflict");
      assert.equal(result.code, "SUPPLIER_PAYMENT_DUPLICATED");
      const review = await db.syncConflict.findFirstOrThrow({ where: { shopId, sourceEventId: again.eventId } });
      assert.equal(review.status, "open");
      assert.deepEqual(JSON.parse(review.serverSnapshotJson).ledgerEntryIds.sort(), [original.id, copy.id].sort());

      assert.deepEqual(await paymentRows(shopId), before, "nothing is merged, rekeyed or deleted");
      assert.equal((await books(shopId, purchase)).due, 500, "the balance waits for a person");

      const report = checkDuplicates();
      assert.equal(report.status, 1);
      const group = report.lines.find((line) => line.type === "supplier_payment_duplicate");
      assert.equal(group.shopId, shopId);
      assert.equal(group.paymentId, "payment-a");
      assert.deepEqual(group.entries.map((entry) => entry.ledgerEntryId).sort(), [original.id, copy.id].sort());
      assert.deepEqual(await paymentRows(shopId), before, "the report only reads");
    });
  });

  // SQLite has one writer, so two open transactions cannot be made to overlap.
  describe("simultaneous deliveries on PostgreSQL", { skip: isSqliteTestDatabaseUrl(TEST_DATABASE_URL) && "needs PostgreSQL" }, () => {
    /**
     * Starts the deliveries while a third connection holds `lock`, and lets go only
     * once PostgreSQL itself reports one waiting backend per delivery. By then each
     * has looked for the payment, found nothing, and is at its first write.
     */
    async function race(lock, waitingOn, deliveries) {
      const gate = new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
      let release;
      const released = new Promise((resolve) => { release = resolve; });
      try {
        let held;
        const isHeld = new Promise((resolve) => { held = resolve; });
        const holding = gate.$transaction(async (tx) => { await lock(tx); held(); await released; }, { timeout: 30_000 });
        await Promise.race([isHeld, holding]);

        const racing = Promise.all(deliveries.map((deliver) => deliver()));
        const deadline = Date.now() + 4_000;
        let waiting = [];
        while (waiting.length < deliveries.length && Date.now() < deadline) {
          waiting = await db.$queryRaw`SELECT pid, query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        }
        release();
        await holding;
        const results = await racing;
        assert.equal(new Set(waiting.map((row) => row.pid)).size, deliveries.length, "each delivery waited on a connection of its own");
        for (const row of waiting) assert.match(row.query, waitingOn);
        return results;
      } finally {
        release();
        await gate.$disconnect();
      }
    }

    test("two simultaneous deliveries of one payment produce exactly one posting", async () => {
      const { shopId, purchase, push } = await counter();
      const results = (await race(
        (tx) => tx.$queryRaw`SELECT "id" FROM "PurchaseHistory" WHERE "id" = ${purchase.id} FOR UPDATE`,
        /UPDATE .*"PurchaseHistory"/,
        [() => push(delivery(purchase, "payment-a")), () => push(delivery(purchase, "payment-a"))],
      )).flat();
      assert.deepEqual(results.map((row) => row.status), ["synced", "synced"]);
      assert.equal(results.filter((row) => row.result.idempotentReplay).length, 1, "one posted, one recognised it");
      assert.equal(results[0].serverId, results[1].serverId);
      assert.deepEqual(await books(shopId, purchase), PAID_ONCE);
    });

    // Different purchases share no purchase row to collide on, so this one meets
    // at the shop's posting lock instead.
    test("one payment aimed at two purchases at once lands on only one of them", async () => {
      const { shopId, purchase, buy, push } = await counter();
      const other = await buy();
      const results = (await race(
        (tx) => tx.$executeRaw`UPDATE "Shop" SET "updatedAt" = "updatedAt" WHERE "id" = ${shopId}`,
        /UPDATE "Shop"/,
        [() => push(delivery(purchase, "payment-a")), () => push(delivery(other, "payment-a"))],
      )).flat();
      assert.deepEqual(results.map((row) => row.status).sort(), ["conflict", "synced"]);
      assert.equal(results.find((row) => row.status === "conflict").code, "IDEMPOTENCY_KEY_REUSED");
      const [one, two] = [await books(shopId, purchase), await books(shopId, other)];
      assert.deepEqual([one.due, two.due].sort(), [1000, 750]);
      assert.deepEqual({ ...one, due: 0, paid: 0 }, { due: 0, paid: 0, payments: 1, journals: 1, audits: 1, reversals: 0 });
    });

    test("two different payments of one amount, delivered at once, both post", async () => {
      const { shopId, purchase, push } = await counter();
      const results = (await race(
        (tx) => tx.$queryRaw`SELECT "id" FROM "PurchaseHistory" WHERE "id" = ${purchase.id} FOR UPDATE`,
        /UPDATE .*"PurchaseHistory"/,
        [() => push(delivery(purchase, "payment-a")), () => push(delivery(purchase, "payment-b"))],
      )).flat();
      assert.deepEqual(results.map((row) => row.status), ["synced", "synced"]);
      assert.deepEqual(await books(shopId, purchase), { due: 500, paid: 500, payments: 2, journals: 2, audits: 2, reversals: 0 });
    });
  });
}
