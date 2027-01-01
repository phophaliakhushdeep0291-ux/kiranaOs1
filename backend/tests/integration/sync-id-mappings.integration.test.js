import test, { after, afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase } from "./setup.js";
import { createBillCopies } from "./bill-copies.js";
import { productPayload } from "./factories.js";

// A till names a new record by an id of its own until the server's is known. The server writes
// down which record each such id means, and later changes find their bill, customer, product or
// purchase by it. So a wrong or unsaved id puts a cancel, a payment or a sale on another record.
//
// The till's ids are random today, so two tills hardly ever share one. These tests use short
// ids, as another app or a repaired queue may send. Every test goes through the till's routes.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("sync id mapping tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { db } = ctx;
  const { PIN, envelope, localId, openShop, openTill, sale, altered, dearer, queued, everything, reviewsOf, audits } = createBillCopies(ctx);

  /** What happens to the server's next database calls. A rule returns nothing, or throws. */
  let rule = null;
  db.$use(async (params, next) => {
    await rule?.(params);
    return next(params);
  });
  const isWriteOf = (id) => ({ model, action, args }) => model === "SyncIdMapping" && !/^(find|count|delete)/.test(action) && JSON.stringify(args).includes(JSON.stringify(id));
  /** The database refuses to save what `id` means, for as long as `work` takes. */
  async function whileUnsaved(id, work) {
    const broken = isWriteOf(id);
    rule = (params) => { if (broken(params)) throw new Error("Server has closed the connection."); };
    try {
      return await work();
    } finally {
      rule = null;
    }
  }

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));
  afterEach(() => { rule = null; });

  /** One shop with two tills. */
  async function openCounters() {
    const mine = await openShop();
    return [mine, await openTill(mine.tenant, mine)];
  }
  const newProduct = (id, name = `Dal ${id}`) => envelope("CREATE_PRODUCT", "product", id, { localProductId: id, ownerPin: PIN, product: productPayload({ name, defaultPricePerRateUnit: 500, stockBaseQty: 50 }) });
  const newCustomer = (id, name, mobile) => envelope("CREATE_CUSTOMER", "customer", id, { localCustomerId: id, customer: { name, ...(mobile && { mobile }) } });
  const newSale = (shop, id, change) => queued(shop, altered(sale(shop), change ?? (() => {})), { localBillId: id });
  const cancel = (id) => envelope("CANCEL_BILL", "bill", id, { localBillId: id, reason: "Wrong item", ownerPin: PIN });
  const received = (customerId, amount) => {
    const id = localId("payment");
    return envelope("UDHAR_PAYMENT", "payment", id, { customerId, localPaymentId: id, localLedgerEntryId: id, idempotencyKey: `record-payment:${id}`, payment: { amount, mode: "cash", localPaymentId: id, localLedgerEntryId: id, idempotencyKey: `record-payment:${id}` } });
  };
  const bought = (shop, id, product, bill) => envelope("STOCK_PURCHASE", "inventory_movement", id, {
    movementId: id, clientMovementId: id, idempotencyKey: `stock-purchase:${product.server}:${shop.deviceId}:${id}`, productId: product.server, quantity: 2, enteredUnit: "piece",
    supplierName: "Acme Traders", invoiceNumber: "INV-1", billAmount: bill, purchasePaymentStatus: "due", purchasePaidAmount: 0, purchaseDueAmount: bill,
  });
  const paid = (movementId, amount) => {
    const id = localId("supplier_payment");
    return envelope("RECORD_SUPPLIER_PAYMENT", "payment", id, { paymentId: id, localPurchaseHistoryId: id, stockLedgerId: movementId, amount, mode: "upi", reference: null, paidAt: new Date().toISOString() });
  };
  /** The same change once more, as another event. */
  const again = (event) => ({ ...structuredClone(event), ...Object.fromEntries(["op_id", "eventId", "clientEventId"].map((key) => [key, `${event.eventId}-again`])) });

  const verdicts = ({ results }) => results.map(({ status, code }) => (["synced", "duplicate"].includes(status) ? status : code));
  const PENDING = "SYNC_DEPENDENCY_PENDING";
  const namesOf = async (shop, id) => (await everything(shop)).mappings.filter((row) => row.localId === id);
  const stockOf = async ({ server }) => (await db.product.findUniqueOrThrow({ where: { id: server } })).stockBaseQty;
  const dueOf = async (id) => (await db.customer.findUniqueOrThrow({ where: { id } })).udharAmount;
  const billsOf = async (shop) => Object.fromEntries((await everything(shop)).bills.map((bill) => [bill.id, bill.status]));
  const saved = async (shop, ...events) => {
    const answer = await shop.push(...events);
    for (const result of answer.results) assert.equal(result.success, true, JSON.stringify(result));
    return answer;
  };
  /** Nothing in the answer says which record `id` means, by the list or by its own event. */
  const assertNotTold = (answer, id, event) => {
    for (const ids of Object.values(answer.idMappings)) assert.equal(ids[id], undefined, "the till is not told an id that is not saved");
    const own = answer.results.find((result) => result.eventId === event.eventId);
    assert.deepEqual([own.serverId ?? null, own.result?.retryable], [null, true], JSON.stringify(own));
  };

  describe("an id that could not be saved", () => {
    test("the rest of the push waits for it, and a retry saves each thing once", async () => {
      const shop = await openShop();
      const before = await everything(shop);
      const product = newProduct("local-dal");
      const event = newSale(shop, "local-7", (form) => { form.items[0].product = { local: "local-dal" }; });
      const unrelated = newCustomer("local-asha", "Asha");

      const answer = await whileUnsaved("local-dal", () => shop.push(product, event, unrelated));

      assert.deepEqual(verdicts(answer), ["SERVER_ERROR", PENDING, "synced"]);
      assertNotTold(answer, "local-dal", product);
      const now = await everything(shop);
      assert.deepEqual([now.bills, now.udhar, now.ledger], [[], [], before.ledger], "nothing was sold or owed");
      assert.deepEqual(now.mappings.filter((row) => row.localId !== "local-asha"), before.mappings, "and the ids saved before are as they were");

      const retry = await saved(shop, product, event, unrelated);
      const dal = (await everything(shop)).products.filter((row) => row.name === "Dal local-dal");
      assert.deepEqual(dal.map((row) => [row.id, row.stockBaseQty]), [[retry.idMappings.products["local-dal"], 48]], "one product, sold once");
      assert.equal((await namesOf(shop, "local-dal")).length, 1);
      assert.equal((await everything(shop)).bills.length, 1);
      assert.equal(await dueOf(shop.customer.server), 300);
    });

    /** An event saved by a release that wrote its ids afterwards, and did not get to it. */
    async function savedWithoutItsId(shop) {
      const product = newProduct("local-dal");
      const { results: [{ serverId }] } = await saved(shop, product);
      await db.syncIdMapping.deleteMany({ where: { shopId: shop.id, localId: "local-dal" } });
      return { product, serverId };
    }

    test("when the event was saved before: the push goes on, and a retry restores it once", async () => {
      const shop = await openShop();
      const { product, serverId } = await savedWithoutItsId(shop);
      const before = await everything(shop);
      const event = newSale(shop, "local-7", (form) => { form.items[0].product = { local: "local-dal" }; });
      const unrelated = newCustomer("local-asha", "Asha");

      const answer = await whileUnsaved("local-dal", () => shop.push(product, event, unrelated));

      assert.deepEqual(verdicts(answer), ["SERVER_ERROR", PENDING, "synced"]);
      assertNotTold(answer, "local-dal", product);
      const now = await everything(shop);
      assert.deepEqual([now.bills, now.products], [[], before.products]);

      const retry = await saved(shop, product, event);
      assert.deepEqual(verdicts(retry), ["duplicate", "synced"]);
      assert.equal(retry.idMappings.products["local-dal"], serverId);
      const restored = await namesOf(shop, "local-dal");
      assert.deepEqual(restored.map((row) => row.serverId), [serverId]);
      assert.equal(await stockOf({ server: serverId }), 48, "sold once");
      await saved(shop, product);
      assert.deepEqual(await namesOf(shop, "local-dal"), restored, "and another repeat leaves it alone");
    });

    test("a repeat does not name a record this shop no longer has", async () => {
      const shop = await openShop();
      const { product, serverId } = await savedWithoutItsId(shop);
      await db.stockLedger.deleteMany({ where: { productId: serverId } });
      await db.product.delete({ where: { id: serverId } });

      const answer = await saved(shop, product);

      assert.equal(answer.idMappings.products["local-dal"], undefined);
      assert.deepEqual(await namesOf(shop, "local-dal"), []);
    });

    test("an attempt that lost its event restores the id before the push goes on", async () => {
      const shop = await openShop();
      const product = newProduct("local-dal");
      const event = newSale(shop, "local-7", (form) => { form.items[0].product = { local: "local-dal" }; });
      // Another attempt takes the event over and ends it, on that older release.
      const where = { shopId_eventId: { shopId: shop.id, eventId: product.eventId } };
      rule = async ({ model, action, args }) => {
        if (model !== "OfflineSyncEvent" || action !== "update" || args.data?.status !== "synced") return;
        rule = null;
        await db.offlineSyncEvent.update({ where, data: { status: "synced", attempts: { increment: 1 }, resultJson: args.data.resultJson } });
      };

      const answer = await saved(shop, product, event);

      assert.deepEqual(verdicts(answer), ["duplicate", "synced"]);
      const [row, ...more] = await namesOf(shop, "local-dal");
      assert.deepEqual([row?.serverId, more.length], [answer.results[0].serverId, 0], "it is in the database, not only in the answer");
      assert.equal(await stockOf({ server: row.serverId }), 48);
    });
  });

  describe("an id that is saved already", () => {
    test("a repeat writes nothing, from the same till or from another", async () => {
      const [mine, other] = await openCounters();
      const events = [newProduct("local-dal"), newCustomer("local-asha", "Asha"), newSale(mine, "local-7"), received(mine.customer.server, 100)];
      await saved(mine, ...events);
      const { mappings } = await everything(mine);

      for (const till of [mine, other]) {
        const answer = await saved(till, ...events);
        assert.deepEqual(verdicts(answer), ["duplicate", "duplicate", "duplicate", "duplicate"]);
        assert.equal(answer.idMappings.bills["local-7"], answer.results[2].serverId);
        assert.deepEqual((await everything(mine)).mappings, mappings, "same till, same time, same record");
      }
      assert.equal(await dueOf(mine.customer.server), 200);
      assert.equal(await stockOf(mine.product), 48);
    });

    test("a later change that names the record both ways writes nothing", async () => {
      const [mine, other] = await openCounters();
      const { mappings } = await everything(mine);
      const { updatedAt } = await db.customer.findUniqueOrThrow({ where: { id: mine.customer.server } });
      await saved(other, envelope("UPDATE_CUSTOMER", "customer", mine.customer.local, { customerId: mine.customer.server, localCustomerId: mine.customer.local, baseUpdatedAt: updatedAt.toISOString(), customer: { name: "Meena Devi" } }));
      assert.deepEqual((await everything(mine)).mappings, mappings);
    });
  });

  describe("one id from two tills", () => {
    for (const [which, first] of [["first", 0], ["second", 1]]) {
      test(`two sales: the ${which} till cancels its own`, async () => {
        const tills = await openCounters();
        const bills = [];
        for (const [index, till] of tills.entries()) {
          const answer = await saved(till, newSale(till, "local-7", index ? dearer : undefined));
          bills.push(answer.results[0].serverId);
          assert.equal(answer.idMappings.bills["local-7"], bills[index], "each is told its own bill");
        }
        assert.deepEqual([await stockOf(tills[0].product), await dueOf(tills[0].customer.server)], [45, 600]);

        await saved(tills[first], cancel("local-7"));

        assert.deepEqual(await billsOf(tills[0]), { [bills[first]]: "cancelled", [bills[1 - first]]: "active" });
        assert.deepEqual([await stockOf(tills[0].product), await dueOf(tills[0].customer.server)], [first ? 48 : 47, 300]);
      });
    }

    test("two customers: each one's udhar and payments are its own", async () => {
      const tills = await openCounters();
      const customers = [];
      for (const [index, till] of tills.entries()) {
        const owes = newSale(till, localId("bill"), (form) => { form.customer = { local: "local-asha" }; });
        const answer = await saved(till, newCustomer("local-asha", `Asha ${index}`), owes);
        customers.push(answer.results[0].serverId);
        assert.equal(answer.idMappings.customers["local-asha"], customers[index]);
      }
      assert.deepEqual(await Promise.all(customers.map(dueOf)), [300, 300]);

      // In a later push, with nothing left of the first in memory.
      await saved(tills[0], received("local-asha", 100));
      await saved(tills[1], received("local-asha", 250));

      assert.deepEqual(await Promise.all(customers.map(dueOf)), [200, 50]);
    });

    test("two purchases: each supplier payment is for its own", async () => {
      const tills = await openCounters();
      const goods = [tills[0].product, tills[0].other];
      const purchases = [];
      for (const [index, till] of tills.entries()) purchases.push((await saved(till, bought(till, "local-m1", goods[index], 1000))).results[0].purchaseHistoryId);
      assert.notEqual(purchases[0], purchases[1]);

      await saved(tills[0], paid("local-m1", 250));
      await saved(tills[1], paid("local-m1", 400));

      const paidOn = await Promise.all(purchases.map(async (id) => (await db.purchaseHistory.findUniqueOrThrow({ where: { id } })).purchasePaidAmount));
      assert.deepEqual(paidOn, [250, 400]);
      assert.deepEqual(await Promise.all(goods.map(stockOf)), [52, 52]);
    });

    test("repeats give each till its own, before and after it knows the server's ids", async () => {
      const tills = await openCounters();
      const sent = [];
      for (const [index, till] of tills.entries()) {
        const customer = newCustomer("local-asha", `Asha ${index}`);
        const event = newSale(till, "local-7", (form) => { form.customer = { local: "local-asha" }; });
        const { results } = await saved(till, customer, event);
        sent.push({ customer, event, ids: results.map((result) => result.serverId) });
      }
      const before = await everything(tills[0]);

      for (const [index, till] of tills.entries()) {
        const { customer, event, ids } = sent[index];
        const known = structuredClone(event);
        known.payload.customerId = ids[0];
        for (const events of [[customer, event], [known], [again(event)]]) {
          const answer = await saved(till, ...events);
          assert.equal(answer.results.at(-1).serverId, ids[1]);
          assert.equal(answer.idMappings.bills["local-7"], ids[1]);
        }
      }
      assert.deepEqual(await everything(tills[0]), before, "nothing moved, and no id changed hands");
      assert.deepEqual(await reviewsOf(tills[0]), []);
    });

    test("both at the same moment", async () => {
      const tills = await openCounters();
      const answers = await Promise.all(tills.map((till) => till.push(newSale(till, "local-7"))));
      const settled = [];
      for (const [index, answer] of answers.entries()) {
        // Two sales at once may make one wait for a retry, whatever they are called.
        assert.ok(answer.results[0].success || answer.results[0].result.retryable, JSON.stringify(answer.results[0]));
        settled.push(answer.results[0].serverId);
        if (answer.results[0].success) assert.equal(answer.idMappings.bills["local-7"], settled[index]);
      }
      if (settled.every(Boolean)) {
        await saved(tills[1], cancel("local-7"));
        assert.deepEqual(await billsOf(tills[0]), { [settled[0]]: "active", [settled[1]]: "cancelled" });
      }
    });

    test("a sale saved before bills kept their key is still found by the till that made it", async () => {
      const tills = await openCounters();
      const nameless = (event) => {
        for (const field of ["idempotencyKey", "idempotency_key", "clientBillId", "client_bill_id"]) { delete event[field]; delete event.payload[field]; }
        return event;
      };
      const event = nameless(newSale(tills[0], "local-7"));
      const { results: [{ serverId }] } = await saved(tills[0], event);
      await db.bill.update({ where: { id: serverId }, data: { clientBillId: null, idempotencyKey: null, sourceDeviceId: null } });
      for (const rows of [db.payment, db.stockLedger, db.udharLedger]) await rows.updateMany({ where: { billId: serverId }, data: { idempotencyKey: null } });
      await saved(tills[1], nameless(newSale(tills[1], "local-7", dearer)));

      const copy = await saved(tills[0], again(event));

      assert.equal(copy.results[0].serverId, serverId, "its own bill again");
      assert.equal(Object.keys(await billsOf(tills[0])).length, 2, "and no third one");
      assert.equal(await stockOf(tills[0].product), 45);
    });

    test("a repeat gets an id back that an older release had moved to the other till", async () => {
      const tills = await openCounters();
      const event = newSale(tills[0], "local-7");
      const { results: [{ serverId: mine }] } = await saved(tills[0], event);
      const { results: [{ serverId: other }] } = await saved(tills[1], newSale(tills[1], localId("bill"), dearer));
      await db.syncIdMapping.updateMany({ where: { shopId: tills[0].id, localId: "local-7" }, data: { serverId: other, deviceId: tills[1].deviceId } });

      const answer = await saved(tills[0], event);
      assert.deepEqual([answer.results[0].serverId, answer.idMappings.bills["local-7"]], [mine, mine]);
      await saved(tills[0], cancel("local-7"));

      assert.deepEqual(await billsOf(tills[0]), { [mine]: "cancelled", [other]: "active" });
      assert.deepEqual([await stockOf(tills[0].product), await dueOf(tills[0].customer.server)], [47, 300]);
    });

    test("what was done about it is written down once", async () => {
      const tills = await openCounters();
      const bills = [];
      for (const till of tills) bills.push((await saved(till, newSale(till, "local-7"))).results[0].serverId);
      const entries = await audits(tills[0], "SYNC_LOCAL_ID_SHARED");
      assert.deepEqual(entries.map((entry) => [entry.entityId, entry.deviceId]), [[bills[1], tills[1].deviceId]]);
      const { localId: id, entityType, firstServerId } = JSON.parse(entries[0].metadataJson);
      assert.deepEqual([id, entityType, firstServerId], ["local-7", "bill", bills[0]]);
    });
  });

  test("one id in two shops means each shop's own", async () => {
    const shops = [await openShop(), await openShop()];
    const bills = [];
    for (const shop of shops) bills.push((await saved(shop, newSale(shop, "local-7"))).results[0].serverId);

    await saved(shops[0], cancel("local-7"));

    assert.deepEqual([await billsOf(shops[0]), await billsOf(shops[1])], [{ [bills[0]]: "cancelled" }, { [bills[1]]: "active" }]);
    assert.deepEqual([await stockOf(shops[0].product), await stockOf(shops[1].product)], [50, 48]);
    assert.deepEqual([await dueOf(shops[0].customer.server), await dueOf(shops[1].customer.server)], [0, 300]);
    assert.deepEqual([await audits(shops[0], "SYNC_LOCAL_ID_SHARED"), await audits(shops[1], "SYNC_LOCAL_ID_SHARED")], [[], []]);
  });

  describe("one id for two records of one till", () => {
    test("both sales are saved, and a change that names only the id waits", async () => {
      const shop = await openShop();
      const events = [newSale(shop, "local-7"), newSale(shop, "local-7", dearer)];
      const { results, idMappings } = await saved(shop, ...events);
      const bills = results.map((result) => result.serverId);
      assert.equal(new Set(bills).size, 2);
      assert.equal(idMappings.bills["local-7"], undefined, "the list cannot say which, each result does");

      const waits = await shop.push(cancel("local-7"));
      assert.deepEqual(verdicts(waits), [PENDING], "it is not guessed");
      assert.deepEqual(await billsOf(shop), { [bills[0]]: "active", [bills[1]]: "active" });

      // The till took each bill's id from its own result, and names it now.
      await saved(shop, envelope("CANCEL_BILL", "bill", bills[1], { localBillId: bills[1], reason: "Wrong item", ownerPin: PIN }));
      assert.deepEqual(await billsOf(shop), { [bills[0]]: "active", [bills[1]]: "cancelled" });
      assert.deepEqual([await stockOf(shop.product), await dueOf(shop.customer.server)], [48, 300]);
      assert.deepEqual((await saved(shop, ...events)).results.map((result) => result.serverId), bills);
    });

    test("also when another till had the id first", async () => {
      const [mine, other] = await openCounters();
      const { results: [{ serverId: first }] } = await saved(mine, newSale(mine, "local-7"));
      const bills = [];
      for (const change of [undefined, dearer]) bills.push((await saved(other, newSale(other, "local-7", change))).results[0].serverId);

      assert.deepEqual(verdicts(await other.push(cancel("local-7"))), [PENDING]);
      await saved(mine, cancel("local-7"));

      assert.deepEqual(await billsOf(mine), { [first]: "cancelled", [bills[0]]: "active", [bills[1]]: "active" });
      assert.deepEqual([await stockOf(mine.product), await dueOf(mine.customer.server)], [45, 600]);
    });
  });

  describe("a record that was not made in this push", () => {
    /** The first till has saved its own under the id, and the second one's is not. */
    async function firstTillHas(...events) {
      const tills = await openCounters();
      const { results } = await saved(tills[0], ...events.map((make) => make(tills[0])));
      return [...tills, results.map((result) => result.serverId)];
    }

    test("a cancel does not take the other till's bill when its own sale was not saved", async () => {
      const [mine, other, [bill]] = await firstTillHas((till) => newSale(till, "local-7"));
      const event = newSale(other, "local-7", (form) => { form.items[0].product = { local: "local-not-here-yet" }; });

      const answer = await other.push(event, cancel("local-7"));

      assert.deepEqual(verdicts(answer), [PENDING, PENDING]);
      assert.deepEqual(await billsOf(mine), { [bill]: "active" });
      assert.deepEqual([await stockOf(mine.product), await dueOf(mine.customer.server)], [48, 300]);
      assert.equal(answer.idMappings.bills["local-7"], undefined);
    });

    test("nor while another attempt is still saving it", async () => {
      const [mine, other, [bill]] = await firstTillHas((till) => newSale(till, "local-7"));
      const event = newSale(other, "local-7");
      await db.offlineSyncEvent.create({ data: { shopId: mine.id, eventId: event.eventId, type: event.type, status: "processing", attempts: 1, requestJson: JSON.stringify(event) } });

      const answer = await other.push(event, cancel("local-7"));

      assert.deepEqual(verdicts(answer), ["SYNC_EVENT_IN_PROGRESS", PENDING]);
      assert.deepEqual(await billsOf(mine), { [bill]: "active" });
    });

    test("a supplier payment and a purchase edit do not reach the other till's purchase", async () => {
      const [mine, other, [purchase]] = await firstTillHas((till) => bought(till, "local-m1", till.product, 1000));
      const events = [
        bought(other, "local-m1", { server: "local-not-here-yet" }, 1000),
        paid("local-m1", 400),
        envelope("UPDATE_PURCHASE_BILL", "purchase_history", "local-m1", { stockLedgerId: "local-m1", billAmount: 5, ownerPin: PIN }),
      ];

      assert.deepEqual(verdicts(await other.push(...events)), [PENDING, PENDING, PENDING]);

      const { billAmount, purchasePaidAmount } = await db.purchaseHistory.findFirstOrThrow({ where: { shopId: mine.id } });
      assert.deepEqual([billAmount, purchasePaidAmount, await stockOf(mine.product)], [1000, 0, 52], purchase);
    });

    test("udhar does not go to the other till's customer when its own was not saved", async () => {
      const [mine, other, [asha]] = await firstTillHas(() => newCustomer("local-asha", "Asha"));
      const customer = newCustomer("local-asha", "Asha Rao", "9876500001");
      const event = newSale(other, "local-7", (form) => { form.customer = { local: "local-asha" }; });
      const failing = ({ model, action }) => model === "Customer" && /^create/.test(action);
      rule = (params) => { if (failing(params)) throw new Error("Server has closed the connection."); };

      const answer = await other.push(customer, event);
      rule = null;

      assert.deepEqual(verdicts(answer), ["SERVER_ERROR", PENDING]);
      assert.deepEqual([await billsOf(mine), await dueOf(asha), await stockOf(mine.product)], [{}, 0, 50]);

      const retry = await saved(other, customer, event);
      assert.deepEqual([await dueOf(asha), await dueOf(retry.results[0].serverId)], [0, 300]);
    });
  });

  describe("two ids, or a new record, on purpose", () => {
    test("customers with one mobile are one customer, by either till's id", async () => {
      const tills = await openCounters();
      const ids = ["local-asha", "local-asha-too"];
      const customers = [];
      for (const [index, till] of tills.entries()) customers.push((await saved(till, newCustomer(ids[index], "Asha", "9876500001"))).results[0].serverId);
      assert.equal(customers[0], customers[1]);
      const { mappings } = await everything(tills[0]);

      for (const [index, till] of tills.entries()) await saved(till, newSale(till, localId("bill"), (form) => { form.customer = { local: ids[index] }; }));
      assert.equal(await dueOf(customers[0]), 600);
      // Once more under its own id, as a repaired queue sends it.
      const copy = await saved(tills[1], again(newCustomer(ids[1], "Asha", "9876500001")));
      assert.equal(copy.idMappings.customers[ids[1]], customers[0]);
      assert.deepEqual((await everything(tills[0])).mappings.filter((row) => row.entityType === "customer"), mappings.filter((row) => row.entityType === "customer"));
      assert.deepEqual(await audits(tills[0], "SYNC_LOCAL_ID_SHARED"), []);
    });

    test("a product sent again is the one it was, also from another till", async () => {
      const tills = await openCounters();
      const event = newProduct("local-dal", "Dal");
      const { results: [{ serverId }] } = await saved(tills[0], event);
      const rows = await namesOf(tills[0], "local-dal");

      for (const till of tills) {
        const copy = again(event);
        copy.eventId = copy.clientEventId = copy.op_id = `${copy.eventId}-${till.deviceId}`;
        const answer = await saved(till, copy, newSale(till, localId("bill"), (form) => { form.items[0].product = { local: "local-dal" }; }));
        assert.equal(answer.idMappings.products["local-dal"], serverId);
      }
      assert.deepEqual(await namesOf(tills[0], "local-dal"), rows);
      assert.equal(await stockOf({ server: serverId }), 46, "both sold it");
      assert.deepEqual(await audits(tills[0], "SYNC_LOCAL_ID_SHARED"), []);
    });

    test("a customer deleted and restored keeps its id", async () => {
      const shop = await openShop();
      const rows = await namesOf(shop, shop.neighbour.local);
      const change = (type) => envelope(type, "customer", shop.neighbour.local, { id: shop.neighbour.server, customerId: shop.neighbour.server, localId: shop.neighbour.local, localCustomerId: shop.neighbour.local, ownerPin: PIN, reason: "By mistake" });
      await saved(shop, change("DELETE_CUSTOMER"));
      await saved(shop, change("RESTORE_CUSTOMER"));
      assert.deepEqual(await namesOf(shop, shop.neighbour.local), rows);
      await saved(shop, newSale(shop, "local-7", (form) => { form.customer = { local: shop.neighbour.local }; }));
      assert.equal(await dueOf(shop.neighbour.server), 300);
    });

    test("a customer deleted and entered anew takes the id over, and that is written down", async () => {
      const [mine, other] = await openCounters();
      const { results: [{ serverId: gone }] } = await saved(mine, newCustomer("local-asha", "Asha", "9876500001"));
      await saved(mine, envelope("DELETE_CUSTOMER", "customer", gone, { customerId: gone, ownerPin: PIN, reason: "Moved away" }));

      const { results: [{ serverId: anew }] } = await saved(mine, newCustomer("local-asha", "Asha", "9876500001"));
      assert.notEqual(anew, gone);
      await saved(mine, newSale(mine, "local-7", (form) => { form.customer = { local: "local-asha" }; }));

      assert.deepEqual([await dueOf(anew), await dueOf(gone)], [300, 0]);
      const [entry, ...more] = await audits(mine, "SYNC_LOCAL_ID_REPLACED");
      assert.deepEqual([entry?.entityId, JSON.parse(entry?.metadataJson ?? "{}").firstServerId, more.length], [anew, gone, 0]);

      // The first change once more: it is about the one who is gone, and does not take the id back.
      await saved(mine, envelope("DELETE_CUSTOMER", "customer", gone, { customerId: gone, localCustomerId: "local-asha", ownerPin: PIN, reason: "Moved away" }));
      // Another till's new customer does not take it.
      await saved(other, newCustomer("local-asha", "Asha Rao"));
      await saved(mine, received("local-asha", 100));
      assert.equal(await dueOf(anew), 200);
    });
  });
}
