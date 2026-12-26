import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { createProduct, createTenant, unique } from "./factories.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// A synced purchase edit cannot erase or invent supplier money. The till sends the
// whole bill with every edit, as its own screen showed it, so an edit made before
// another counter's payment used to write the old paid and due back over it, and an
// edit that left the money out was saved as ₹0.
//
// The payload shapes and the order they arrive in were captured by running the
// till's own purchase, payment, edit and push code on 26 December 2026.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("purchase edit money tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { PrismaClient } = await import("../../src/db.js");
  const { pushOfflineActions } = await import("../../src/modules/sync/sync.service.js");
  const { resolveOperationalLocation } = await import("../../src/modules/stores/location-context.service.js");
  const purchaseOrders = await import("../../src/modules/purchase-orders/purchaseOrders.service.js");
  const { getPaymentSummary } = await import("../../src/modules/reports/reports.service.js");
  const db = ctx.db;

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));

  const DUE = { bill: 1000, paid: 0, due: 1000, status: "due" };
  const PAID_250 = { bill: 1000, paid: 250, due: 750, status: "partial" };
  const localId = (prefix) => `${prefix}_${unique("local")}`;
  const statusOf = (bill, paid) => (bill - paid <= 0 ? "paid" : paid > 0 ? "partial" : "due");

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
    /** Syncs one ₹1000 purchase of two pieces, with `paid` handed over while buying. */
    shop.buy = async (paid = 0) => {
      const movementId = localId("stock_purchase");
      const result = await shop.apply(envelope("STOCK_PURCHASE", "inventory_movement", movementId, purchaseLine(shop, movementId, { paid })));
      return { id: result.purchaseHistoryId, stockId: result.stockLedgerId };
    };
    return shop;
  }

  const purchaseLine = ({ product }, movementId, { bill = 1000, paid = 0 } = {}) => ({
    movementId, clientMovementId: movementId, idempotencyKey: `stock-purchase:${product.id}:${movementId}`,
    productId: product.id, quantity: 2, enteredUnit: "piece", supplierName: "Acme Traders", invoiceNumber: "INV-1", billAmount: bill,
    purchasePaymentStatus: statusOf(bill, paid), purchasePaidAmount: paid, purchaseDueAmount: bill - paid, ...(paid > 0 ? { purchasePaymentMode: "cash" } : {}),
  });
  const pulled = ({ id, stockId }) => ({ purchaseHistoryId: id, purchaseBillId: id, localPurchaseHistoryId: id, localPurchaseBillId: id, stockLedgerId: stockId, inventoryMovementId: stockId, localMovementId: stockId });
  const unsynced = (id) => ({ localPurchaseHistoryId: id, localPurchaseBillId: id, localMovementId: id });

  /** What `updatePurchaseLocal` queues: the whole bill as the owner left it, and in `match` the money the screen showed before. */
  function edit(shop, ids, seen, changes = {}, extra = {}) {
    const { bill, paid, invoiceNumber = "INV-1", supplierName = "Acme Traders", ...rest } = { bill: seen.bill, paid: seen.paid, ...changes };
    return envelope("UPDATE_PURCHASE_BILL", "purchase_history", ids.purchaseHistoryId ?? ids.localPurchaseHistoryId, {
      ...ids, supplierName, invoiceNumber, billAmount: bill, purchasePaidAmount: paid, purchaseDueAmount: bill - paid,
      purchasePaymentStatus: statusOf(bill, paid), purchasePaymentMode: paid > 0 ? "cash" : null, ownerPin: shop.ownerPin, reason: "Owner-approved purchase edit",
      match: {
        source: ids.purchaseHistoryId ? "purchase_bill" : "inventory_movement", displayId: ids.purchaseHistoryId ?? ids.localPurchaseHistoryId, productId: shop.product.id,
        supplierId: "", supplierName: "Acme Traders", invoiceNumber: "INV-1", billAmount: seen.bill, purchasePaidAmount: seen.paid, purchaseDueAmount: seen.due, date: "2026-12-25T10:00:00.000Z",
      },
      ...rest, ...extra,
    }, shop.ownerPin);
  }
  /** An edit that carries only what is given: no money unless named, and no `match`. */
  const bareEdit = (shop, mine, fields) => envelope("UPDATE_PURCHASE_BILL", "purchase_history", mine.id, { purchaseHistoryId: mine.id, ownerPin: shop.ownerPin, ...fields }, shop.ownerPin);
  const remove = (shop, mine) => envelope("DELETE_PURCHASE_BILL", "purchase_history", mine.id, { purchaseHistoryId: mine.id, ownerPin: shop.ownerPin, reason: "Entered twice" }, shop.ownerPin);
  function payment(ids, amount, paymentId = localId("supplier_payment")) {
    return envelope("RECORD_SUPPLIER_PAYMENT", "payment", paymentId, { ...ids, paymentId, amount, mode: "upi", reference: null, paidAt: "2026-12-25T10:30:00.000Z" });
  }
  const reversal = (shop, event) => envelope("REVERSE_SUPPLIER_PAYMENT", "payment", event.payload.paymentId, { paymentId: event.payload.paymentId, reason: "Wrong supplier", ownerPin: shop.ownerPin }, shop.ownerPin);
  const again = (event) => ({ ...event, eventId: `${event.eventId}-again`, clientEventId: `${event.eventId}-again` });

  /** The purchase's money, once its rupees, its paise and its stock movement's copy all agree. */
  async function money({ id, stockId }) {
    const purchase = await db.purchaseHistory.findUniqueOrThrow({ where: { id } });
    const movement = await db.stockLedger.findUniqueOrThrow({ where: { id: stockId } });
    const views = [[purchase, "billAmount"], [movement, "purchaseBillAmount"]].map(([row, bill]) => {
      for (const field of [bill, "purchasePaidAmount", "purchaseDueAmount"]) assert.equal(row[`${field}Paise`], BigInt(Math.round(row[field] * 100)), `${field} and its paise agree`);
      return { bill: row[bill], paid: row.purchasePaidAmount, due: row.purchaseDueAmount, status: row.purchasePaymentStatus };
    });
    assert.deepEqual(views[1], views[0], "the stock movement repeats the purchase's money");
    if (views[0].status !== "deleted") assert.equal(views[0].paid + views[0].due, views[0].bill, "paid and due add up to the bill");
    return views[0];
  }

  /** Everything a purchase edit could touch. */
  async function books(shopId) {
    const where = { shopId };
    const orderBy = { id: "asc" };
    return {
      purchases: await db.purchaseHistory.findMany({ where, orderBy }),
      movements: await db.stockLedger.findMany({ where, orderBy }),
      products: await db.product.findMany({ where, orderBy }),
      locationStock: await db.locationStock.findMany({ where, orderBy }),
      ledger: await db.financialLedger.findMany({ where, orderBy }),
      audits: await db.auditLog.count({ where: { shopId, action: { in: ["PURCHASE_BILL_UPDATED", "PURCHASE_BILL_DELETED", "SUPPLIER_PAYMENT_RECORDED", "SUPPLIER_PAYMENT_REVERSED"] } } }),
    };
  }

  /**
   * The edit changed nothing and waits for a person, in words that reach them:
   * installed tills replace a message that mentions a purchase or a payment, or runs
   * past 160 characters, with "needs one more retry", which is not true of these.
   */
  async function assertRefused(shop, event, code, ...says) {
    const before = await books(shop.shopId);
    const [result] = await shop.push(event);
    assert.deepEqual({ status: result.status, code: result.code, retryable: result.result?.retryable }, { status: "conflict", code, retryable: false }, JSON.stringify(result));
    for (const words of says) assert.match(result.error, words);
    assert.doesNotMatch(result.error, /purchase|payment|udhar|ledger/i);
    assert.ok(result.error.length <= 160, `${result.error.length} characters: ${result.error}`);
    assert.deepEqual(await books(shop.shopId), before, "nothing moved");
    const review = await db.syncConflict.findFirstOrThrow({ where: { shopId: shop.shopId, sourceEventId: event.eventId } });
    assert.equal(review.status, "open", "the edit is waiting for a person");
    return JSON.parse(review.serverSnapshotJson);
  }

  describe("an edit that leaves money out", () => {
    const starts = {
      "nothing paid": async (shop) => ({ mine: await shop.buy(), before: DUE }),
      "₹250 paid later": async (shop) => {
        const mine = await shop.buy();
        await shop.apply(payment(pulled(mine), 250));
        return { mine, before: PAID_250 };
      },
      "₹300 paid while buying": async (shop) => ({ mine: await shop.buy(300), before: { bill: 1000, paid: 300, due: 700, status: "partial" } }),
      "all of it paid while buying": async (shop) => ({ mine: await shop.buy(1000), before: { bill: 1000, paid: 1000, due: 0, status: "paid" } }),
    };
    for (const [name, start] of Object.entries(starts)) {
      for (const [shape, fields] of Object.entries({
        "leaves it all out": {},
        // `normalisePurchaseMoneyFields` on every installed till fills these in when there is no bill amount.
        "passed through the till, which filled in zeros": { purchasePaidAmount: 0, purchaseDueAmount: 0, purchasePaymentStatus: "due" },
      })) {
        test(`${shape}, with ${name}: only the invoice number changes`, async () => {
          const shop = await counter();
          const { mine, before } = await start(shop);
          await shop.apply(bareEdit(shop, mine, { invoiceNumber: "INV-2", ...fields }));
          assert.deepEqual(await money(mine), before);
          assert.equal((await db.purchaseHistory.findUniqueOrThrow({ where: { id: mine.id } })).invoiceNumber, "INV-2");
        });
      }
    }

    test("only a new bill amount keeps what was paid", async () => {
      const shop = await counter();
      const mine = await shop.buy(300);
      await shop.apply(bareEdit(shop, mine, { billAmount: 1200 }));
      assert.deepEqual(await money(mine), { bill: 1200, paid: 300, due: 900, status: "partial" });
    });

    test("only a new paid amount keeps the bill", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      await shop.apply(bareEdit(shop, mine, { purchasePaidAmount: 400 }));
      assert.deepEqual(await money(mine), { bill: 1000, paid: 400, due: 600, status: "partial" });
    });

    test("a due amount that does not fit the money it left out goes to review", async () => {
      const shop = await counter();
      const mine = await shop.buy(300);
      await assertRefused(shop, bareEdit(shop, mine, { purchaseDueAmount: 1000 }), "PURCHASE_BILL_INCOMPLETE", /do not add up/);
      await assertRefused(shop, bareEdit(shop, mine, { billAmount: 1200, purchaseDueAmount: 1200 }), "PURCHASE_BILL_INCOMPLETE", /do not add up/);
    });

    test("a bill amount below what was paid goes to review", async () => {
      const shop = await counter();
      const mine = await shop.buy(300);
      await assertRefused(shop, bareEdit(shop, mine, { billAmount: 200 }), "PURCHASE_BILL_INCOMPLETE", /do not add up/);
    });

    test("a deleted purchase stays deleted", async () => {
      const shop = await counter();
      const mine = await shop.buy(300);
      await shop.apply(remove(shop, mine));
      await shop.apply(bareEdit(shop, mine, { invoiceNumber: "INV-2" }));
      assert.deepEqual(await money(mine), { bill: 0, paid: 0, due: 0, status: "deleted" });
    });
  });

  describe("an edit made from an out-of-date screen", () => {
    test("cannot bring ₹1000 due back over ₹750, and says what the bill is now", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      await shop.apply(payment(pulled(mine), 250));
      const snapshot = await assertRefused(shop, edit(shop, pulled(mine), DUE, { invoiceNumber: "INV-2" }), "PURCHASE_BILL_CHANGED", /₹1,000/, /₹250 paid/, /₹750 due/, /counter/);
      assert.deepEqual([snapshot.billAmount, snapshot.purchasePaidAmount, snapshot.purchaseDueAmount], [1000, 250, 750], "the review shows the figures side by side");
      assert.deepEqual([snapshot.purchaseHistoryIds, snapshot.stockLedgerIds], [[mine.id], [mine.stockId]]);
      assert.deepEqual(await money(mine), PAID_250);

      await shop.apply(edit(shop, pulled(mine), PAID_250, { invoiceNumber: "INV-2" }));
      assert.deepEqual(await money(mine), PAID_250, "the same correction from the new figures is saved");
      assert.equal((await db.purchaseHistory.findUniqueOrThrow({ where: { id: mine.id } })).invoiceNumber, "INV-2");
    });

    const stale = {
      "another counter paid, and this one changes the amount": [DUE, { bill: 1200 }, (shop, mine) => shop.apply(payment(pulled(mine), 250))],
      "another counter paid, and this one changes what was paid": [DUE, { paid: 250 }, (shop, mine) => shop.apply(payment(pulled(mine), 400))],
      "another counter paid, and this one changes the quantity": [DUE, { quantity: 5, enteredUnit: "piece" }, (shop, mine) => shop.apply(payment(pulled(mine), 250))],
      "another counter paid the whole bill": [DUE, { invoiceNumber: "INV-2" }, (shop, mine) => shop.apply(payment(pulled(mine), 1000))],
      "another counter corrected the amount": [DUE, { invoiceNumber: "INV-2" }, (shop, mine) => shop.apply(edit(shop, pulled(mine), DUE, { bill: 1500 }))],
      "another counter raised what was paid": [DUE, { invoiceNumber: "INV-2" }, (shop, mine) => shop.apply(edit(shop, pulled(mine), DUE, { paid: 600 }))],
    };
    for (const [name, [seen, changes, meanwhile]] of Object.entries(stale)) {
      test(name, async () => {
        const shop = await counter();
        const mine = await shop.buy();
        await meanwhile(shop, mine);
        await assertRefused(shop, edit(shop, pulled(mine), seen, changes), "PURCHASE_BILL_CHANGED", /counter/);
        await money(mine);
      });
    }

    test("another counter reversed the payment this one still shows", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const paid = payment(pulled(mine), 250);
      await shop.apply(paid);
      await shop.apply(reversal(shop, paid));
      await assertRefused(shop, edit(shop, pulled(mine), PAID_250, { invoiceNumber: "INV-2" }), "PURCHASE_BILL_CHANGED", /₹0 paid/, /₹1,000 due/);
      assert.deepEqual(await money(mine), DUE);
    });

    test("another counter lowered what was paid while buying", async () => {
      const shop = await counter();
      const mine = await shop.buy(300);
      const seen = await money(mine);
      await shop.apply(edit(shop, pulled(mine), seen, { paid: 100 }));
      await assertRefused(shop, edit(shop, pulled(mine), seen, { invoiceNumber: "INV-2" }), "PURCHASE_BILL_CHANGED", /₹100 paid/);
      assert.deepEqual(await money(mine), { bill: 1000, paid: 100, due: 900, status: "partial" });
    });

    test("another counter deleted the purchase", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      await shop.apply(remove(shop, mine));
      await assertRefused(shop, edit(shop, pulled(mine), DUE, { bill: 1200 }), "PURCHASE_BILL_CHANGED", /deleted/);
      await assertRefused(shop, bareEdit(shop, mine, { billAmount: 1200, purchasePaidAmount: 0 }), "PURCHASE_BILL_CHANGED", /deleted/);
      assert.equal((await money(mine)).status, "deleted");
    });

    test("an edit that does not say what it saw cannot change paid over a recorded payment", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      await shop.apply(payment(pulled(mine), 250));
      await assertRefused(shop, bareEdit(shop, mine, { billAmount: 1000, purchasePaidAmount: 0, purchaseDueAmount: 1000 }), "PURCHASE_BILL_CHANGED", /₹250 paid/);
      await shop.apply(bareEdit(shop, mine, { billAmount: 1200, purchasePaidAmount: 250, purchaseDueAmount: 950 }));
      assert.deepEqual(await money(mine), { bill: 1200, paid: 250, due: 950, status: "partial" });
    });
  });

  describe("the owner's own correction", () => {
    const corrections = {
      "of the amount": [0, { bill: 1500 }, { bill: 1500, paid: 0, due: 1500, status: "due" }],
      "of the amount, in paise": [0, { bill: 1000.55 }, { bill: 1000.55, paid: 0, due: 1000.55, status: "due" }],
      "of the invoice number": [0, { invoiceNumber: "INV-2" }, DUE],
      "of the supplier": [0, { supplierName: "Balaji Traders" }, DUE],
      "of what was paid, with nothing recorded": [0, { paid: 400 }, { bill: 1000, paid: 400, due: 600, status: "partial" }],
      "to fully paid": [0, { paid: 1000 }, { bill: 1000, paid: 1000, due: 0, status: "paid" }],
      "of the paid amount entered while buying, down": [300, { paid: 200 }, { bill: 1000, paid: 200, due: 800, status: "partial" }],
      "of the paid amount entered while buying, to nothing": [300, { paid: 0 }, DUE],
      "of the amount, on a purchase partly paid while buying": [300, { bill: 1500 }, { bill: 1500, paid: 300, due: 1200, status: "partial" }],
      "of the invoice number, on a purchase partly paid while buying": [300, { invoiceNumber: "INV-2" }, { bill: 1000, paid: 300, due: 700, status: "partial" }],
    };
    for (const [name, [paid, changes, expected]] of Object.entries(corrections)) {
      test(name, async () => {
        const shop = await counter();
        const mine = await shop.buy(paid);
        const event = edit(shop, pulled(mine), await money(mine), changes);
        await shop.apply(event);
        assert.deepEqual(await money(mine), expected);
        const row = await db.purchaseHistory.findUniqueOrThrow({ where: { id: mine.id } });
        assert.deepEqual([row.invoiceNumber, row.supplierName], [changes.invoiceNumber ?? "INV-1", changes.supplierName ?? "Acme Traders"]);

        const settled = await books(shop.shopId);
        const [same, fresh] = await shop.push(event, again(event));
        assert.deepEqual([same.status, fresh.status, fresh.result.idempotentReplay], ["duplicate", "synced", true]);
        assert.deepEqual(await books(shop.shopId), settled, "sending it again changes nothing");
      });
    }

    test("the money paid while buying and the money paid later are both kept, and only the first can be corrected", async () => {
      const shop = await counter();
      const mine = await shop.buy(300);
      await shop.apply(payment(pulled(mine), 250));
      const seen = { bill: 1000, paid: 550, due: 450, status: "partial" };
      assert.deepEqual(await money(mine), seen);
      await shop.apply(edit(shop, pulled(mine), seen, { bill: 1200 }));
      assert.deepEqual(await money(mine), { bill: 1200, paid: 550, due: 650, status: "partial" });

      const now = await money(mine);
      await assertRefused(shop, edit(shop, pulled(mine), now, { paid: 200 }), "PURCHASE_PAID_BELOW_PAYMENTS", /₹250/, /[Rr]everse/);
      await assertRefused(shop, edit(shop, pulled(mine), now, { bill: 240, paid: 240 }), "PURCHASE_PAID_BELOW_PAYMENTS", /₹250/);
      await shop.apply(edit(shop, pulled(mine), now, { paid: 250 }));
      assert.deepEqual(await money(mine), { bill: 1200, paid: 250, due: 950, status: "partial" });
    });

    test("after a payment is reversed, paid can be corrected down to nothing", async () => {
      const shop = await counter();
      const mine = await shop.buy(300);
      const paid = payment(pulled(mine), 250);
      await shop.apply(paid);
      await shop.apply(reversal(shop, paid));
      await shop.apply(edit(shop, pulled(mine), await money(mine), { paid: 0 }));
      assert.deepEqual(await money(mine), DUE);
    });

    test("a due date the edit does not mention is kept while money is due", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const purchaseDueDate = new Date("2027-01-15T00:00:00.000Z");
      await db.purchaseHistory.update({ where: { id: mine.id }, data: { purchaseDueDate } });
      await shop.apply(edit(shop, pulled(mine), DUE, { bill: 1200 }));
      assert.deepEqual((await db.purchaseHistory.findUniqueOrThrow({ where: { id: mine.id } })).purchaseDueDate, purchaseDueDate);
      await shop.apply(edit(shop, pulled(mine), await money(mine), { paid: 1200 }));
      assert.equal((await db.purchaseHistory.findUniqueOrThrow({ where: { id: mine.id } })).purchaseDueDate, null);
    });
  });

  describe("bought, paid ₹100 and edited with no connection", () => {
    /** Sends events the way the till does: again, unchanged, for as long as the server says to wait. */
    async function deliver(shop, ...pushes) {
      const results = new Map();
      for (const events of pushes) {
        let waiting = events;
        for (let attempt = 0; waiting.length > 0 && attempt < 4; attempt += 1) {
          for (const result of await shop.push(...waiting)) results.set(result.eventId, result);
          waiting = waiting.filter((event) => results.get(event.eventId).result?.retryable);
        }
      }
      return (event) => results.get(event.eventId);
    }

    const SEEN = { bill: 1000, paid: 100, due: 900, status: "partial" };
    for (const kind of ["two products on one bill", "one product"]) {
      for (const [what, changes, expected] of [
        ["the invoice number", { invoiceNumber: "INV-2" }, SEEN],
        ["the amount", { bill: 1200 }, { bill: 1200, paid: 100, due: 1100, status: "partial" }],
        ["what was paid", { paid: 150 }, { bill: 1000, paid: 150, due: 850, status: "partial" }],
      ]) {
        const orders = {
          // The order the till sends for a bill of two products.
          "the edit first": (bought, paid, edited) => [[bought, edited, paid]],
          "the payment first": (bought, paid, edited) => [[bought, paid, edited]],
          // Correcting paid needs the payment it was made after, so on its own it is refused.
          ...(changes.paid ? {} : { "the edit in an earlier request": (bought, paid, edited) => [[bought, edited], [paid]] }),
        };
        for (const [order, pushes] of Object.entries(orders)) {
          test(`${kind}, editing ${what}, ${order}`, async () => {
            const shop = await counter();
            const movementId = localId("stock_purchase");
            const line = purchaseLine(shop, movementId);
            const bought = kind === "one product"
              ? envelope("STOCK_PURCHASE", "inventory_movement", movementId, line)
              : envelope("STOCK_PURCHASE_BATCH", "inventory_movement", localId("batch"), { batchId: localId("batch"), lines: [line, purchaseLine(shop, localId("stock_purchase"), { bill: 600 })] });
            const edited = edit(shop, unsynced(movementId), SEEN, changes);
            // The payment waits until the till has the movement's server id, so it names that.
            const paid = payment(unsynced(movementId), 100);
            const pushedPayment = async () => {
              const movement = await db.stockLedger.findFirstOrThrow({ where: { shopId: shop.shopId, clientMovementId: movementId } });
              return { ...paid, payload: { ...paid.payload, ...unsynced(movement.id) } };
            };
            const result = await deliver(shop, ...pushes(bought, paid, edited));
            if (result(paid)?.status !== "synced") await shop.apply(await pushedPayment());
            if (result(edited).result?.retryable) await shop.apply(edited);
            else assert.equal(result(edited).status, "synced", JSON.stringify(result(edited)));

            const movement = await db.stockLedger.findFirstOrThrow({ where: { shopId: shop.shopId, clientMovementId: movementId } });
            const mine = { id: movement.sourceId, stockId: movement.id };
            assert.deepEqual(await money(mine), expected);
            assert.equal((await db.purchaseHistory.findUniqueOrThrow({ where: { id: mine.id } })).invoiceNumber, changes.invoiceNumber ?? "INV-1");
            assert.equal(await db.financialLedger.count({ where: { shopId: shop.shopId, sourceType: "supplier_payment" } }), 1);
            assert.equal(await db.syncConflict.count({ where: { shopId: shop.shopId } }), 0, "nothing is left for a person");
          });
        }
      }
    }

    test("correcting paid after a payment the server never receives goes to review, not into the books", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      await assertRefused(shop, edit(shop, pulled(mine), SEEN, { paid: 150 }), "PURCHASE_BILL_CHANGED", /₹0 paid/);
      assert.deepEqual(await money(mine), DUE);
    });

    test("a second edit in the same queue is not mistaken for an old one", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const paid = payment(pulled(mine), 100);
      const first = edit(shop, pulled(mine), SEEN, { bill: 1200 });
      const second = edit(shop, pulled(mine), { bill: 1200, paid: 100, due: 1100 }, { bill: 1300 });
      const results = await shop.push(first, second, paid);
      assert.deepEqual(results.map((row) => row.status), ["synced", "synced", "synced"], JSON.stringify(results));
      assert.deepEqual(await money(mine), { bill: 1300, paid: 100, due: 1200, status: "partial" });
    });
  });

  describe("the stock movement's copy of the money", () => {
    test("follows a payment and its reversal", async () => {
      const shop = await counter();
      const mine = await shop.buy(300);
      const paid = payment(pulled(mine), 700);
      await shop.apply(paid);
      assert.deepEqual(await money(mine), { bill: 1000, paid: 1000, due: 0, status: "paid" });
      await shop.apply(reversal(shop, paid));
      assert.deepEqual(await money(mine), { bill: 1000, paid: 300, due: 700, status: "partial" });
      const second = payment(pulled(mine), 100);
      await shop.apply(second);
      assert.deepEqual(await money(mine), { bill: 1000, paid: 400, due: 600, status: "partial" });
    });

    test("follows a payment on one line of a purchase order, and only that line's", async () => {
      const shop = await counter();
      const other = await createProduct(db, shop.shopId, { stockBaseQty: 0 });
      const order = await purchaseOrders.createPurchaseOrder(shop.shopId, { supplierName: "Acme Traders", items: [shop.product, other].map(({ id }) => ({ productId: id, orderedBaseQty: 2, expectedRate: 500 })) }, shop.user);
      await purchaseOrders.sendPurchaseOrder(shop.shopId, order.id, shop.user);
      const items = await db.purchaseOrderItem.findMany({ where: { purchaseOrderId: order.id } });
      await purchaseOrders.receivePurchaseOrder(shop.shopId, order.id, { paidAmount: 0, supplierInvoiceNumber: "INV-1", items: items.map((item) => ({ purchaseOrderItemId: item.id, quantityBaseQty: 2, actualRate: 500 })) }, shop.user);
      const [one, two] = (await db.purchaseReceiptItem.findMany({ where: { receipt: { shopId: shop.shopId } } })).map((line) => ({ id: line.purchaseHistoryId, stockId: line.stockLedgerId }));
      await shop.apply(payment(pulled(one), 250));
      assert.deepEqual([await money(one), await money(two)], [PAID_250, DUE]);
    });

    test("is brought back in line by an edit that leaves the money alone", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      await shop.apply(payment(pulled(mine), 250));
      // How every payment before this release left the movement.
      await db.stockLedger.update({ where: { id: mine.stockId }, data: { purchasePaidAmount: 0, purchaseDueAmount: 1000, purchasePaidAmountPaise: 0n, purchaseDueAmountPaise: 100000n, purchasePaymentStatus: "due" } });
      await shop.apply(edit(shop, pulled(mine), PAID_250, { invoiceNumber: "INV-2" }));
      assert.deepEqual(await money(mine), PAID_250);
    });

    test("does not make a purchase sent again look like a different one", async () => {
      const shop = await counter();
      const movementId = localId("stock_purchase");
      const bought = envelope("STOCK_PURCHASE", "inventory_movement", movementId, purchaseLine(shop, movementId, { paid: 300 }));
      const { purchaseHistoryId: id, stockLedgerId: stockId } = await shop.apply(bought);
      await shop.apply(payment(pulled({ id, stockId }), 250));
      const settled = await books(shop.shopId);
      const { result } = await shop.apply(again(bought));
      assert.equal(result.idempotentReplay, true);
      assert.deepEqual(await books(shop.shopId), settled);

      const [other] = await shop.push({ ...again(again(bought)), payload: purchaseLine(shop, movementId, { paid: 400 }) });
      assert.deepEqual([other.status, other.code], ["conflict", "IDEMPOTENCY_KEY_REUSED"], JSON.stringify(other));
    });

    test("does not turn a later UPI payment into cash paid on the day of buying", async () => {
      const shop = await counter();
      const mine = await shop.buy(300);
      await shop.apply(payment(pulled(mine), 250));
      const { purchaseCashPaid, purchaseUpiPaid, purchaseDue } = await getPaymentSummary(shop.shopId, {});
      assert.deepEqual({ purchaseCashPaid, purchaseUpiPaid, purchaseDue }, { purchaseCashPaid: 300, purchaseUpiPaid: 0, purchaseDue: 450 });
    });

    for (const [name, spoil] of Object.entries({
      "holds no link to its purchase": (mine) => db.stockLedger.update({ where: { id: mine.stockId }, data: { sourceId: null } }),
      "is of another product": async (mine, { shopId }) => db.stockLedger.update({ where: { id: mine.stockId }, data: { productId: (await createProduct(db, shopId)).id } }),
    })) {
      test(`is left alone when it ${name}, and the payment still counts`, async () => {
        const shop = await counter();
        const mine = await shop.buy();
        await spoil(mine, shop);
        const movement = await db.stockLedger.findUniqueOrThrow({ where: { id: mine.stockId } });
        const paid = payment({ purchaseHistoryId: mine.id }, 250);
        await shop.apply(paid);
        const row = () => db.purchaseHistory.findUniqueOrThrow({ where: { id: mine.id } });
        assert.deepEqual([(await row()).purchasePaidAmount, (await row()).purchaseDueAmount], [250, 750]);
        await shop.apply(reversal(shop, paid));
        assert.deepEqual([(await row()).purchasePaidAmount, (await row()).purchaseDueAmount], [0, 1000]);
        assert.deepEqual(await db.stockLedger.findUniqueOrThrow({ where: { id: mine.stockId } }), movement);
      });
    }
  });

  describe("one edit delivered twice", () => {
    /** The server saved the edit and stopped before marking its event done, so the till sends it again. */
    const lostReceipt = (shop, event) => db.offlineSyncEvent.update({ where: { shopId_eventId: { shopId: shop.shopId, eventId: event.eventId } }, data: { status: "failed", resultJson: null } });

    for (const [name, meanwhile] of Object.entries({
      "nothing happened between": async () => {},
      "a payment came between": (shop, mine) => shop.apply(payment(pulled(mine), 250)),
      "another edit came between": async (shop, mine) => shop.apply(edit(shop, pulled(mine), await money(mine), { bill: 1300, quantity: 9, enteredUnit: "piece" })),
    })) {
      test(`changes nothing the second time, when ${name}`, async () => {
        const shop = await counter();
        const mine = await shop.buy();
        const event = edit(shop, pulled(mine), DUE, { bill: 1200, quantity: 5, enteredUnit: "piece" });
        await shop.apply(event);
        await meanwhile(shop, mine);
        const settled = await books(shop.shopId);

        await lostReceipt(shop, event);
        const [redelivered] = await shop.push(event);
        assert.deepEqual([redelivered.status, redelivered.result.idempotentReplay], ["synced", true], JSON.stringify(redelivered));
        assert.equal((await shop.push(event))[0].status, "duplicate");
        assert.deepEqual(await books(shop.shopId), settled);
      });
    }

    test("a refused edit stays refused", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      await shop.apply(payment(pulled(mine), 250));
      const event = edit(shop, pulled(mine), DUE, { bill: 1200 });
      await assertRefused(shop, event, "PURCHASE_BILL_CHANGED");
      await assertRefused(shop, event, "PURCHASE_BILL_CHANGED");
      assert.equal(await db.syncConflict.count({ where: { shopId: shop.shopId } }), 1);
    });
  });

  // SQLite has one writer, so two open transactions cannot be made to overlap.
  describe("two changes to one purchase at the same moment, on PostgreSQL", { skip: isSqliteTestDatabaseUrl(TEST_DATABASE_URL) && "needs PostgreSQL" }, () => {
    /**
     * Holds the purchase's row on a third connection and starts the changes one at a
     * time, each only once PostgreSQL itself reports the one before it waiting. Both
     * have then read the purchase as it was, and the first in line writes first.
     */
    async function race(purchase, ...changes) {
      const gate = new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
      let release;
      const released = new Promise((resolve) => { release = resolve; });
      const waiting = () => db.$queryRaw`SELECT pid, query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      try {
        let held;
        const isHeld = new Promise((resolve) => { held = resolve; });
        const holding = gate.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "PurchaseHistory" WHERE "id" = ${purchase.id} FOR UPDATE`;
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
        release();
        await holding;
        const results = await Promise.all(racing);
        assert.equal(new Set(blocked.map((row) => row.pid)).size, changes.length, "each change waited on a connection of its own");
        for (const row of blocked) assert.match(row.query, /UPDATE/);
        return results.map(([result]) => result);
      } finally {
        release();
        await gate.$disconnect();
      }
    }

    for (const [name, one, two, expected] of [
      ["two corrections of the amount", { bill: 1200 }, { bill: 1500 }, { bill: 1200, paid: 0, due: 1200, status: "due" }],
      ["two corrections of what was paid", { paid: 400 }, { paid: 600 }, { bill: 1000, paid: 400, due: 600, status: "partial" }],
    ]) {
      test(`${name}: the first is saved, the second goes to review`, async () => {
        const shop = await counter();
        const mine = await shop.buy();
        const [first, second] = await race(mine,
          () => shop.push(edit(shop, pulled(mine), DUE, one)),
          () => shop.push(edit(shop, pulled(mine), DUE, two)));
        assert.deepEqual([first.status, second.status, second.code], ["synced", "conflict", "PURCHASE_BILL_CHANGED"], JSON.stringify([first, second]));
        assert.deepEqual(await money(mine), expected);
        assert.equal(await db.auditLog.count({ where: { shopId: shop.shopId, action: "PURCHASE_BILL_UPDATED" } }), 1);
      });
    }

    test("two corrections of the quantity: stock moves once", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const results = await race(mine,
        () => shop.push(edit(shop, pulled(mine), DUE, { bill: 1200, quantity: 5, enteredUnit: "piece" })),
        () => shop.push(edit(shop, pulled(mine), DUE, { bill: 1500, quantity: 7, enteredUnit: "piece" })));
      assert.deepEqual(results.map((row) => [row.status, row.code]), [["synced", undefined], ["conflict", "PURCHASE_BILL_CHANGED"]], JSON.stringify(results));
      assert.deepEqual(await money(mine), { bill: 1200, paid: 0, due: 1200, status: "due" });
      assert.equal((await db.product.findUniqueOrThrow({ where: { id: shop.product.id } })).stockBaseQty, 5);
    });

    test("a payment, then an edit: the payment stands and the edit goes to review", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const [paid, edited] = await race(mine,
        () => shop.push(payment(pulled(mine), 250)),
        () => shop.push(edit(shop, pulled(mine), DUE, { bill: 1200 })));
      assert.deepEqual([paid.status, edited.status, edited.code], ["synced", "conflict", "PURCHASE_BILL_CHANGED"], JSON.stringify([paid, edited]));
      assert.deepEqual(await money(mine), PAID_250);
    });

    test("an edit, then a payment: the payment lands on the corrected bill", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const [edited, paid] = await race(mine,
        () => shop.push(edit(shop, pulled(mine), DUE, { bill: 1200 })),
        () => shop.push(payment(pulled(mine), 250)));
      assert.deepEqual([edited.status, paid.status], ["synced", "synced"], JSON.stringify([edited, paid]));
      assert.deepEqual(await money(mine), { bill: 1200, paid: 250, due: 950, status: "partial" });
    });
  });
}
