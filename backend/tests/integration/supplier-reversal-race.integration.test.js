import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { createProduct, createTenant, unique } from "./factories.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// One supplier payment is reversed at most once, whatever arrives with it. The
// reversal used to look at the payment and the purchase before anything stopped them
// changing, and was keyed by the event that carried it: two events could each reverse
// one payment, and a reversal could write a paid and due worked out from figures that
// another change had already replaced.
//
// Every test goes through the sync push the till uses.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("supplier reversal race tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { PrismaClient } = await import("../../src/db.js");
  const { pushOfflineActions } = await import("../../src/modules/sync/sync.service.js");
  const { postFinancialLedgerRows } = await import("../../src/modules/finance/general-ledger.service.js");
  const { resolveOperationalLocation } = await import("../../src/modules/stores/location-context.service.js");
  const db = ctx.db;

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));

  const PAYMENT = "supplier_payment";
  const REVERSAL = "supplier_payment_reversal";
  const DUE = { bill: 1000, paid: 0, due: 1000, status: "due" };
  const DELETED = { bill: 0, paid: 0, due: 0, status: "deleted" };
  const statusOf = (bill, paid) => (bill - paid <= 0 ? "paid" : paid > 0 ? "partial" : "due");
  const localId = (prefix) => `${prefix}_${unique("local")}`;

  function envelope(type, entityType, entityId, payload, ownerPin) {
    const eventId = unique("event");
    return { eventId, clientEventId: eventId, type, operation_type: type, entity_type: entityType, entity_id: entityId, ...(ownerPin ? { ownerPin } : {}), payload };
  }

  async function counter() {
    const tenant = await createTenant(db);
    const shopId = tenant.shop.id;
    const product = await createProduct(db, shopId, { stockBaseQty: 0 });
    // The first request in a shop creates its primary location. Do that here, so
    // a race below is between two changes to one purchase and nothing else.
    await resolveOperationalLocation(shopId);
    const user = { userId: tenant.owner.id, role: "owner", shopId, deviceId: "till-1" };
    const shop = { shopId, product, user, ownerPin: tenant.ownerPin };
    shop.push = async (...events) => (await pushOfflineActions(shopId, events, user)).results;
    shop.apply = async (event) => {
      const [result] = await shop.push(event);
      assert.equal(result.status, "synced", JSON.stringify(result));
      return result;
    };
    /** Syncs one purchase of two pieces, with `paid` handed over while buying. */
    shop.buy = async ({ bill = 1000, paid = 0 } = {}) => {
      const movementId = localId("stock_purchase");
      const result = await shop.apply(envelope("STOCK_PURCHASE", "inventory_movement", movementId, {
        movementId, clientMovementId: movementId, idempotencyKey: `stock-purchase:${product.id}:${movementId}`,
        productId: product.id, quantity: 2, enteredUnit: "piece", supplierName: "Acme Traders", invoiceNumber: "INV-1", billAmount: bill,
        purchasePaymentStatus: statusOf(bill, paid), purchasePaidAmount: paid, purchaseDueAmount: (Math.round(bill * 100) - Math.round(paid * 100)) / 100, ...(paid > 0 ? { purchasePaymentMode: "cash" } : {}),
      }));
      return { id: result.purchaseHistoryId, stockId: result.stockLedgerId };
    };
    /** Syncs one supplier payment and returns it with its ledger row's id. */
    shop.pay = async (mine, amount, paymentId) => {
      const event = payment(mine, amount, paymentId);
      return { paymentId: event.payload.paymentId, ledgerId: (await shop.apply(event)).serverId };
    };
    return shop;
  }

  function payment(mine, amount, paymentId = localId("supplier_payment")) {
    return envelope("RECORD_SUPPLIER_PAYMENT", "payment", paymentId, { purchaseHistoryId: mine.id, paymentId, amount, mode: "upi", reference: null, paidAt: "2026-12-25T10:30:00.000Z" });
  }
  /** What `reverseSupplierPaymentLocal` queues, less the purchase figures the server does not read. */
  function reversal(shop, paymentId, reason = "Wrong supplier") {
    return envelope("REVERSE_SUPPLIER_PAYMENT", "payment", paymentId, { paymentId, reason, ownerPin: shop.ownerPin }, shop.ownerPin);
  }
  /** The owner raises the bill from a screen that shows ₹1000 with `paid` paid. */
  function edit(shop, mine, paid, bill) {
    return envelope("UPDATE_PURCHASE_BILL", "purchase_history", mine.id, {
      purchaseHistoryId: mine.id, supplierName: "Acme Traders", invoiceNumber: "INV-1", billAmount: bill, purchasePaidAmount: paid, purchaseDueAmount: bill - paid,
      purchasePaymentStatus: statusOf(bill, paid), purchasePaymentMode: paid > 0 ? "cash" : null, ownerPin: shop.ownerPin, reason: "Owner-approved purchase edit",
      match: { source: "purchase_bill", displayId: mine.id, productId: shop.product.id, supplierId: "", supplierName: "Acme Traders", invoiceNumber: "INV-1", billAmount: 1000, purchasePaidAmount: paid, purchaseDueAmount: 1000 - paid },
    }, shop.ownerPin);
  }
  const remove = (shop, mine) => envelope("DELETE_PURCHASE_BILL", "purchase_history", mine.id, { purchaseHistoryId: mine.id, ownerPin: shop.ownerPin, reason: "Entered twice" }, shop.ownerPin);

  /** The purchase's money, once its rupees, its paise and its stock movement's copy all agree. */
  async function money({ id, stockId }) {
    const purchase = await db.purchaseHistory.findUniqueOrThrow({ where: { id } });
    const movement = await db.stockLedger.findUniqueOrThrow({ where: { id: stockId } });
    const views = [[purchase, "billAmount"], [movement, "purchaseBillAmount"]].map(([row, bill]) => {
      for (const field of [bill, "purchasePaidAmount", "purchaseDueAmount"]) assert.equal(row[`${field}Paise`], BigInt(Math.round(row[field] * 100)), `${field} and its paise agree`);
      return { bill: row[bill], paid: row.purchasePaidAmount, due: row.purchaseDueAmount, status: row.purchasePaymentStatus };
    });
    assert.deepEqual(views[1], views[0], "the stock movement repeats the purchase's money");
    assert.equal(purchase.purchasePaidAmountPaise + purchase.purchaseDueAmountPaise, purchase.billAmountPaise, "paid and due add up to the bill");
    return views[0];
  }

  const rowsOf = (shopId, sourceType) => db.financialLedger.findMany({ where: { shopId, sourceType }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });

  /** Exactly these payments are reversed: one ledger row, one journal and one audit entry each. */
  async function assertReversed(shopId, ...ledgerIds) {
    const rows = await rowsOf(shopId, REVERSAL);
    assert.deepEqual(rows.map((row) => row.sourceId).sort(), [...ledgerIds].sort(), "one reversal row for each reversed payment");
    const audits = await db.auditLog.findMany({ where: { shopId, action: "SUPPLIER_PAYMENT_REVERSED" } });
    assert.deepEqual(audits.map((row) => row.entityId).sort(), rows.map((row) => row.id).sort(), "one audit entry for each reversal row");
    assert.equal(await db.journalEntry.count({ where: { shopId, sourceType: REVERSAL } }), rows.length, "one journal for each reversal row");
    const originals = new Map((await rowsOf(shopId, PAYMENT)).map((row) => [row.id, row]));
    for (const row of rows) {
      const original = originals.get(row.sourceId);
      assert.deepEqual([row.amountPaise, row.purchaseBillId], [-original.amountPaise, original.purchaseBillId], "it takes back exactly what was paid");
    }
  }

  /** Everything a reversal could touch. */
  async function books(shopId) {
    const where = { shopId };
    const orderBy = { id: "asc" };
    return {
      purchases: await db.purchaseHistory.findMany({ where, orderBy }),
      movements: await db.stockLedger.findMany({ where, orderBy }),
      ledger: await db.financialLedger.findMany({ where, orderBy }),
      journals: await db.journalEntry.count({ where }),
      audits: await db.auditLog.count({ where: { shopId, action: { in: ["SUPPLIER_PAYMENT_RECORDED", "SUPPLIER_PAYMENT_REVERSED"] } } }),
    };
  }

  const refusal = (result) => ({ status: result.status, code: result.code, retryable: result.result?.retryable });
  const refused = (code) => ({ status: "conflict", code, retryable: false });
  const ids = (result) => [result.serverId, result.result.reversalLedgerEntryId, result.result.originalLedgerEntryId, result.result.paymentId, result.result.purchaseHistoryId];

  /** The reversal changed nothing and waits for a person. */
  async function assertRefused(shop, event, code) {
    const before = await books(shop.shopId);
    const [result] = await shop.push(event);
    assert.deepEqual(refusal(result), refused(code), JSON.stringify(result));
    assert.deepEqual(await books(shop.shopId), before, "nothing moved");
    const review = await db.syncConflict.findFirstOrThrow({ where: { shopId: shop.shopId, sourceEventId: event.eventId } });
    assert.equal(review.status, "open", "it is waiting for a person");
    return { result, snapshot: JSON.parse(review.serverSnapshotJson) };
  }

  /** The server stopped after saving the change and before recording that the event was done. */
  const lostReceipt = (shop, event) => db.offlineSyncEvent.update({
    where: { shopId_eventId: { shopId: shop.shopId, eventId: event.eventId } },
    data: { status: "processing", resultJson: null, updatedAt: new Date(Date.now() - 10 * 60_000) },
  });

  /** A reversal as releases before December 2026 saved it: keyed by its event, which its evidence did not repeat. */
  async function asHistorical(event, reversalId) {
    const row = await db.financialLedger.findUniqueOrThrow({ where: { id: reversalId } });
    const { version, capturedAt, sourceType, sourceId, purchaseBillId, supplierId, entryType, amountPaise, paymentMode } = JSON.parse(row.evidenceJson);
    return db.financialLedger.update({ where: { id: row.id }, data: {
      idempotencyKey: `supplier-payment-reversal:${event.eventId}`,
      evidenceJson: JSON.stringify({ version, capturedAt, sourceType, sourceId, purchaseBillId, supplierId, entryType, amountPaise, paymentMode }),
    } });
  }

  /** The damage the old payment key could do: one payment posted a second time, under another event. */
  async function postAgain(shopId, mine, ledgerId, { sourceId } = {}) {
    const original = await db.financialLedger.findUniqueOrThrow({ where: { id: ledgerId } });
    const [copy] = await postFinancialLedgerRows(db, [{
      shopId, purchaseBillId: mine.id, sourceType: PAYMENT, sourceId: sourceId ?? original.sourceId, entryType: PAYMENT, direction: "debit",
      amountPaise: original.amountPaise, paymentMode: original.paymentMode, businessDate: original.businessDate,
      idempotencyKey: `supplier-payment:${unique("old-event")}`, evidenceJson: original.evidenceJson,
    }]);
    const purchase = await db.purchaseHistory.findUniqueOrThrow({ where: { id: mine.id } });
    const paid = purchase.purchasePaidAmount + Number(original.amountPaise) / 100;
    const due = purchase.billAmount - paid;
    const figures = { purchasePaidAmount: paid, purchaseDueAmount: due, purchasePaidAmountPaise: BigInt(paid * 100), purchaseDueAmountPaise: BigInt(due * 100) };
    await db.purchaseHistory.update({ where: { id: mine.id }, data: figures });
    await db.stockLedger.update({ where: { id: mine.stockId }, data: figures });
    return copy.id;
  }

  describe("one after another", () => {
    test("a reversal takes back what was paid later and leaves what was paid while buying", async () => {
      const shop = await counter();
      const mine = await shop.buy({ paid: 300 });
      const paid = await shop.pay(mine, 250);
      const done = await shop.apply(reversal(shop, paid.paymentId));
      assert.deepEqual([done.result.originalLedgerEntryId, done.result.paymentId, done.result.purchaseHistoryId, done.result.amountPaid], [paid.ledgerId, paid.paymentId, mine.id, -250]);
      assert.equal(done.serverId, (await rowsOf(shop.shopId, REVERSAL))[0].id);
      assert.deepEqual(await money(mine), { bill: 1000, paid: 300, due: 700, status: "partial" });
      await assertReversed(shop.shopId, paid.ledgerId);
    });

    test("two different payments are each reversed, to the paisa", async () => {
      const shop = await counter();
      const mine = await shop.buy({ bill: 1000.55 });
      const one = await shop.pay(mine, 250.15);
      const two = await shop.pay(mine, 100.1);
      await shop.apply(reversal(shop, one.paymentId));
      assert.deepEqual(await money(mine), { bill: 1000.55, paid: 100.1, due: 900.45, status: "partial" });
      await shop.apply(reversal(shop, two.ledgerId));
      assert.deepEqual(await money(mine), { bill: 1000.55, paid: 0, due: 1000.55, status: "due" });
      await assertReversed(shop.shopId, one.ledgerId, two.ledgerId);
    });

    test("two payments alike in everything but their id are two payments", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const [one, two] = [await shop.pay(mine, 250), await shop.pay(mine, 250)];
      await shop.apply(reversal(shop, one.paymentId));
      assert.deepEqual(await money(mine), { bill: 1000, paid: 250, due: 750, status: "partial" });
      await shop.apply(reversal(shop, two.paymentId));
      assert.deepEqual(await money(mine), DUE);
      await assertReversed(shop.shopId, one.ledgerId, two.ledgerId);
    });

    test("the same event sent again is answered with the first reversal", async () => {
      const shop = await counter();
      const mine = await shop.buy({ paid: 300 });
      const paid = await shop.pay(mine, 250);
      const event = reversal(shop, paid.paymentId);
      const first = await shop.apply(event);
      const settled = await books(shop.shopId);

      const [repeated] = await shop.push(event);
      assert.equal(repeated.status, "duplicate");
      assert.deepEqual(ids(repeated), ids(first));

      await lostReceipt(shop, event);
      const replayed = await shop.apply(event);
      assert.equal(replayed.result.idempotentReplay, true);
      assert.deepEqual(ids(replayed), ids(first));

      // Once the payment is acknowledged, the till rewrites its id inside events still queued.
      await lostReceipt(shop, event);
      const rewritten = await shop.apply({ ...event, payload: { ...event.payload, paymentId: paid.ledgerId } });
      assert.equal(rewritten.result.idempotentReplay, true);
      assert.deepEqual(ids(rewritten), ids(first));
      assert.deepEqual(await books(shop.shopId), settled, "sending it again changes nothing");
    });

    test("another event cannot reverse the payment again, by either of its ids", async () => {
      const shop = await counter();
      const mine = await shop.buy({ paid: 300 });
      const paid = await shop.pay(mine, 250);
      await shop.apply(reversal(shop, paid.paymentId));
      await assertRefused(shop, reversal(shop, paid.paymentId), "PAYMENT_ALREADY_REVERSED");
      await assertRefused(shop, reversal(shop, paid.ledgerId), "PAYMENT_ALREADY_REVERSED");
      assert.deepEqual(await money(mine), { bill: 1000, paid: 300, due: 700, status: "partial" });
      await assertReversed(shop.shopId, paid.ledgerId);
    });

    test("another shop's payment is not found, and one id in two shops is two payments", async () => {
      const [mine, theirs] = [await counter(), await counter()];
      const [myPurchase, theirPurchase] = [await mine.buy(), await theirs.buy()];
      const theirOwn = await theirs.pay(theirPurchase, 250, "payment-b");
      const untouched = await books(theirs.shopId);
      await assertRefused(mine, reversal(mine, theirOwn.paymentId), "NOT_FOUND");
      await assertRefused(mine, reversal(mine, theirOwn.ledgerId), "NOT_FOUND");
      assert.deepEqual(await books(theirs.shopId), untouched);

      const shared = [await mine.pay(myPurchase, 100, "payment-a"), await theirs.pay(theirPurchase, 100, "payment-a")];
      await mine.apply(reversal(mine, "payment-a"));
      await assertReversed(mine.shopId, shared[0].ledgerId);
      await assertReversed(theirs.shopId);
      assert.deepEqual(await money(theirPurchase), { bill: 1000, paid: 350, due: 650, status: "partial" });
    });

    test("a payment made after the reversal stands on its own", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const first = await shop.pay(mine, 1000);
      await shop.apply(reversal(shop, first.paymentId));
      await shop.pay(mine, 400);
      assert.deepEqual(await money(mine), { bill: 1000, paid: 400, due: 600, status: "partial" });
      await assertReversed(shop.shopId, first.ledgerId);
    });

    test("a reversal after the bill was corrected uses the corrected bill", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const paid = await shop.pay(mine, 250);
      await shop.apply(edit(shop, mine, 250, 1200));
      await shop.apply(reversal(shop, paid.paymentId));
      assert.deepEqual(await money(mine), { bill: 1200, paid: 0, due: 1200, status: "due" });
    });

    test("a payment on a deleted purchase can be reversed, and the purchase stays deleted", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const paid = await shop.pay(mine, 250);
      await shop.apply(remove(shop, mine));
      await shop.apply(reversal(shop, paid.paymentId));
      assert.deepEqual(await money(mine), DELETED);
      await assertReversed(shop.shopId, paid.ledgerId);
    });
  });

  describe("a reversal saved by an earlier release, keyed by its event", () => {
    test("is still recognised: its own event is a replay, any other is refused", async () => {
      const shop = await counter();
      const mine = await shop.buy({ paid: 300 });
      const paid = await shop.pay(mine, 250);
      const event = reversal(shop, paid.paymentId);
      const first = await shop.apply(event);
      await asHistorical(event, first.serverId);
      const settled = await books(shop.shopId);

      await lostReceipt(shop, event);
      const replayed = await shop.apply(event);
      assert.equal(replayed.result.idempotentReplay, true);
      assert.deepEqual(ids(replayed), ids(first));
      await assertRefused(shop, reversal(shop, paid.paymentId), "PAYMENT_ALREADY_REVERSED");
      assert.deepEqual(await books(shop.shopId), settled, "the older row is left as it was");
    });
  });

  test("the database refuses a second reversal from a writer that never looked", async () => {
    const shop = await counter();
    const mine = await shop.buy();
    const paid = await shop.pay(mine, 250);
    await shop.apply(reversal(shop, paid.paymentId));
    const [{ id, createdAt, ...row }] = await rowsOf(shop.shopId, REVERSAL);
    assert.ok(row.idempotencyKey.endsWith(paid.ledgerId), "the key follows the payment, not the event that reversed it");
    await assert.rejects(postFinancialLedgerRows(db, [row]), { code: "P2002" });
    await assertReversed(shop.shopId, paid.ledgerId);
  });

  describe("a payment an earlier release posted twice", () => {
    async function postedTwice() {
      const shop = await counter();
      const mine = await shop.buy();
      const paid = await shop.pay(mine, 250);
      return { shop, mine, paid, copyId: await postAgain(shop.shopId, mine, paid.ledgerId) };
    }

    test("goes to review when the reversal does not say which posting", async () => {
      const { shop, mine, paid, copyId } = await postedTwice();
      const { result, snapshot } = await assertRefused(shop, reversal(shop, paid.paymentId), "SUPPLIER_PAYMENT_DUPLICATED");
      assert.deepEqual([snapshot.paymentId, snapshot.ledgerEntryIds, snapshot.purchaseHistoryIds], [paid.paymentId, [paid.ledgerId, copyId], [mine.id]]);
      // Installed tills replace a message that mentions these with "needs one more retry".
      assert.doesNotMatch(result.error, /purchase|payment|udhar|ledger/i);
      assert.ok(result.error.length <= 160, result.error);
    });

    test("is reversed one exact posting at a time, by ledger id", async () => {
      const { shop, mine, paid, copyId } = await postedTwice();
      await shop.apply(reversal(shop, copyId));
      assert.deepEqual(await money(mine), { bill: 1000, paid: 250, due: 750, status: "partial" });
      await assertReversed(shop.shopId, copyId);
      await assertRefused(shop, reversal(shop, copyId), "PAYMENT_ALREADY_REVERSED");
      await assertRefused(shop, reversal(shop, paid.paymentId), "SUPPLIER_PAYMENT_DUPLICATED");

      await shop.apply(reversal(shop, paid.ledgerId));
      assert.deepEqual(await money(mine), DUE);
      await assertReversed(shop.shopId, paid.ledgerId, copyId);
      await assertRefused(shop, reversal(shop, paid.paymentId), "PAYMENT_ALREADY_REVERSED");
    });

    test("is exact when the second posting was saved under the first one's ledger id", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const paid = await shop.pay(mine, 250);
      const copyId = await postAgain(shop.shopId, mine, paid.ledgerId, { sourceId: paid.ledgerId });
      await shop.apply(reversal(shop, paid.ledgerId));
      await assertReversed(shop.shopId, paid.ledgerId);
      await shop.apply(reversal(shop, copyId));
      await assertReversed(shop.shopId, paid.ledgerId, copyId);
      assert.deepEqual(await money(mine), DUE);
    });

    test("an event that already reversed one of the postings is a replay, not a question", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const paid = await shop.pay(mine, 250);
      const event = reversal(shop, paid.paymentId);
      const first = await shop.apply(event);
      await asHistorical(event, first.serverId);
      await postAgain(shop.shopId, mine, paid.ledgerId);
      await lostReceipt(shop, event);
      const replayed = await shop.apply(event);
      assert.equal(replayed.result.idempotentReplay, true);
      assert.deepEqual(ids(replayed), ids(first));
      await assertReversed(shop.shopId, paid.ledgerId);
    });
  });

  // SQLite has one writer, so two open transactions cannot be made to overlap.
  describe("at the same moment, on PostgreSQL", { skip: isSqliteTestDatabaseUrl(TEST_DATABASE_URL) && "needs PostgreSQL: SQLite runs one writer at a time" }, () => {
    /** Holds the purchase's row: every change to its money has to write there. */
    const race = (purchase, changes, whileHeld) => raceBehind(
      (tx) => tx.$queryRaw`SELECT "id" FROM "PurchaseHistory" WHERE "id" = ${purchase.id} FOR UPDATE`, changes, whileHeld);

    /**
     * Takes `lock` on a third connection and starts the changes one at a time, each only
     * once PostgreSQL itself reports the one before it waiting. Each has then read the
     * books as they were, and the first in line writes first. `whileHeld` runs when all
     * of them are waiting.
     */
    async function raceBehind(lock, changes, whileHeld) {
      const gate = new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
      let release;
      const released = new Promise((resolve) => { release = resolve; });
      const waiting = () => db.$queryRaw`SELECT pid, query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      try {
        let held;
        const isHeld = new Promise((resolve) => { held = resolve; });
        const holding = gate.$transaction(async (tx) => {
          await lock(tx);
          held();
          await released;
        }, { timeout: 30_000 });
        await Promise.race([isHeld, holding]);

        const racing = [];
        let blocked = [];
        for (const change of changes) {
          racing.push(change());
          const deadline = Date.now() + 4_000;
          while (blocked.length < racing.length && Date.now() < deadline) blocked = await waiting();
        }
        await whileHeld?.();
        release();
        await holding;
        const results = await Promise.all(racing);
        assert.equal(new Set(blocked.map((row) => row.pid)).size, changes.length, "each change waited on a connection of its own");
        for (const row of blocked) assert.match(row.query, /UPDATE|INSERT/);
        return results.map(([result]) => result);
      } finally {
        release();
        await gate.$disconnect();
      }
    }

    test("two events reversing one payment: the first reverses it, the second is refused", async () => {
      const shop = await counter();
      const mine = await shop.buy({ paid: 300 });
      const paid = await shop.pay(mine, 250);
      const results = await race(mine, [
        () => shop.push(reversal(shop, paid.paymentId)),
        () => shop.push(reversal(shop, paid.ledgerId)),
      ]);
      await assertReversed(shop.shopId, paid.ledgerId);
      assert.equal(results[0].status, "synced", JSON.stringify(results));
      assert.deepEqual(refusal(results[1]), refused("PAYMENT_ALREADY_REVERSED"));
      assert.deepEqual(await money(mine), { bill: 1000, paid: 300, due: 700, status: "partial" });
    });

    test("one event twice, the second while the first is still being saved: told to wait, then given the same reversal", async () => {
      const shop = await counter();
      const mine = await shop.buy({ paid: 300 });
      const paid = await shop.pay(mine, 250);
      const event = reversal(shop, paid.paymentId);
      let early;
      const [first] = await race(mine, [() => shop.push(event)], async () => { [early] = await shop.push(event); });
      assert.deepEqual(refusal(early), { status: "failed", code: "SYNC_EVENT_IN_PROGRESS", retryable: true });
      const [later] = await shop.push(event);
      assert.deepEqual([first.status, later.status], ["synced", "duplicate"]);
      assert.deepEqual(ids(later), ids(first));
      await assertReversed(shop.shopId, paid.ledgerId);
      assert.deepEqual(await money(mine), { bill: 1000, paid: 300, due: 700, status: "partial" });
    });

    test("one event twice, both being saved: the second ends the event with the one reversal, the first is told to wait or given the same", async () => {
      const shop = await counter();
      const mine = await shop.buy({ paid: 300 });
      const paid = await shop.pay(mine, 250);
      const event = reversal(shop, paid.paymentId);
      const [first, second] = await race(mine, [
        () => shop.push(event),
        // The server lets an event be picked up again once its first attempt is two minutes old.
        async () => { await lostReceipt(shop, event); return shop.push(event); },
      ]);
      assert.deepEqual([second.status, second.result.idempotentReplay], ["synced", true], JSON.stringify(second));
      // The event is the second attempt's by now, so the first, which did the work, cannot end it.
      // Its answer depends on whether the second has ended it yet. Nothing puts those two in order.
      if (first.status === "duplicate") {
        assert.equal(first.code, "ALREADY_SYNCED");
        assert.deepEqual(ids(first), ids(second));
      } else {
        assert.deepEqual(refusal(first), { status: "failed", code: "SYNC_EVENT_IN_PROGRESS", retryable: true }, JSON.stringify(first));
      }
      const [again] = await shop.push(event);
      assert.deepEqual([again.status, again.code], ["duplicate", "ALREADY_SYNCED"], JSON.stringify(again));
      assert.deepEqual(ids(again), ids(second));
      assert.deepEqual((await rowsOf(shop.shopId, REVERSAL)).map((row) => row.id), [second.result.reversalLedgerEntryId]);
      await assertReversed(shop.shopId, paid.ledgerId);
      assert.deepEqual(await money(mine), { bill: 1000, paid: 300, due: 700, status: "partial" });
      const record = await db.offlineSyncEvent.findUniqueOrThrow({ where: { shopId_eventId: { shopId: shop.shopId, eventId: event.eventId } } });
      assert.equal(record.status, "synced");
    });

    // Every change here writes the purchase first, so they meet there. This is the case
    // where they do not: the ledger's own unique key is all that is left.
    for (const [name, sameEvent] of [["another event", false], ["this event", true]]) {
      test(`the payment's reversal lands from elsewhere, by ${name}, just before this one is written`, async () => {
        const shop = await counter();
        const mine = await shop.buy({ paid: 300 });
        const paid = await shop.pay(mine, 250);
        const event = reversal(shop, paid.paymentId);
        const original = await db.financialLedger.findUniqueOrThrow({ where: { id: paid.ledgerId } });
        let elsewhere;
        const [result] = await raceBehind(
          async (tx) => { elsewhere = await tx.financialLedger.create({ data: {
            shopId: shop.shopId, purchaseBillId: mine.id, sourceType: REVERSAL, sourceId: original.id, entryType: PAYMENT, direction: "credit",
            amountPaise: -original.amountPaise, paymentMode: original.paymentMode, businessDate: new Date(),
            idempotencyKey: `supplier-payment-reversal-of:${original.id}`,
            evidenceJson: JSON.stringify({ offlineSyncEventId: sameEvent ? event.eventId : "another-event" }),
          } }); },
          [() => shop.push(event)],
        );
        if (sameEvent) {
          assert.deepEqual([result.status, result.result.idempotentReplay, result.serverId], ["synced", true, elsewhere.id], JSON.stringify(result));
        } else {
          assert.deepEqual(refusal(result), refused("PAYMENT_ALREADY_REVERSED"));
        }
        assert.deepEqual((await rowsOf(shop.shopId, REVERSAL)).map((row) => row.id), [elsewhere.id]);
        assert.deepEqual(await money(mine), { bill: 1000, paid: 550, due: 450, status: "partial" }, "this one took nothing back");
      });
    }

    test("two different payments on one purchase are both taken back", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const [one, two] = [await shop.pay(mine, 250), await shop.pay(mine, 100)];
      const results = await race(mine, [
        () => shop.push(reversal(shop, one.paymentId)),
        () => shop.push(reversal(shop, two.paymentId)),
      ]);
      assert.deepEqual(results.map((row) => row.status), ["synced", "synced"], JSON.stringify(results));
      assert.deepEqual(await money(mine), DUE);
      await assertReversed(shop.shopId, one.ledgerId, two.ledgerId);
    });

    test("payments on two purchases of one shop are both taken back", async () => {
      const shop = await counter();
      const [one, two] = [await shop.buy(), await shop.buy()];
      const paid = [await shop.pay(one, 250), await shop.pay(two, 100)];
      // Different purchases share no row, so these two meet at the shop's posting lock.
      const results = await raceBehind(
        (tx) => tx.$executeRaw`UPDATE "Shop" SET "updatedAt" = "updatedAt" WHERE "id" = ${shop.shopId}`,
        paid.map(({ paymentId }) => () => shop.push(reversal(shop, paymentId))),
      );
      assert.deepEqual(results.map((row) => row.status), ["synced", "synced"], JSON.stringify(results));
      assert.deepEqual([await money(one), await money(two)], [DUE, DUE]);
      await assertReversed(shop.shopId, ...paid.map((row) => row.ledgerId));
    });

    for (const [name, order] of [["a new payment, then a reversal", ["pay", "reverse"]], ["a reversal, then a new payment", ["reverse", "pay"]]]) {
      test(`${name}: both count`, async () => {
        const shop = await counter();
        const mine = await shop.buy({ paid: 300 });
        const paid = await shop.pay(mine, 250);
        const change = { pay: () => shop.push(payment(mine, 100)), reverse: () => shop.push(reversal(shop, paid.paymentId)) };
        const results = await race(mine, order.map((step) => change[step]));
        assert.deepEqual(results.map((row) => row.status), ["synced", "synced"], JSON.stringify(results));
        assert.deepEqual(await money(mine), { bill: 1000, paid: 400, due: 600, status: "partial" });
        assert.equal((await rowsOf(shop.shopId, PAYMENT)).length, 2);
        await assertReversed(shop.shopId, paid.ledgerId);
      });
    }

    test("an edit, then a reversal: the reversal lands on the corrected bill", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const paid = await shop.pay(mine, 250);
      const results = await race(mine, [
        () => shop.push(edit(shop, mine, 250, 1200)),
        () => shop.push(reversal(shop, paid.paymentId)),
      ]);
      assert.deepEqual(results.map((row) => row.status), ["synced", "synced"], JSON.stringify(results));
      assert.deepEqual(await money(mine), { bill: 1200, paid: 0, due: 1200, status: "due" });
      await assertReversed(shop.shopId, paid.ledgerId);
    });

    test("a reversal, then an edit: the reversal stands and the edit goes to review", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const paid = await shop.pay(mine, 250);
      const [reversed, edited] = await race(mine, [
        () => shop.push(reversal(shop, paid.paymentId)),
        () => shop.push(edit(shop, mine, 250, 1200)),
      ]);
      assert.equal(reversed.status, "synced", JSON.stringify(reversed));
      assert.deepEqual(refusal(edited), refused("PURCHASE_BILL_CHANGED"));
      assert.deepEqual(await money(mine), DUE);
      await assertReversed(shop.shopId, paid.ledgerId);
    });

    for (const [name, order] of [["a delete, then a reversal", ["remove", "reverse"]], ["a reversal, then a delete", ["reverse", "remove"]]]) {
      test(`${name}: the purchase is deleted and the payment is taken back once`, async () => {
        const shop = await counter();
        const mine = await shop.buy();
        const paid = await shop.pay(mine, 250);
        const change = { remove: () => shop.push(remove(shop, mine)), reverse: () => shop.push(reversal(shop, paid.paymentId)) };
        const results = await race(mine, order.map((step) => change[step]));
        assert.deepEqual(results.map((row) => row.status), ["synced", "synced"], JSON.stringify(results));
        assert.deepEqual(await money(mine), DELETED);
        await assertReversed(shop.shopId, paid.ledgerId);
      });
    }
  });
}
