import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase } from "./setup.js";
import { createProduct, createStaff, createTenant, unique } from "./factories.js";

// A synced supplier payment reduces the one purchase it was made for. A shop can
// hold several purchases alike in every visible detail, so a payment whose
// purchase the server cannot name waits or goes to a person. It is never matched
// by product, supplier, invoice, amount or date.
//
// The payload shapes below were captured by running the till's own purchase,
// payment and push code against this server on 25 December 2026.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("supplier payment target tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { pushOfflineActions } = await import("../../src/modules/sync/sync.service.js");
  const { resolveOperationalLocation } = await import("../../src/modules/stores/location-context.service.js");
  const purchaseOrders = await import("../../src/modules/purchase-orders/purchaseOrders.service.js");
  const db = ctx.db;

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));

  /** Every purchase in these tests looks like this one. */
  const ALIKE = { supplierName: "Acme Traders", invoiceNumber: "INV-1", billAmount: 1000 };
  const localMovement = () => `stock_purchase_${unique("local")}`;

  async function counter() {
    const tenant = await createTenant(db);
    const shopId = tenant.shop.id;
    const product = await createProduct(db, shopId);
    const location = await resolveOperationalLocation(shopId);
    const user = { userId: tenant.owner.id, role: "owner", shopId, deviceId: "till-1" };
    const pushAs = (actor) => async (...events) => (await pushOfflineActions(shopId, events, actor)).results;
    const shop = { shopId, product, location, user, ownerPin: tenant.ownerPin, pushAs, push: pushAs(user) };
    /** Syncs one purchase and returns its server ids with the till's own id for it. */
    shop.buy = async (movementId = localMovement(), overrides = {}) => {
      const [result] = await shop.push(purchaseEvent(shop, movementId, overrides));
      assert.equal(result.status, "synced", JSON.stringify(result));
      return { id: result.purchaseHistoryId, stockId: result.stockLedgerId, localId: movementId };
    };
    return shop;
  }

  function envelope(type, entityType, entityId, payload) {
    const eventId = unique("event");
    return { eventId, clientEventId: eventId, type, operation_type: type, entity_type: entityType, entity_id: entityId, payload };
  }

  function purchaseEvent({ product }, movementId, overrides = {}) {
    return envelope("STOCK_PURCHASE", "inventory_movement", movementId, {
      movementId, clientMovementId: movementId, idempotencyKey: `stock-purchase:${product.id}:${movementId}`,
      productId: product.id, quantity: 2, enteredUnit: "piece", ...ALIKE,
      purchasePaymentStatus: "due", purchasePaidAmount: 0, purchaseDueAmount: 1000, ...overrides,
    });
  }

  /** What `recordPurchasePaymentLocal` queues and `buildBackendSyncOperation` sends, around the given ids. */
  function payment({ product }, ids, { amount = 250, displayId, ...overrides } = {}) {
    const paymentId = `supplier_payment_${unique("local")}`;
    const references = typeof ids === "function" ? ids(paymentId) : ids;
    return envelope("RECORD_SUPPLIER_PAYMENT", "payment", paymentId, {
      ...references, ...ALIKE, paymentId, amount, mode: "upi", reference: "UTR-1001", paidAt: new Date().toISOString(),
      purchasePaidAmount: amount, purchaseDueAmount: 1000 - amount, purchasePaymentStatus: "partial", supplierId: "",
      match: {
        source: references.purchaseHistoryId ? "purchase_bill" : "inventory_movement",
        displayId: displayId ?? references.purchaseHistoryId ?? references.stockLedgerId ?? references.localMovementId,
        productId: product.id, supplierId: "", ...ALIKE, purchasePaidAmount: 0, purchaseDueAmount: 1000, date: new Date().toISOString(),
      },
      ...overrides,
    });
  }

  // The till knows the purchase only as a stock movement: bought on this device
  // and not pulled back yet, or any purchase at all on a cashier's device, which
  // is never sent purchase rows. The normalizer then fills the empty local
  // purchase fields with the payment's own id.
  const movementOnly = (ids) => (paymentId) => ({ localPurchaseHistoryId: paymentId, localPurchaseBillId: paymentId, ...ids });
  const purchaseRow = (id) => ({ purchaseHistoryId: id, purchaseBillId: id, localPurchaseHistoryId: id, localPurchaseBillId: id });
  const again = (event) => ({ ...event, eventId: `${event.eventId}-again`, clientEventId: `${event.eventId}-again` });

  /** Paid so far on each purchase, and how many payments the ledger holds. */
  async function books(shopId, ...purchases) {
    const rows = await db.purchaseHistory.findMany({ where: { shopId } });
    const paid = purchases.map(({ id }) => rows.find((row) => row.id === id).purchasePaidAmount);
    for (const row of rows) assert.equal(row.purchasePaidAmount + row.purchaseDueAmount, 1000, "paid and due still add up to the bill");
    assert.equal(rows.reduce((sum, row) => sum + row.purchasePaidAmount, 0), paid.reduce((sum, value) => sum + value, 0), "no purchase outside the list moved");
    return { paid, payments: await db.financialLedger.count({ where: { shopId, sourceType: "supplier_payment" } }) };
  }

  function assertWaiting(result, code) {
    assert.deepEqual({ status: result.status, code: result.code, retryable: result.result?.retryable }, { status: "failed", code, retryable: true }, JSON.stringify(result));
  }

  async function assertInReview(shopId, event, result, code, message) {
    assert.deepEqual({ status: result.status, code: result.code, retryable: result.result?.retryable }, { status: "conflict", code, retryable: false }, JSON.stringify(result));
    assert.match(result.error, message);
    const review = await db.syncConflict.findFirstOrThrow({ where: { shopId, sourceEventId: event.eventId } });
    assert.equal(review.status, "open", "the payment is waiting for a person");
    return JSON.parse(review.serverSnapshotJson);
  }

  describe("a purchase that has not synced yet", () => {
    test("the payment waits beside an identical purchase, then posts once to its own", async () => {
      const shop = await counter();
      const other = await shop.buy();
      const mine = localMovement();
      const paid = payment(shop, movementOnly({ localMovementId: mine }));

      assertWaiting((await shop.push(paid))[0], "SYNC_DEPENDENCY_PENDING");
      assertWaiting((await shop.push(paid))[0], "SYNC_DEPENDENCY_PENDING");
      assert.deepEqual(await books(shop.shopId, other), { paid: [0], payments: 0 });
      assert.equal(await db.syncConflict.count({ where: { shopId: shop.shopId } }), 0, "waiting is not a conflict");

      const bought = await shop.buy(mine);
      const [posted] = await shop.push(paid);
      assert.equal(posted.status, "synced", JSON.stringify(posted));
      assert.equal(posted.purchaseHistoryId, bought.id);
      const [sameEvent, newEvent] = await shop.push(paid, again(paid));
      assert.equal(sameEvent.status, "duplicate");
      assert.equal(newEvent.result.idempotentReplay, true);
      assert.deepEqual(await books(shop.shopId, other, bought), { paid: [0, 250], payments: 1 });
    });

    test("a payment as large as another purchase's bill does not find it by amount", async () => {
      const shop = await counter();
      const other = await shop.buy();
      const { match, productId, supplierName, invoiceNumber, billAmount, ...bare } = payment(shop, { purchaseHistoryId: "local_purchase_1" }, { amount: 1000 }).payload;
      const [result] = await shop.push(envelope("RECORD_SUPPLIER_PAYMENT", "payment", bare.paymentId, bare));
      assertWaiting(result, "SYNC_DEPENDENCY_PENDING");
      assert.deepEqual(await books(shop.shopId, other), { paid: [0], payments: 0 });
    });

    test("one known id beside one that has not synced still waits", async () => {
      const shop = await counter();
      const other = await shop.buy();
      const [result] = await shop.push(payment(shop, { ...purchaseRow(other.id), localMovementId: localMovement() }));
      assertWaiting(result, "SYNC_DEPENDENCY_PENDING");
      assert.deepEqual(await books(shop.shopId, other), { paid: [0], payments: 0 });
    });

    test("purchase and payment in one push, in either order", async () => {
      const shop = await counter();
      const mine = localMovement();
      const buy = purchaseEvent(shop, mine);
      const paid = payment(shop, movementOnly({ localMovementId: mine }));
      const [early] = await shop.push(paid, buy);
      assertWaiting(early, "SYNC_DEPENDENCY_PENDING");
      const [, posted] = await shop.push(buy, paid);
      assert.equal(posted.status, "synced", JSON.stringify(posted));
      const { sourceId } = await db.stockLedger.findFirstOrThrow({ where: { shopId: shop.shopId, clientMovementId: mine } });
      assert.equal(posted.purchaseHistoryId, sourceId);
      assert.deepEqual(await books(shop.shopId, { id: sourceId }), { paid: [250], payments: 1 });
    });
  });

  describe("every shape the till sends reaches the purchase it names", () => {
    const shapes = {
      "purchase and movement both pulled": (mine) => ({ ...purchaseRow(mine.id), stockLedgerId: mine.stockId, inventoryMovementId: mine.stockId, localMovementId: mine.stockId }),
      "purchase row alone": (mine) => purchaseRow(mine.id),
      "movement only, by the till's own id": (mine) => movementOnly({ localMovementId: mine.localId }),
      "movement only, by its server id": (mine) => movementOnly({ stockLedgerId: mine.stockId, inventoryMovementId: mine.stockId, localMovementId: mine.stockId }),
      // The reply to a single STOCK_PURCHASE names the product as its server id, so
      // the till rewrites its own movement id to the product's.
      "movement only, with the product's id in the local movement field": (mine, { product }) =>
        movementOnly({ stockLedgerId: mine.stockId, inventoryMovementId: mine.stockId, localMovementId: product.id }),
      // An edit made while only the movement was known files the purchase under it.
      "edited purchase, whose id sits in the movement fields": (mine) => ({ ...purchaseRow(mine.id), stockLedgerId: mine.id, inventoryMovementId: mine.id, localMovementId: mine.stockId }),
      "edited purchase, whose local id is the movement's": (mine) => ({ ...purchaseRow(mine.id), localPurchaseHistoryId: mine.stockId, localPurchaseBillId: mine.stockId }),
    };
    for (const [name, build] of Object.entries(shapes)) {
      test(name, async () => {
        const shop = await counter();
        const mine = await shop.buy();
        const twin = await shop.buy();
        const paid = payment(shop, build(mine, shop));

        const [posted] = await shop.push(paid);
        assert.equal(posted.status, "synced", JSON.stringify(posted));
        assert.equal(posted.purchaseHistoryId, mine.id);
        const [redelivered] = await shop.push(again(paid));
        assert.equal(redelivered.result.idempotentReplay, true, "the redelivery names the same purchase");
        assert.deepEqual(await books(shop.shopId, mine, twin), { paid: [250, 0], payments: 1 });
      });
    }

    test("a purchase row the till filed under an earlier payment's id", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const twin = await shop.buy();
      const first = payment(shop, movementOnly({ localMovementId: mine.localId }));
      const second = payment(shop, { ...purchaseRow(mine.id), localPurchaseHistoryId: first.entity_id, localPurchaseBillId: first.entity_id }, { amount: 100 });
      const results = await shop.push(first, second);
      assert.deepEqual(results.map((row) => row.status), ["synced", "synced"], JSON.stringify(results));
      assert.deepEqual(await books(shop.shopId, mine, twin), { paid: [350, 0], payments: 2 });
    });

    test("a purchase order line known only by its movement, beside another line of the same receipt", async () => {
      const shop = await counter();
      const other = await createProduct(db, shop.shopId);
      const order = await purchaseOrders.createPurchaseOrder(shop.shopId, {
        supplierName: ALIKE.supplierName, items: [shop.product, other].map(({ id }) => ({ productId: id, orderedBaseQty: 2, expectedRate: 500 })),
      }, shop.user);
      await purchaseOrders.sendPurchaseOrder(shop.shopId, order.id, shop.user);
      const items = await db.purchaseOrderItem.findMany({ where: { purchaseOrderId: order.id } });
      await purchaseOrders.receivePurchaseOrder(shop.shopId, order.id, {
        paidAmount: 0, supplierInvoiceNumber: ALIKE.invoiceNumber, items: items.map((item) => ({ purchaseOrderItemId: item.id, quantityBaseQty: 2, actualRate: 500 })),
      }, shop.user);
      const lines = await db.purchaseReceiptItem.findMany({ where: { receipt: { shopId: shop.shopId } } });

      for (const { stockLedgerId } of lines) {
        const [posted] = await shop.push(payment(shop, movementOnly({ stockLedgerId, inventoryMovementId: stockLedgerId, localMovementId: stockLedgerId })));
        assert.equal(posted.status, "synced", JSON.stringify(posted));
        assert.equal(posted.purchaseHistoryId, lines.find((line) => line.stockLedgerId === stockLedgerId).purchaseHistoryId);
      }
      assert.deepEqual(await books(shop.shopId, ...lines.map((line) => ({ id: line.purchaseHistoryId }))), { paid: [250, 250], payments: 2 });
    });

    test("the movement's own link outranks an id mapping an edit guessed", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const twin = await shop.buy();
      await db.syncIdMapping.create({ data: { shopId: shop.shopId, entityType: "purchase_history", localId: mine.localId, serverId: twin.id } });
      const [posted] = await shop.push(payment(shop, movementOnly({ localMovementId: mine.localId })));
      assert.equal(posted.status, "synced", JSON.stringify(posted));
      assert.deepEqual(await books(shop.shopId, mine, twin), { paid: [250, 0], payments: 1 });
    });
  });

  describe("references a person has to sort out", () => {
    const NOT_FOUND = ["SUPPLIER_PAYMENT_PURCHASE_NOT_FOUND", /does not have/];
    const UNCLEAR = ["SUPPLIER_PAYMENT_PURCHASE_UNCLEAR", /which purchase/];
    const cases = {
      "an id the server does not have": [NOT_FOUND, () => purchaseRow("cmissing0000000000000000")],
      "an id the server does not have, beside a good one": [NOT_FOUND, (mine) => ({ ...purchaseRow(mine.id), stockLedgerId: "cmissing0000000000000000" })],
      "a mapping to a purchase that is gone": [NOT_FOUND, async (_mine, _twin, { shopId }) => {
        await db.syncIdMapping.create({ data: { shopId, entityType: "purchase_history", localId: "local_purchase_gone", serverId: "cmissing0000000000000000" } });
        return { localPurchaseHistoryId: "local_purchase_gone" };
      }],
      "another shop's purchase": [NOT_FOUND, async () => purchaseRow((await (await counter()).buy()).id)],
      "another shop's stock movement": [NOT_FOUND, async () => movementOnly({ stockLedgerId: (await (await counter()).buy()).stockId })],
      "one purchase's row with another's movement": [UNCLEAR, (mine, twin) => ({ ...purchaseRow(mine.id), stockLedgerId: twin.stockId })],
      // Two identical offline purchases show as one row. The till sends the first
      // it finds and, in `match`, the row that was actually opened.
      "one purchase's movement, opened from another's row": [UNCLEAR, (mine) => movementOnly({ localMovementId: mine.localId }), (_mine, twin) => ({ displayId: twin.localId })],
      "no reference at all, only a description": [UNCLEAR, () => ({}), () => ({ displayId: "" })],
      "only the payment's and the product's own ids": [UNCLEAR, (_mine, _twin, { product }) => movementOnly({ localMovementId: product.id })],
      "a movement that records no purchase": [UNCLEAR, async (mine, _twin, { product }) => {
        // How purchases were linked before the movement carried its purchase's id.
        await db.stockLedger.update({ where: { id: mine.stockId }, data: { sourceId: product.id } });
        return movementOnly({ stockLedgerId: mine.stockId, localMovementId: mine.stockId });
      }],
    };
    for (const [name, [[code, message], build, options = () => ({})]] of Object.entries(cases)) {
      test(name, async () => {
        const shop = await counter();
        const mine = await shop.buy();
        const twin = await shop.buy();
        const event = payment(shop, await build(mine, twin, shop), options(mine, twin));
        const snapshot = await assertInReview(shop.shopId, event, (await shop.push(event))[0], code, message);
        assert.equal(snapshot.paymentId, event.payload.paymentId);
        assert.deepEqual(await books(shop.shopId, mine, twin), { paid: [0, 0], payments: 0 });
      });
    }

    test("an old movement with no recorded purchase does not block a payment that names one", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const twin = await shop.buy();
      await db.stockLedger.update({ where: { id: mine.stockId }, data: { sourceType: null, sourceId: null } });
      const [posted] = await shop.push(payment(shop, { ...purchaseRow(mine.id), stockLedgerId: mine.stockId }));
      assert.equal(posted.status, "synced", JSON.stringify(posted));
      assert.deepEqual(await books(shop.shopId, mine, twin), { paid: [250, 0], payments: 1 });
    });
  });

  // A real query failure, not a stub: each table the lookup reads is put out of reach.
  for (const table of ["SyncIdMapping", "StockLedger", "PurchaseHistory"]) {
    test(`a database error reading ${table} changes nothing and is retried`, async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const twin = await shop.buy();
      const paid = payment(shop, movementOnly({ localMovementId: mine.localId }));
      let failed;
      await db.$executeRawUnsafe(`ALTER TABLE "${table}" RENAME TO "${table}Away"`);
      try {
        [failed] = await shop.push(paid);
      } finally {
        await db.$executeRawUnsafe(`ALTER TABLE "${table}Away" RENAME TO "${table}"`);
      }
      assertWaiting(failed, "SERVER_ERROR");
      assert.deepEqual(await books(shop.shopId, mine, twin), { paid: [0, 0], payments: 0 });

      const [retried] = await shop.push(paid);
      assert.equal(retried.status, "synced", JSON.stringify(retried));
      assert.deepEqual(await books(shop.shopId, mine, twin), { paid: [250, 0], payments: 1 });
    });
  }

  test("the same local id in two shops is two purchases", async () => {
    const [one, two] = [await counter(), await counter()];
    const shared = localMovement();
    const theirs = await two.buy(shared);

    const paidInOne = payment(one, movementOnly({ localMovementId: shared }));
    assertWaiting((await one.push(paidInOne))[0], "SYNC_DEPENDENCY_PENDING");
    assert.equal((await two.push(payment(two, movementOnly({ localMovementId: shared }))))[0].status, "synced");
    assert.deepEqual(await books(two.shopId, theirs), { paid: [250], payments: 1 });

    const ours = await one.buy(shared);
    assert.equal((await one.push(paidInOne))[0].status, "synced");
    assert.deepEqual(await books(one.shopId, ours), { paid: [250], payments: 1 });
    assert.deepEqual(await books(two.shopId, theirs), { paid: [250], payments: 1 });
  });

  test("staff may only pay for purchases at a location they are assigned to buy for", async () => {
    const shop = await counter();
    const branch = await db.storeLocation.create({ data: { shopId: shop.shopId, code: "BRANCH", name: "Branch" } });
    const main = await shop.buy();
    const away = await shop.buy(localMovement(), { locationId: branch.id });
    const { staff } = await createStaff(db, shop.shopId);
    await db.userLocationAccess.create({ data: { shopId: shop.shopId, userId: staff.id, locationId: shop.location.id, canPurchase: true } });
    const push = shop.pushAs({ userId: staff.id, role: "staff", shopId: shop.shopId, deviceId: "till-2" });

    const byMovement = ({ stockId }) => movementOnly({ stockLedgerId: stockId, inventoryMovementId: stockId, localMovementId: stockId });
    const [refused] = await push(payment(shop, byMovement(away)));
    assert.deepEqual([refused.status, refused.code, refused.result.retryable], ["failed", "PERMISSION_DENIED", false]);
    assert.deepEqual(await books(shop.shopId, main, away), { paid: [0, 0], payments: 0 });
    const [allowed] = await push(payment(shop, byMovement(main)));
    assert.equal(allowed.status, "synced", JSON.stringify(allowed));
    assert.deepEqual(await books(shop.shopId, main, away), { paid: [250, 0], payments: 1 });
  });
}
