import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase } from "./setup.js";
import { createProduct, createTenant, unique } from "./factories.js";

// A synced purchase edit or delete changes the one purchase it names and that
// purchase's own stock movement. A shop can hold several purchases alike in every
// visible detail, so neither row is ever matched by product, supplier, invoice,
// amount or date.
//
// The payload shapes below were captured by running the till's own purchase, edit,
// delete, payment, push and pull code against this server on 25 December 2026.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("purchase edit target tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { pushOfflineActions } = await import("../../src/modules/sync/sync.service.js");
  const { resolveOperationalLocation } = await import("../../src/modules/stores/location-context.service.js");
  const purchaseOrders = await import("../../src/modules/purchase-orders/purchaseOrders.service.js");
  const db = ctx.db;

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));

  /** Every purchase in these tests looks like this one: two pieces for 1000, all of it due. */
  const ALIKE = { supplierName: "Acme Traders", invoiceNumber: "INV-1", billAmount: 1000 };
  const localMovement = () => `stock_purchase_${unique("local")}`;

  async function counter() {
    const tenant = await createTenant(db);
    const shopId = tenant.shop.id;
    const product = await createProduct(db, shopId, { stockBaseQty: 0 });
    const main = await resolveOperationalLocation(shopId);
    const branch = await db.storeLocation.create({ data: { shopId, code: "BRANCH", name: "Branch" } });
    const user = { userId: tenant.owner.id, role: "owner", shopId, deviceId: "till-1" };
    const shop = { shopId, product, main, branch, user, ownerPin: tenant.ownerPin };
    shop.push = async (...events) => (await pushOfflineActions(shopId, events, user)).results;
    /** Syncs one purchase and returns its server ids with the till's own id for it. */
    shop.buy = async (movementId = localMovement(), overrides = {}) => {
      const [result] = await shop.push(purchaseEvent(shop, movementId, overrides));
      assert.equal(result.status, "synced", JSON.stringify(result));
      return { id: result.purchaseHistoryId, stockId: result.stockLedgerId, localId: movementId };
    };
    return shop;
  }

  function envelope(type, entityType, entityId, payload, ownerPin) {
    const eventId = unique("event");
    return { eventId, clientEventId: eventId, type, operation_type: type, entity_type: entityType, entity_id: entityId, ...(ownerPin ? { ownerPin } : {}), payload };
  }

  const purchaseLine = ({ product }, movementId, overrides = {}) => ({
    movementId, clientMovementId: movementId, idempotencyKey: `stock-purchase:${product.id}:${movementId}`,
    productId: product.id, quantity: 2, enteredUnit: "piece", ...ALIKE,
    purchasePaymentStatus: "due", purchasePaidAmount: 0, purchaseDueAmount: 1000, ...overrides,
  });
  const purchaseEvent = (shop, movementId, overrides) => envelope("STOCK_PURCHASE", "inventory_movement", movementId, purchaseLine(shop, movementId, overrides));

  /** What `updatePurchaseLocal` and `deletePurchaseLocal` queue and `buildBackendSyncOperation` sends, around the given ids. */
  function change(type, { product, ownerPin }, ids, overrides = {}) {
    const displayId = ids.displayId ?? ids.purchaseHistoryId ?? ids.localPurchaseHistoryId ?? ids.stockLedgerId ?? ids.localMovementId;
    const { displayId: _displayId, ...references } = ids;
    return envelope(type, "purchase_history", displayId, {
      ...references, ...ALIKE, ownerPin, reason: "Owner-approved purchase correction",
      purchasePaidAmount: 0, purchaseDueAmount: 1000, purchasePaymentStatus: "due", purchasePaymentMode: null,
      match: {
        source: references.purchaseHistoryId ? "purchase_bill" : "inventory_movement", displayId,
        productId: product.id, supplierId: "", ...ALIKE, purchasePaidAmount: 0, purchaseDueAmount: 1000, date: new Date().toISOString(),
      },
      ...overrides,
    }, ownerPin);
  }
  /** Corrects the bill to 1500 and the quantity to five pieces. */
  const edit = (shop, ids, overrides = {}) => change("UPDATE_PURCHASE_BILL", shop, ids, { billAmount: 1500, purchaseDueAmount: 1500, quantity: 5, enteredUnit: "piece", ...overrides });
  const remove = (shop, ids, overrides = {}) => change("DELETE_PURCHASE_BILL", shop, ids, overrides);
  const actions = { edit, delete: remove };
  /** The same change, from a screen that already shows these figures. */
  const seeing = (event, figures) => ({ ...event, payload: { ...event.payload, match: { ...event.payload.match, ...figures } } });

  const purchaseRow = (id) => ({ purchaseHistoryId: id, purchaseBillId: id, localPurchaseHistoryId: id, localPurchaseBillId: id });
  // The till knows the purchase only as a stock movement, and the normalizer fills
  // the empty local purchase fields with the id of the row that was opened.
  const movementRow = (id) => ({ localPurchaseHistoryId: id, localPurchaseBillId: id, localMovementId: id });
  const again = (event) => ({ ...event, eventId: `${event.eventId}-again`, clientEventId: `${event.eventId}-again` });

  /** Everything a purchase edit can touch, by row id. */
  async function books(shopId) {
    const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));
    return {
      purchases: byId(await db.purchaseHistory.findMany({ where: { shopId } })),
      movements: byId(await db.stockLedger.findMany({ where: { shopId } })),
      products: byId(await db.product.findMany({ where: { shopId } })),
      locationStock: byId(await db.locationStock.findMany({ where: { shopId } })),
      mappings: byId(await db.syncIdMapping.findMany({ where: { shopId } })),
      audits: await db.auditLog.count({ where: { shopId, action: { in: ["PURCHASE_BILL_UPDATED", "PURCHASE_BILL_DELETED"] } } }),
    };
  }
  const branchStock = async ({ branch }, productId) => (await db.locationStock.findFirst({ where: { locationId: branch.id, productId, sellingUnitId: null } }))?.stockBaseQty ?? 0;
  const totalStock = async (productId) => (await db.product.findUniqueOrThrow({ where: { id: productId } })).stockBaseQty;

  /** Only `mine` moved, and it moved the way the action says. */
  async function assertOnlyChanged(action, before, shopId, mine) {
    const now = await books(shopId);
    const purchase = now.purchases[mine.id];
    const movement = now.movements[mine.stockId];
    const { purchasePaidAmount: paid } = before.purchases[mine.id];
    const [amount, due, status, quantity] = action === "edit" ? [1500, 1500 - paid, paid > 0 ? "partial" : "due", 5] : [0, 0, "deleted", 2];
    assert.deepEqual(
      [purchase.billAmount, purchase.purchaseDueAmount, purchase.purchasePaymentStatus, movement.purchaseBillAmount, movement.purchaseDueAmount, movement.purchasePaymentStatus, movement.changeBaseQty],
      [amount, due, status, amount, due, status, quantity],
    );
    for (const [table, id] of [["purchases", mine.id], ["movements", mine.stockId]]) {
      const { [id]: _mineBefore, ...othersBefore } = before[table];
      const { [id]: _mineNow, ...othersNow } = now[table];
      assert.deepEqual(othersNow, othersBefore, `no other row of ${table} moved`);
    }
  }

  function assertWaiting(result, code) {
    assert.deepEqual({ status: result.status, code: result.code, retryable: result.result?.retryable }, { status: "failed", code, retryable: true }, JSON.stringify(result));
  }

  async function assertInReview(shopId, event, result, code, message) {
    assert.deepEqual({ status: result.status, code: result.code, retryable: result.result?.retryable }, { status: "conflict", code, retryable: false }, JSON.stringify(result));
    assert.match(result.error, message);
    const review = await db.syncConflict.findFirstOrThrow({ where: { shopId, sourceEventId: event.eventId } });
    assert.equal(review.status, "open", "the change is waiting for a person");
  }

  /** Which of two purchases the database touched last, in both tables. */
  async function touchLast(...purchases) {
    for (const [index, { id, stockId }] of purchases.entries()) {
      const updatedAt = new Date(Date.now() + index * 60_000);
      await db.purchaseHistory.update({ where: { id }, data: { updatedAt } });
      await db.stockLedger.update({ where: { id: stockId }, data: { updatedAt } });
    }
  }

  const NOT_FOUND = ["PURCHASE_BILL_NOT_FOUND", /does not have/];
  const UNCLEAR = ["PURCHASE_BILL_UNCLEAR", /which purchase/];
  const NO_STOCK_LINK = ["PURCHASE_STOCK_LINK_UNCLEAR", /stock/];

  for (const [action, build] of Object.entries(actions)) {
    for (const newest of ["mine", "twin"]) {
      describe(`${action}, with two purchases alike and the ${newest === "mine" ? "named" : "other"} one touched last`, () => {
        async function twins() {
          const shop = await counter();
          const mine = await shop.buy(localMovement(), { locationId: shop.branch.id });
          const twin = await shop.buy();
          await touchLast(...(newest === "mine" ? [twin, mine] : [mine, twin]));
          return { shop, mine, twin };
        }

        test("the purchase's id alone changes it and its own movement, at its own location", async () => {
          const { shop, mine } = await twins();
          const before = await books(shop.shopId);
          const event = build(shop, purchaseRow(mine.id));
          const moved = action === "edit" ? 3 : 0;

          const [applied] = await shop.push(event);
          assert.equal(applied.status, "synced", JSON.stringify(applied));
          assert.deepEqual([applied.purchaseHistoryId, applied.stockLedgerId], [mine.id, mine.stockId]);
          await assertOnlyChanged(action, before, shop.shopId, mine);
          assert.deepEqual([await branchStock(shop, shop.product.id), await totalStock(shop.product.id)], [2 + moved, 4 + moved]);

          const settled = await books(shop.shopId);
          const [sameEvent, newEvent] = await shop.push(event, again(event));
          assert.equal(sameEvent.status, "duplicate");
          assert.equal(newEvent.result.idempotentReplay, true);
          const after = await books(shop.shopId);
          assert.deepEqual({ ...after, mappings: null }, { ...settled, mappings: null }, "sending it again changes nothing more");
          assert.equal(after.audits, 1);
        });

        test("the other purchase, at the main location, is found just as exactly", async () => {
          const { shop, twin } = await twins();
          const before = await books(shop.shopId);
          const [applied] = await shop.push(build(shop, purchaseRow(twin.id)));
          assert.deepEqual([applied.status, applied.stockLedgerId], ["synced", twin.stockId], JSON.stringify(applied));
          await assertOnlyChanged(action, before, shop.shopId, twin);
          assert.deepEqual([await branchStock(shop, shop.product.id), await totalStock(shop.product.id)], [2, action === "edit" ? 7 : 4]);
        });

        for (const [name, ids] of Object.entries({
          "one purchase's id with the other's movement": (mine, twin) => ({ ...purchaseRow(mine.id), stockLedgerId: twin.stockId, inventoryMovementId: twin.stockId, localMovementId: twin.stockId }),
          // Two alike purchases show as one row on the till. It pairs the first movement it finds with the row that was opened.
          "one movement, opened from the other's row": (mine, twin, { product }) => ({ ...movementRow(twin.stockId), stockLedgerId: mine.stockId, inventoryMovementId: mine.stockId, localMovementId: product.id }),
          "one purchase and its movement, opened from the other's row": (mine, twin) => ({ ...purchaseRow(mine.id), stockLedgerId: mine.stockId, displayId: twin.id }),
        })) {
          test(`${name} changes nothing and goes to review`, async () => {
            const { shop, mine, twin } = await twins();
            const before = await books(shop.shopId);
            const event = build(shop, ids(mine, twin, shop));
            await assertInReview(shop.shopId, event, (await shop.push(event))[0], ...UNCLEAR);
            assert.deepEqual(await books(shop.shopId), before);
          });
        }

        test("an unknown id never falls through to the newest row", async () => {
          const { shop } = await twins();
          const before = await books(shop.shopId);
          const event = build(shop, purchaseRow("cmissing0000000000000000"));
          await assertInReview(shop.shopId, event, (await shop.push(event))[0], ...NOT_FOUND);
          assert.deepEqual(await books(shop.shopId), before);
        });
      });
    }

    describe(`${action} of a purchase that has not synced yet`, () => {
      for (const kind of ["single purchase", "purchase batch"]) {
        test(`waits beside an identical one, then applies once (${kind})`, async () => {
          const shop = await counter();
          await shop.buy();
          const localId = localMovement();
          const event = build(shop, movementRow(localId));
          const before = await books(shop.shopId);

          assertWaiting((await shop.push(event))[0], "SYNC_DEPENDENCY_PENDING");
          assertWaiting((await shop.push(event))[0], "SYNC_DEPENDENCY_PENDING");
          assert.deepEqual(await books(shop.shopId), before);
          assert.equal(await db.syncConflict.count({ where: { shopId: shop.shopId } }), 0, "waiting is not a conflict");

          // The till has no reply to rewrite its own id with when both leave in one push.
          const bought = kind === "single purchase"
            ? purchaseEvent(shop, localId)
            : envelope("STOCK_PURCHASE_BATCH", "inventory_movement", unique("batch"), { batchId: unique("batch"), lines: [purchaseLine(shop, localId), purchaseLine(shop, localMovement())] });
          const [, applied] = await shop.push(bought, event);
          assert.equal(applied.status, "synced", JSON.stringify(applied));
          const movement = await db.stockLedger.findFirstOrThrow({ where: { shopId: shop.shopId, clientMovementId: localId } });
          assert.deepEqual([applied.purchaseHistoryId, applied.stockLedgerId], [movement.sourceId, movement.id]);

          const settled = await books(shop.shopId);
          const [sameEvent, newEvent] = await shop.push(event, again(event));
          assert.deepEqual([sameEvent.status, newEvent.result.idempotentReplay], ["duplicate", true]);
          const { purchases, movements, products, audits } = await books(shop.shopId);
          assert.deepEqual({ purchases, movements, products, audits }, { purchases: settled.purchases, movements: settled.movements, products: settled.products, audits: 1 });
          const changed = Object.values(purchases).filter((row) => row.billAmount !== 1000).map((row) => row.id);
          assert.deepEqual(changed, [movement.sourceId]);
          assert.equal(await totalStock(shop.product.id), (kind === "single purchase" ? 4 : 6) + (action === "edit" ? 3 : 0));
        });
      }

      test("still waits when it stands beside a purchase the server knows", async () => {
        const shop = await counter();
        const other = await shop.buy();
        const before = await books(shop.shopId);
        assertWaiting((await shop.push(build(shop, { ...purchaseRow(other.id), localMovementId: localMovement() })))[0], "SYNC_DEPENDENCY_PENDING");
        assert.deepEqual(await books(shop.shopId), before);
      });
    });

    describe(`every shape the till sends for a purchase ${action}`, () => {
      const shapes = {
        "pulled": (mine) => ({ ...purchaseRow(mine.id), stockLedgerId: mine.stockId, inventoryMovementId: mine.stockId, localMovementId: mine.stockId }),
        "bought offline, by the till's own id": (mine) => movementRow(mine.localId),
        "waited for its purchase, so the till's id became the server's": (mine) => movementRow(mine.stockId),
        "pushed in a batch and not pulled, or on a cashier's device": (mine) => ({ ...movementRow(mine.stockId), stockLedgerId: mine.stockId, inventoryMovementId: mine.stockId }),
        // The reply to a single STOCK_PURCHASE names the product as its server id, so
        // the till rewrites its own movement id to the product's.
        "pushed alone and not pulled, with the product's id as the movement": (mine, { product }) => ({ ...movementRow(mine.stockId), stockLedgerId: mine.stockId, inventoryMovementId: mine.stockId, localMovementId: product.id }),
        "after an edit or payment, when only the purchase is left": (mine) => purchaseRow(mine.id),
        "after an edit in a batch, with the purchase's id as the movement": (mine) => ({ ...purchaseRow(mine.id), stockLedgerId: mine.id, inventoryMovementId: mine.id, localMovementId: mine.stockId }),
      };
      for (const [name, ids] of Object.entries(shapes)) {
        test(name, async () => {
          const shop = await counter();
          const mine = await shop.buy();
          const twin = await shop.buy();
          await touchLast(mine, twin);
          const before = await books(shop.shopId);
          const [applied] = await shop.push(build(shop, ids(mine, shop)));
          assert.equal(applied.status, "synced", JSON.stringify(applied));
          assert.deepEqual([applied.purchaseHistoryId, applied.stockLedgerId], [mine.id, mine.stockId]);
          await assertOnlyChanged(action, before, shop.shopId, mine);
          assert.equal(await totalStock(shop.product.id), action === "edit" ? 7 : 4);
        });
      }

      test("a purchase filed under the payment made on it", async () => {
        const shop = await counter();
        const mine = await shop.buy();
        await shop.buy();
        const paymentId = `supplier_payment_${unique("local")}`;
        const [paid] = await shop.push(envelope("RECORD_SUPPLIER_PAYMENT", "payment", paymentId, { localPurchaseHistoryId: paymentId, stockLedgerId: mine.stockId, paymentId, amount: 250, mode: "upi" }));
        assert.equal(paid.status, "synced", JSON.stringify(paid));
        const before = await books(shop.shopId);
        const event = build(shop, { ...purchaseRow(mine.id), localPurchaseHistoryId: paymentId }, { purchasePaidAmount: 250 });
        const [applied] = await shop.push(seeing(event, { purchasePaidAmount: 250, purchaseDueAmount: 750 }));
        assert.deepEqual([applied.status, applied.stockLedgerId], ["synced", mine.stockId], JSON.stringify(applied));
        await assertOnlyChanged(action, before, shop.shopId, mine);
      });

      test("each line of one purchase-order receipt", async () => {
        const shop = await counter();
        const other = await createProduct(db, shop.shopId, { stockBaseQty: 0 });
        await shop.buy();
        const lines = await receiveOrder(shop, [shop.product, other]);
        for (const line of lines) {
          const mine = { id: line.purchaseHistoryId, stockId: line.stockLedgerId };
          for (const ids of [purchaseRow(mine.id), { ...movementRow(mine.stockId), stockLedgerId: mine.stockId }]) {
            const before = await books(shop.shopId);
            const [applied] = await shop.push(build(shop, ids));
            assert.deepEqual([applied.status, applied.purchaseHistoryId, applied.stockLedgerId], ["synced", mine.id, mine.stockId], JSON.stringify(applied));
            await assertOnlyChanged(action, before, shop.shopId, mine);
          }
        }
        const moved = action === "edit" ? 3 : 0;
        assert.deepEqual([await totalStock(shop.product.id), await totalStock(other.id)], [4 + moved, 2 + moved]);
      });
    });
  }

  async function receiveOrder(shop, products) {
    const order = await purchaseOrders.createPurchaseOrder(shop.shopId, {
      supplierName: ALIKE.supplierName, items: products.map(({ id }) => ({ productId: id, orderedBaseQty: 2, expectedRate: 500 })),
    }, shop.user);
    await purchaseOrders.sendPurchaseOrder(shop.shopId, order.id, shop.user);
    const items = await db.purchaseOrderItem.findMany({ where: { purchaseOrderId: order.id } });
    await purchaseOrders.receivePurchaseOrder(shop.shopId, order.id, {
      paidAmount: 0, supplierInvoiceNumber: ALIKE.invoiceNumber, items: items.map((item) => ({ purchaseOrderItemId: item.id, quantityBaseQty: 2, actualRate: 500 })),
    }, shop.user);
    return db.purchaseReceiptItem.findMany({ where: { receipt: { shopId: shop.shopId } } });
  }

  test("edits after an edit keep reaching the purchase's own stock", async () => {
    const shop = await counter();
    const mine = await shop.buy();
    await shop.buy();
    const first = edit(shop, { ...movementRow(mine.stockId), stockLedgerId: mine.stockId, localMovementId: shop.product.id });
    const second = seeing(edit(shop, purchaseRow(mine.id), { quantity: 7 }), { billAmount: 1500, purchaseDueAmount: 1500 });
    const third = remove(shop, purchaseRow(mine.id));
    for (const [event, quantity, stock] of [[first, 5, 7], [second, 7, 9], [third, 7, 9]]) {
      const [applied] = await shop.push(event);
      assert.deepEqual([applied.status, applied.stockLedgerId], ["synced", mine.stockId], JSON.stringify(applied));
      const movement = await db.stockLedger.findUniqueOrThrow({ where: { id: mine.stockId } });
      assert.deepEqual([movement.changeBaseQty, await totalStock(shop.product.id)], [quantity, stock]);
    }
  });

  test("a quantity edit moves the purchase's own product, whatever product the payload mentions", async () => {
    const shop = await counter();
    const other = await createProduct(db, shop.shopId, { stockBaseQty: 0 });
    const mine = await shop.buy(localMovement(), { locationId: shop.branch.id });
    const theirs = await shop.buy(localMovement(), { productId: other.id, locationId: shop.branch.id });
    const [applied] = await shop.push(edit(shop, purchaseRow(mine.id), { productId: other.id, locationId: shop.main.id, match: { productId: theirs.stockId } }));
    assert.equal(applied.status, "synced", JSON.stringify(applied));
    assert.deepEqual([await totalStock(shop.product.id), await branchStock(shop, shop.product.id)], [5, 5]);
    assert.deepEqual([await totalStock(other.id), await branchStock(shop, other.id)], [2, 2]);
  });

  describe("references a person has to sort out", () => {
    const cases = {
      "an unknown id beside a good one": [NOT_FOUND, (mine) => ({ ...purchaseRow(mine.id), stockLedgerId: "cmissing0000000000000000" })],
      "a mapping to a purchase that is gone": [NOT_FOUND, async (_mine, { shopId }) => {
        await db.syncIdMapping.create({ data: { shopId, entityType: "purchase_history", localId: "local_purchase_gone", serverId: "cmissing0000000000000000" } });
        return { localPurchaseHistoryId: "local_purchase_gone" };
      }],
      "another shop's purchase": [NOT_FOUND, async () => purchaseRow((await (await counter()).buy()).id)],
      "another shop's stock movement": [NOT_FOUND, async () => movementRow((await (await counter()).buy()).stockId)],
      "no reference at all, only a description": [UNCLEAR, () => ({ displayId: "" })],
      "only the product's id": [UNCLEAR, (_mine, { product }) => movementRow(product.id)],
    };
    for (const [name, [[code, message], ids]] of Object.entries(cases)) {
      for (const [action, build] of Object.entries(actions)) {
        test(`${action}: ${name}`, async () => {
          const shop = await counter();
          const mine = await shop.buy();
          await shop.buy();
          const event = build(shop, await ids(mine, shop));
          const before = await books(shop.shopId);
          await assertInReview(shop.shopId, event, (await shop.push(event))[0], code, message);
          assert.deepEqual(await books(shop.shopId), before);
        });
      }
    }
  });

  describe("a stored link that does not add up goes to review", () => {
    const cases = {
      "two movements claim the purchase": async (mine, { shopId, product }) => {
        const { id, idempotencyKey, ...copy } = await db.stockLedger.findUniqueOrThrow({ where: { id: mine.stockId } });
        await db.stockLedger.create({ data: { ...copy, productId: product.id, shopId } });
      },
      "the movement is of another product": async (mine, { shopId }) => {
        const other = await createProduct(db, shopId);
        await db.stockLedger.update({ where: { id: mine.stockId }, data: { productId: other.id } });
      },
      "the movement is at another location": (mine, { branch }) => db.stockLedger.update({ where: { id: mine.stockId }, data: { locationId: branch.id } }),
      "the movement is not a purchase": (mine) => db.stockLedger.update({ where: { id: mine.stockId }, data: { action: "correction" } }),
    };
    for (const [name, spoil] of Object.entries(cases)) {
      for (const [action, build] of Object.entries(actions)) {
        test(`${action}: ${name}`, async () => {
          const shop = await counter();
          const mine = await shop.buy();
          await shop.buy();
          await spoil(mine, shop);
          const event = build(shop, purchaseRow(mine.id));
          const before = await books(shop.shopId);
          await assertInReview(shop.shopId, event, (await shop.push(event))[0], ...NO_STOCK_LINK);
          assert.deepEqual(await books(shop.shopId), before);
        });
      }
    }

    test("purchase-order lines whose receipt, purchase and movement disagree", async () => {
      const shop = await counter();
      const other = await createProduct(db, shop.shopId, { stockBaseQty: 0 });
      const [one, two] = await receiveOrder(shop, [shop.product, other]);
      const lineSays = (id, data) => db.purchaseReceiptItem.update({ where: { id }, data });
      for (const [spoil, repair] of [
        [() => lineSays(one.id, { stockLedgerId: two.stockLedgerId }), () => lineSays(one.id, { stockLedgerId: one.stockLedgerId })],
        [() => lineSays(one.id, { stockLedgerId: "cmissing0000000000000000" }), () => lineSays(one.id, { stockLedgerId: one.stockLedgerId })],
        [() => lineSays(two.id, { stockLedgerId: one.stockLedgerId }), () => lineSays(two.id, { stockLedgerId: two.stockLedgerId })],
        [() => db.stockLedger.update({ where: { id: one.stockLedgerId }, data: { sourceId: "another-receipt" } }), () => {}],
      ]) {
        await spoil();
        const event = edit(shop, purchaseRow(one.purchaseHistoryId));
        const before = await books(shop.shopId);
        await assertInReview(shop.shopId, event, (await shop.push(event))[0], ...NO_STOCK_LINK);
        assert.deepEqual(await books(shop.shopId), before);
        await repair();
      }
    });

    test("a purchase at a location this shop does not have", async () => {
      const [shop, elsewhere] = [await counter(), await counter()];
      const mine = await shop.buy();
      const locationId = elsewhere.branch.id;
      await db.purchaseHistory.update({ where: { id: mine.id }, data: { locationId } });
      await db.stockLedger.update({ where: { id: mine.stockId }, data: { locationId } });
      const event = edit(shop, purchaseRow(mine.id));
      const before = await books(shop.shopId);
      await assertInReview(shop.shopId, event, (await shop.push(event))[0], "STORE_LOCATION_UNAVAILABLE", /location/);
      assert.deepEqual(await books(shop.shopId), before);
    });
  });

  // Before 24 August 2026 a movement could hold the product's id, or nothing, in
  // `sourceId`. Which purchase it belongs to can only be guessed.
  for (const [name, source] of Object.entries({
    "the product's id": ({ product }) => ({ sourceType: "purchase", sourceId: product.id }),
    "nothing": () => ({ sourceType: null, sourceId: null }),
  })) {
    describe(`an older purchase whose movement holds ${name} as its source`, () => {
      async function older() {
        const shop = await counter();
        const mine = await shop.buy();
        const twin = await shop.buy();
        await db.stockLedger.update({ where: { id: mine.stockId }, data: source(shop) });
        return { shop, mine, twin, before: await books(shop.shopId) };
      }
      const pulled = (mine) => ({ ...purchaseRow(mine.id), stockLedgerId: mine.stockId, localMovementId: mine.stockId });

      for (const [action, event, billAmount] of [
        ["edit", (shop, ids) => edit(shop, ids, { quantity: undefined }), 1500],
        ["delete", remove, 0],
      ]) {
        test(`${action}: the purchase it names changes, its stock movement does not`, async () => {
          const { shop, mine, before } = await older();
          const [applied] = await shop.push(event(shop, pulled(mine)));
          assert.equal(applied.status, "synced", JSON.stringify(applied));
          assert.deepEqual([applied.purchaseHistoryId, applied.stockLedgerId], [mine.id, null]);
          const now = await books(shop.shopId);
          assert.equal(now.purchases[mine.id].billAmount, billAmount);
          assert.deepEqual({ ...now.purchases, [mine.id]: null }, { ...before.purchases, [mine.id]: null });
          assert.deepEqual([now.movements, now.products, now.locationStock], [before.movements, before.products, before.locationStock]);
          assert.deepEqual(Object.values(now.mappings).filter((row) => row.entityType === "inventory_movement"), Object.values(before.mappings), "no movement mapping is saved");
        });
      }

      for (const [what, code, ids, quantity] of [
        ["a new quantity", NO_STOCK_LINK, pulled],
        // An earlier edit may have moved the stock on from this without saying so here.
        ["the quantity first bought", NO_STOCK_LINK, pulled, 2],
        ["only its movement", UNCLEAR, (mine) => movementRow(mine.stockId)],
        ["another purchase and this movement", NO_STOCK_LINK, (mine, twin) => ({ ...purchaseRow(twin.id), stockLedgerId: mine.stockId })],
      ]) {
        test(`${what} goes to review`, async () => {
          const { shop, mine, twin, before } = await older();
          const event = edit(shop, ids(mine, twin), quantity && { quantity });
          await assertInReview(shop.shopId, event, (await shop.push(event))[0], ...code);
          assert.deepEqual(await books(shop.shopId), before);
        });
      }
    });
  }

  describe("a product that counts each size on its own", () => {
    async function sizes({ location = "main" } = {}) {
      const shop = await counter();
      const productId = shop.product.id;
      await db.product.update({ where: { id: productId }, data: { packagingMode: "per_pack" } });
      const units = {};
      for (const [unitCode, conversionToBase] of [["m", 1], ["l", 1], ["six", 6]]) {
        units[unitCode] = await db.productSellingUnit.create({ data: { shopId: shop.shopId, productId, name: unitCode.toUpperCase(), unitType: "variant", unitCode, conversionToBase, onHandQty: 0, isDefault: unitCode === "m", defaultPrice: 500, defaultPricePaise: 50000n } });
      }
      const buy = (unitCode, qty) => shop.buy(localMovement(), {
        quantity: qty * units[unitCode].conversionToBase, sellingUnitCode: unitCode, sellingUnitQty: qty,
        ...(location === "branch" ? { locationId: shop.branch.id } : {}),
      });
      const stock = async () => ({
        total: await totalStock(productId),
        ...Object.fromEntries((await db.productSellingUnit.findMany({ where: { productId } })).map((unit) => [unit.unitCode, unit.onHandQty])),
      });
      const correct = (mine, unitCode, qty, overrides = {}) => edit(shop, purchaseRow(mine.id), { quantity: qty * units[unitCode].conversionToBase, sellingUnitCode: unitCode, sellingUnitQty: qty, ...overrides });
      return { shop, units, buy, stock, correct };
    }

    test("correcting one size moves only that size, once", async () => {
      const { shop, units, buy, stock, correct } = await sizes();
      const medium = await buy("m", 7);
      await buy("l", 7);
      assert.deepEqual(await stock(), { total: 14, m: 7, l: 7, six: 0 });

      const event = correct(medium, "m", 5);
      const [applied] = await shop.push(event);
      assert.equal(applied.status, "synced", JSON.stringify(applied));
      assert.deepEqual(await stock(), { total: 12, m: 5, l: 7, six: 0 });
      const movement = await db.stockLedger.findUniqueOrThrow({ where: { id: medium.stockId } });
      assert.deepEqual([movement.changeBaseQty, movement.sellingUnitQty, movement.sellingUnitId, movement.newStockBaseQty], [5, 5, units.m.id, 5]);

      await shop.push(event, again(event));
      assert.deepEqual(await stock(), { total: 12, m: 5, l: 7, six: 0 }, "sending it again moves nothing more");

      await shop.push(seeing(correct(medium, "m", 9), { billAmount: 1500, purchaseDueAmount: 1500 }));
      assert.deepEqual(await stock(), { total: 16, m: 9, l: 7, six: 0 });
    });

    test("a pack is corrected in packs, at the branch that received it", async () => {
      const { shop, units, buy, stock, correct } = await sizes({ location: "branch" });
      const packs = await buy("six", 4);
      const [applied] = await shop.push(correct(packs, "six", 3));
      assert.equal(applied.status, "synced", JSON.stringify(applied));
      assert.deepEqual(await stock(), { total: 18, m: 0, l: 0, six: 3 });
      const held = await db.locationStock.findFirstOrThrow({ where: { locationId: shop.branch.id, sellingUnitId: units.six.id } });
      assert.deepEqual([held.stockBaseQty, await branchStock(shop, shop.product.id)], [3, 18]);
    });

    test("a delivery already sold is still corrected, and the shortfall shows", async () => {
      const { shop, units, buy, stock, correct } = await sizes();
      const medium = await buy("m", 7);
      await db.product.update({ where: { id: shop.product.id }, data: { stockBaseQty: 1 } });
      await db.productSellingUnit.update({ where: { id: units.m.id }, data: { onHandQty: 1 } });
      const [applied] = await shop.push(correct(medium, "m", 5));
      assert.equal(applied.status, "synced", JSON.stringify(applied));
      assert.deepEqual(await stock(), { total: -1, m: -1, l: 0, six: 0 });
    });

    for (const [name, change, spoil] of [
      ["another size than the one received", { sellingUnitCode: "l" }],
      ["no size quantity", { sellingUnitQty: undefined }],
      ["a purchase that never recorded its size", {}, (mine) => db.stockLedger.update({ where: { id: mine.stockId }, data: { sellingUnitId: null, sellingUnitQty: null } })],
    ]) {
      test(`${name} goes to review and moves nothing`, async () => {
        const { shop, buy, stock, correct } = await sizes();
        const medium = await buy("m", 7);
        await spoil?.(medium);
        const before = await books(shop.shopId);
        const event = correct(medium, "m", 5, change);
        await assertInReview(shop.shopId, event, (await shop.push(event))[0], "PURCHASE_SIZE_UNCLEAR", /size/);
        assert.deepEqual(await books(shop.shopId), before);
        assert.deepEqual(await stock(), { total: 7, m: 7, l: 0, six: 0 });
      });
    }
  });

  describe("id mappings", () => {
    test("the product's id is never saved as one purchase's movement", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const twin = await shop.buy();
      const known = ({ stockId }) => ({ ...movementRow(stockId), stockLedgerId: stockId, inventoryMovementId: stockId, localMovementId: shop.product.id });
      const events = [edit(shop, known(mine)), edit(shop, known(twin))];
      const paymentId = `supplier_payment_${unique("local")}`;
      const pay = envelope("RECORD_SUPPLIER_PAYMENT", "payment", paymentId, { ...known(twin), localPurchaseHistoryId: paymentId, localPurchaseBillId: paymentId, paymentId, amount: 250, mode: "upi" });
      const results = await shop.push(...events, pay);
      assert.deepEqual(results.map((row) => [row.status, row.purchaseHistoryId]), [["synced", mine.id], ["synced", twin.id], ["synced", twin.id]], JSON.stringify(results));
      assert.equal(await db.syncIdMapping.count({ where: { shopId: shop.shopId, localId: shop.product.id } }), 0);
    });

    test("one an earlier release saved for the product's id does not decide anything", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const twin = await shop.buy();
      await db.syncIdMapping.create({ data: { shopId: shop.shopId, entityType: "inventory_movement", localId: shop.product.id, serverId: twin.stockId } });
      const before = await books(shop.shopId);
      const [applied] = await shop.push(edit(shop, { ...movementRow(mine.stockId), stockLedgerId: mine.stockId, localMovementId: shop.product.id }));
      assert.equal(applied.status, "synced", JSON.stringify(applied));
      await assertOnlyChanged("edit", before, shop.shopId, mine);
    });

    test("one an earlier release guessed for a purchase loses to the movement's own record", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      const twin = await shop.buy();
      await db.syncIdMapping.updateMany({ where: { shopId: shop.shopId, localId: mine.localId }, data: { serverId: twin.stockId } });
      await db.syncIdMapping.create({ data: { shopId: shop.shopId, entityType: "purchase_history", localId: mine.localId, serverId: twin.id } });
      const before = await books(shop.shopId);
      const [applied] = await shop.push(edit(shop, movementRow(mine.localId)));
      assert.equal(applied.status, "synced", JSON.stringify(applied));
      await assertOnlyChanged("edit", before, shop.shopId, mine);
    });

    test("an older movement that proves nothing is not saved as the purchase it came with", async () => {
      const shop = await counter();
      const mine = await shop.buy();
      await db.stockLedger.update({ where: { id: mine.stockId }, data: { sourceId: null } });
      const [applied] = await shop.push(remove(shop, { ...purchaseRow(mine.id), localPurchaseHistoryId: mine.stockId, stockLedgerId: mine.stockId }));
      assert.equal(applied.status, "synced", JSON.stringify(applied));
      assert.equal(await db.syncIdMapping.count({ where: { shopId: shop.shopId, localId: mine.stockId } }), 0);
    });
  });

  // A real query failure, not a stub: each table the lookup reads is put out of reach.
  for (const table of ["SyncIdMapping", "StockLedger", "PurchaseHistory", "PurchaseReceiptItem"]) {
    for (const [action, build] of Object.entries(actions)) {
      test(`${action}: a database error reading ${table} changes nothing and is retried`, async () => {
        const shop = await counter();
        const mine = await shop.buy();
        await shop.buy();
        const event = build(shop, movementRow(mine.localId));
        const before = await books(shop.shopId);
        let failed;
        await db.$executeRawUnsafe(`ALTER TABLE "${table}" RENAME TO "${table}Away"`);
        try {
          [failed] = await shop.push(event);
        } finally {
          await db.$executeRawUnsafe(`ALTER TABLE "${table}Away" RENAME TO "${table}"`);
        }
        assertWaiting(failed, "SERVER_ERROR");
        assert.deepEqual(await books(shop.shopId), before);

        const [retried] = await shop.push(event);
        assert.equal(retried.status, "synced", JSON.stringify(retried));
        await assertOnlyChanged(action, before, shop.shopId, mine);
      });
    }
  }

  test("the same local id in two shops is two purchases", async () => {
    const [one, two] = [await counter(), await counter()];
    const shared = localMovement();
    const theirs = await two.buy(shared);
    const event = edit(one, movementRow(shared));

    let before = await books(two.shopId);
    assertWaiting((await one.push(event))[0], "SYNC_DEPENDENCY_PENDING");
    assert.deepEqual(await books(two.shopId), before);

    const ours = await one.buy(shared);
    const beforeOurs = await books(one.shopId);
    assert.equal((await one.push(event))[0].status, "synced");
    await assertOnlyChanged("edit", beforeOurs, one.shopId, ours);
    assert.deepEqual(await books(two.shopId), before);

    assert.equal((await two.push(remove(two, movementRow(shared))))[0].status, "synced");
    await assertOnlyChanged("delete", before, two.shopId, theirs);
  });

  test("an edit still needs the owner's PIN", async () => {
    const shop = await counter();
    const mine = await shop.buy();
    const before = await books(shop.shopId);
    const event = edit({ ...shop, ownerPin: undefined }, purchaseRow(mine.id));
    const [refused] = await shop.push(event);
    assert.equal(refused.success, false);
    assert.deepEqual(await books(shop.shopId), before);
  });
}
