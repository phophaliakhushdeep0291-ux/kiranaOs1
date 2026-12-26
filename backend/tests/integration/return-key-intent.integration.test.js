import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { createBillCopies } from "./bill-copies.js";
import { unique } from "./factories.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// A return is a bill too, and is recognised by the same keys as a sale: see
// bill-key-intent.integration.test.js. A changed one used to be answered "saved" with the first.
// The refund that was really given, or the goods that really came back, were then in no book.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("return key tests skipped", { skip: ctx.reason }, () => {});
} else {
  const db = ctx.db;
  const onSqlite = isSqliteTestDatabaseUrl(TEST_DATABASE_URL);

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));

  const {
    REUSED, NOT_COMPARED, RACES, ORDERS, localId, openShop, sale, altered, online, send, sell, back,
    refund, counterReturn, giveBack, everything, reviewsOf, audits, mappedIds, assertFirstBill,
    assertRefused,
  } = createBillCopies(ctx);

  const beginReturn = async (way, { linked = true, change, options } = {}) => {
    const shop = await openShop();
    const sold = await sell(shop);
    const form = refund(shop, linked ? sold : null, change);
    const first = await giveBack(way, shop, form, options);
    assert.ok(first.saved, JSON.stringify(first.answer ?? first.result));
    return { shop, sold, form, first: { ...first, state: await everything(shop) } };
  };
  /** Sends every change of `form`, and says how each was answered. */
  const answersTo = async (way, shop, form, changes) => {
    const got = {};
    for (const [name, change] of Object.entries(changes)) {
      const again = await giveBack(way, shop, altered(form, change));
      got[name] = again.saved ? again.billId : again.code;
    }
    return got;
  };
  const allOf = (changes, answer) => Object.fromEntries(Object.keys(changes).map((name) => [name, answer]));
  const without = (...keys) => (form) => { for (const key of keys) { delete form[key]; for (const line of form.items) delete line[key]; } };

  for (const [one, two] of ORDERS) {
    describe(`a return, ${one}, then ${two}`, () => {
      test("the same one gets the first back, with a bill or without", async () => {
        const shop = await openShop();
        for (const original of [await sell(shop), null]) {
          for (const refundMode of ["cash", "udhar"]) {
            const form = refund(shop, original, (copy) => { copy.refundMode = refundMode; if (original) copy.items.pop(); });
            const first = await giveBack(one, shop, form);
            assert.ok(first.saved, JSON.stringify(first.answer ?? first.result));
            await assertFirstBill(shop, { ...first, state: await everything(shop) }, await giveBack(two, shop, form));
            assert.deepEqual(await mappedIds(shop, first.billId), [one, two].includes("sync") ? [form.clientBillId] : []);
          }
        }
      });

      test("every honest difference still gets the first one back", async () => {
        const { shop, form, first } = await beginReturn(one);
        const primary = (await db.bill.findUniqueOrThrow({ where: { id: first.billId } })).locationId;
        const copies = {
          "the till's own id for a line": (copy) => { copy.items[0].originalBillItemId = localId("bill_item"); },
          "no line ids, from an older app": without("originalBillItemId", "lineDiscount"),
          "the till's price, where the bill's counts": (copy) => { copy.items[0].ratePerRateUnit = 500.2; copy.items[0].lineDiscount = 3; },
          "the till's tax, where the bill's counts": (copy) => { copy.gstMode = "exclusive"; copy.items[0].gstRate = 5; },
          "the customer left out, who is on the bill": without("customer", "customerName"),
          "the customer's name of today": (copy) => { copy.customerName = "Meena Devi"; },
          "defaults left out": without("refundMode", "gstMode", "gstRate"),
          "the branch named": (copy) => { copy.locationId = primary; },
          "another reason": (copy) => { copy.reason = "Sent again"; },
          "lines in another order": (copy) => { copy.items.reverse(); },
        };
        assert.deepEqual(await answersTo(two, shop, form, copies), allOf(copies, first.billId));
        await assertFirstBill(shop, first, await giveBack(two, shop, form));
      });

      test("what was accepted counts, not today's prices, names, deletions or what came back since", async () => {
        for (const linked of [true, false]) {
          await resetDatabase(db);
          const { shop, sold, form, first } = await beginReturn(one, { linked });
          const rest = await giveBack("sync", shop, refund(shop, sold, (copy) => { copy.items = [back(sold.lines[0], linked ? 2 : 4), back(sold.lines[1], 2), back(sold.lines[2], linked ? 1 : 2)]; }));
          assert.ok(rest.saved, JSON.stringify(rest.result));
          await db.product.updateMany({ where: { shopId: shop.id }, data: { name: "Basmati", defaultPricePerRateUnit: 650, gstRate: 18, costPerRateUnit: 77, stockTrackingEnabled: false, deletedAt: new Date() } });
          await db.customer.update({ where: { id: shop.customer.server }, data: { name: "Meena Devi", deletedAt: new Date() } });
          await db.offlineSyncEvent.deleteMany({ where: { shopId: shop.id } });
          await assertFirstBill(shop, { ...first, state: await everything(shop) }, await giveBack(two, shop, form));
        }
      });

      test("a changed return against a bill is refused, whatever changed", async () => {
        const { shop, sold, form, first } = await beginReturn(one);
        const another = await sell(shop);
        const branch = await db.storeLocation.create({ data: { shopId: shop.id, name: "Second branch", code: unique("B") } });
        const changes = {
          "how many": (copy) => { copy.items[0].quantity = 3; },
          "an item left out": (copy) => { copy.items.pop(); },
          "an item more": (copy) => { copy.items.push(back(sold.lines[1], 1)); },
          "the same item at the other price": (copy) => { copy.items[0] = back(sold.lines[1], 2); },
          "the other price, without line ids": (copy) => { copy.items[0] = back(sold.lines[1], 2); without("originalBillItemId")(copy); },
          "another item": (copy) => { copy.items[1] = back(sold.lines[1], 1, true); },
          "the refund by UPI": (copy) => { copy.refundMode = "upi"; },
          "the refund against udhar": (copy) => { copy.refundMode = "udhar"; },
          "a good one as damaged": (copy) => { copy.items[0].damaged = true; },
          "a damaged one as good": (copy) => { copy.items[1].damaged = false; },
          "the customer": (copy) => { copy.customer = shop.neighbour; },
          "the sale it belongs to": (copy) => { copy.original = another; copy.items = [back(another.lines[0], 2), back(another.lines[2], 1, true)]; },
          "no sale at all": (copy) => { copy.original = null; without("originalBillItemId")(copy); },
          "the branch": (copy) => { copy.locationId = branch.id; },
        };
        const before = await everything(shop);
        assert.deepEqual(await answersTo(two, shop, form, changes), allOf(changes, REUSED));
        const review = await assertRefused(shop, before, await giveBack(two, shop, altered(form, (copy) => { copy.refundMode = "upi"; copy.items[0].quantity = 3; copy.items[1].damaged = false; })));
        if (review) {
          const saved = JSON.parse(review.serverSnapshotJson);
          assert.deepEqual([saved.id, saved.refundMode, saved.returnOfBillId, saved.changed_fields], [first.billId, "cash", sold.server, ["items", "refundMode"]]);
        }
        const again = await giveBack(two, shop, form);
        assert.deepEqual([again.saved, again.billId], [true, first.billId], "and the return itself is still found");
      });

      test("a changed return without a bill is refused, whatever changed", async () => {
        const { shop, sold, form } = await beginReturn(one, { linked: false });
        const line = (change) => (copy) => change(copy.items[0]);
        const changes = {
          "how many": line((item) => { item.quantity = 2; }),
          "the price, by one paisa": line((item) => { item.ratePerRateUnit = 500.01; }),
          "the item": line((item) => { item.product = shop.other; }),
          "the unit": line((item) => { item.enteredUnit = "dozen"; }),
          "a discount on the line": line((item) => { item.lineDiscount = 5; }),
          "the item's GST": line((item) => { item.gstRate = 5; }),
          "how GST is charged": (copy) => { copy.gstMode = "exclusive"; },
          "damaged": line((item) => { item.damaged = true; }),
          "the refund by bank": (copy) => { copy.refundMode = "bank"; },
          "no customer": without("customer"),
          "a sale to go with it": (copy) => { copy.original = sold; copy.items[0].originalBillItemId = sold.lines[0].originalBillItemId; },
        };
        const before = await everything(shop);
        assert.deepEqual(await answersTo(two, shop, form, changes), allOf(changes, REUSED));
        await assertRefused(shop, before, await giveBack(two, shop, altered(form, changes["how many"])));
      });

      test("no unrelated local id is tied to it", async () => {
        const { shop, sold, form, first } = await beginReturn(one);
        const neighbour = await giveBack("sync", shop, refund(shop, sold, (copy) => { copy.items = [back(sold.lines[1], 1)]; }));
        const theirs = neighbour.event.payload.localBillId;
        const before = await everything(shop);
        const { idempotencyKey } = before.bills.find((bill) => bill.id === first.billId);
        // The key of this return with another client id may be another return.
        await assertRefused(shop, before, await giveBack(two, shop, altered(form, (copy) => Object.assign(copy, { clientBillId: localId("bill"), idempotencyKey }))));
        // This return and, in the same breath, the neighbour's.
        await assertRefused(shop, before, two === "online" ? await online(shop, { ...counterReturn(form), localBillId: theirs }, "returns") : await giveBack("sync", shop, form, { localBillId: theirs }));
        assert.deepEqual(await mappedIds(shop, neighbour.billId), [theirs]);

        // One that already has a local id does not get a second.
        const known = await mappedIds(shop, first.billId);
        const stray = localId("bill");
        const again = await giveBack(two, shop, form, { localBillId: stray });
        assert.deepEqual([again.saved, again.billId], [true, first.billId]);
        if (two === "sync") {
          const own = one === "sync" ? form.clientBillId : stray;
          assert.deepEqual([again.result.result.localBillId, again.result.result.clientBillId], [own, form.clientBillId]);
          assert.deepEqual(again.idMappings.bills, { [sold.local]: sold.server, [own]: first.billId });
          assert.deepEqual(await mappedIds(shop, first.billId), [own]);
        } else assert.deepEqual(await mappedIds(shop, first.billId), known);
      });
    });
  }

  describe("what a return's own records can say", () => {
    test("two lines alike, one of them damaged", async () => {
      const shop = await openShop();
      const sold = await sell(shop);
      const both = (...damaged) => (copy) => { copy.items = [back(sold.lines[0], 1, damaged[0]), back(sold.lines[1], 1, damaged[1])]; };
      const form = refund(shop, sold, both(true, false));
      const first = await giveBack("online", shop, form);
      const state = await everything(shop);
      await assertFirstBill(shop, { ...first, state }, await giveBack("online", shop, altered(form, (copy) => { copy.items.reverse(); })));
      for (const damaged of [[true, true], [false, false]]) await assertRefused(shop, state, await giveBack("online", shop, altered(form, both(...damaged))));
    });

    test("one line given back as two, one of them damaged", async () => {
      const shop = await openShop();
      const sold = await sell(shop);
      const form = refund(shop, sold, (copy) => { copy.items = [back(sold.lines[0], 1), back(sold.lines[0], 1, true)]; });
      const first = await giveBack("sync", shop, form);
      const state = await everything(shop);
      await assertFirstBill(shop, { ...first, state }, await giveBack("sync", shop, altered(form, (copy) => { copy.items.reverse(); })));
      await assertRefused(shop, await everything(shop), await giveBack("sync", shop, altered(form, (copy) => { copy.items = [back(sold.lines[0], 2)]; })));
      await assertRefused(shop, await everything(shop), await giveBack("sync", shop, altered(form, (copy) => { copy.items[1].damaged = false; })));
    });

    test("goods whose stock is not kept, and an item typed in by hand", async () => {
      const shop = await openShop();
      await db.product.update({ where: { id: shop.product.server }, data: { stockTrackingEnabled: false } });
      const byHand = { name: "Carry bag", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 10, lineDiscount: 0, gstRate: 0, damaged: true };
      const form = refund(shop, null, (copy) => { copy.items[0].damaged = true; copy.items.push(byHand); });
      const first = await giveBack("online", shop, form);
      assert.ok(first.saved, JSON.stringify(first.answer));
      const state = await everything(shop);
      await assertFirstBill(shop, { ...first, state }, await giveBack("online", shop, form));
      await assertRefused(shop, state, await giveBack("online", shop, altered(form, (copy) => { copy.items[1].name = "Jute bag"; })));
    });

    test("a pack it filled in, and a pack it cannot check", async () => {
      const shop = await openShop();
      const packs = {};
      for (const [unitCode, conversionToBase, isDefault] of [["packet", 1, true], ["carton", 12, false]]) {
        packs[unitCode] = await db.productSellingUnit.create({ data: { shopId: shop.id, productId: shop.product.server, name: unitCode, unitType: "pack", unitCode, conversionToBase, defaultPrice: 500, isDefault } });
      }
      const form = refund(shop, null);
      const first = await giveBack("online", shop, form);
      const state = await everything(shop);
      const pack = ({ id, unitCode }) => (copy) => Object.assign(copy.items[0], { sellingUnitId: id, sellingUnitCode: unitCode });
      await assertFirstBill(shop, { ...first, state }, await giveBack("online", shop, altered(form, pack(packs.packet))));
      // The server takes its default for a pack it does not have, so another one is no proof of another return.
      const again = await giveBack("online", shop, altered(form, pack(packs.carton)));
      assert.deepEqual([again.saved, again.billId], [true, first.billId], JSON.stringify(again.answer));
      assert.deepEqual((await audits(shop, NOT_COMPARED)).map((row) => [row.entityId, JSON.parse(row.metadataJson).fields]), [[first.billId, ["items"]]]);
    });

    // The dialog keeps its client id until a return went through. This is how one key gets
    // two contents in a real shop.
    test("a serial number: the reply is lost, and the refund is changed before it is sent again", async () => {
      const shop = await openShop();
      const unit = await db.productUnit.create({ data: { shopId: shop.id, productId: shop.product.server, productName: "Rice", imei: "111111111111111" } });
      const phone = sale(shop, (bill) => { Object.assign(bill.items[0], { quantity: 1, trackedUnitId: unit.id }); bill.payments = [{ mode: "cash", amount: 500 }]; Object.assign(bill, { actualAmount: 500, buyerPaidAmount: 500 }); });
      const sold = await send("online", shop, phone);
      const [{ id }] = await db.billItem.findMany({ where: { billId: sold.billId } });
      const form = refund(shop, { server: sold.billId, lines: [] }, (copy) => { copy.items = [{ originalBillItemId: id, product: shop.product, name: "Rice", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 500, lineDiscount: 0, gstRate: 0, damaged: false }]; });
      const first = await giveBack("online", shop, form);
      assert.ok(first.saved, JSON.stringify(first.answer));
      const state = await everything(shop);
      await assertFirstBill(shop, { ...first, state }, await giveBack("online", shop, form));
      await assertRefused(shop, state, await giveBack("online", shop, altered(form, (copy) => { copy.refundMode = "upi"; })));
      await assertRefused(shop, state, await giveBack("online", shop, altered(form, (copy) => { copy.items[0].damaged = true; })));
    });
  });

  describe("at the same moment, on PostgreSQL", { skip: onSqlite && "needs PostgreSQL: SQLite runs one writer at a time" }, () => {
    for (const ways of RACES) {
      test(`one return, ${ways.join(" and ")}: one is saved and both get it`, async () => {
        const shop = await openShop();
        for (let round = 1; round <= 5; round += 1) {
          const form = refund(shop, await sell(shop));
          const before = (await db.product.findUniqueOrThrow({ where: { id: shop.product.server } })).stockBaseQty;
          const answers = await Promise.all([...ways, ...ways].map((way) => giveBack(way, shop, form)));
          const saved = await db.bill.findMany({ where: { shopId: shop.id, clientBillId: form.clientBillId } });
          assert.equal(saved.length, 1);
          assert.deepEqual(answers.map((copy) => [copy.saved, copy.billId]), answers.map(() => [true, saved[0].id]), JSON.stringify(answers.map((copy) => copy.code)));
          assert.equal((await reviewsOf(shop)).length, 0);
          assert.equal((await db.product.findUniqueOrThrow({ where: { id: shop.product.server } })).stockBaseQty, before + 2);
        }
      });

      test(`two returns with one key, ${ways.join(" and ")}: one is saved, the other refused`, async () => {
        const shop = await openShop();
        for (let round = 1; round <= 5; round += 1) {
          const form = refund(shop, await sell(shop));
          const forms = [form, altered(form, (copy) => { copy.refundMode = "upi"; })];
          const answers = await Promise.all(ways.map((way, index) => giveBack(way, shop, forms[index])));
          assert.deepEqual(answers.map((copy) => copy.code).sort(), [REUSED, null], JSON.stringify(answers.map((copy) => copy.answer ?? copy.result)));
          const saved = await db.bill.findMany({ where: { shopId: shop.id, clientBillId: form.clientBillId } });
          assert.deepEqual(saved.map((bill) => [bill.id, bill.refundMode]), answers.flatMap((copy, index) => (copy.saved ? [[copy.billId, forms[index].refundMode]] : [])));
        }
      });
    }
  });
}
