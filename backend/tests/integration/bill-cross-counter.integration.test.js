import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { createBillCopies } from "./bill-copies.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// Every fresh sale used to be compared with the 100 latest synced ones, by a set that held its
// key, its client id, its local id and its event's entity id together. A value in one field
// could match another field of another till's sale, and that sale was then answered with the
// other's bill and lost, or stranded in a review.
//
// A sale is now looked up by its own key, by its till and client id, or by the server's own id
// of the bill it names. Two sales are two bills, whatever short ids they share, and a copy is
// still the one bill it was.
//
// Every test goes through the routes the till uses.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("cross-counter bill tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { db } = ctx;
  const onSqlite = isSqliteTestDatabaseUrl(TEST_DATABASE_URL);

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));

  const { PIN, REUSED, openShop, openTill, sale, altered, dearer, queued, pushed, send, everything, reviewsOf, assertFirstBill, assertRefused } = createBillCopies(ctx);

  const KEY = ["idempotencyKey", "idempotency_key"];
  const TILL = ["device_id"];
  const CLIENT = ["clientBillId", "client_bill_id"];
  const LOCAL = ["localBillId", "local_bill_id"];
  const without = (event, ...fields) => {
    for (const owner of [event, event.payload]) for (const field of fields) delete owner[field];
    return event;
  };
  const having = (event, fields, value) => {
    for (const field of fields) event.payload[field] = value;
    return event;
  };
  /** The till's request, with one short id wherever it names the bill. */
  const shortId = (event, id) => Object.assign(having(event, [...CLIENT, ...LOCAL], id), { entity_id: id });

  /** One shop with two tills. */
  async function openCounters() {
    const mine = await openShop();
    return [mine, await openTill(mine.tenant, mine)];
  }
  const stockOf = async (shop) => (await db.product.findUniqueOrThrow({ where: { id: shop.product.server } })).stockBaseQty;
  const saved = async (shop, event) => {
    const answer = await pushed(shop, event);
    assert.ok(answer.saved, JSON.stringify(answer.result));
    return answer;
  };

  /** Two sales are two bills: each has its own, with its own total and stock, and no review. */
  async function assertBothSaved(sales) {
    const [{ shop }] = sales;
    assert.deepEqual(sales.map(({ answer }) => [answer.saved, answer.code]), sales.map(() => [true, null]), JSON.stringify(sales.map(({ answer }) => answer.result)));
    const bills = await db.bill.findMany({ where: { shopId: shop.id }, include: { items: true } });
    assert.equal(bills.length, sales.length, "every sale has a bill");
    assert.equal(new Set(sales.map(({ answer }) => answer.billId)).size, sales.length, "and none got another's");
    for (const { answer, form } of sales) assert.equal(bills.find((bill) => bill.id === answer.billId)?.grandTotal, form.actualAmount);
    assert.equal(await stockOf(shop), 50 - sales.reduce((sum, { form }) => sum + form.items[0].quantity, 0), "stock moved once for each");
    assert.equal((await reviewsOf(shop)).length, 0, "nothing for the owner to review");
  }

  /** Removes a saved bill, as a restore to an older backup does. The sync events stay. */
  async function removeBill(shop, id) {
    const where = { shopId: shop.id, billId: id };
    await db.stockLedger.deleteMany({ where });
    await db.udharLedger.deleteMany({ where });
    await db.financialLedger.deleteMany({ where });
    await db.payment.deleteMany({ where: { billId: id } });
    await db.billItem.deleteMany({ where: { billId: id } });
    await db.bill.delete({ where: { id } });
    await db.product.update({ where: { id: shop.product.server }, data: { stockBaseQty: 50 } });
  }
  const NAMELESS = { clientBillId: null, idempotencyKey: null, sourceDeviceId: null };

  const JUNE = new Date("2026-06-11T10:00:00Z");
  /** A sale dated then. The server takes no offline sale older than 366 days, so later on it has no date. */
  const inJune = (event) => Object.assign(event, { client_created_at: Date.now() < Date.parse("2027-06-01") ? JUNE.toISOString() : undefined });

  /** Called with every database operation of the server while a test watches. */
  let seen = null;
  db.$use(async (params, next) => {
    const result = await next(params);
    seen?.(params, result);
    return result;
  });

  for (const [goods, change] of [["the same goods", () => {}], ["other goods", dearer]]) {
    describe(`two sales of ${goods}`, () => {
      /** Sends one sale from each till and shapes both requests. */
      async function fromTwoTills(shape, shapeOther = shape, tills = null) {
        const [mine, other] = tills ?? await openCounters();
        const forms = [sale(mine), altered(sale(other), change)];
        const events = [shape(queued(mine, forms[0])), shapeOther(queued(other, forms[1]))];
        const first = { shop: mine, form: forms[0], event: events[0], answer: await saved(mine, events[0]) };
        return { first, sendOther: async () => ({ shop: other, form: forms[1], event: events[1], answer: await pushed(other, events[1]) }) };
      }
      const again = (event) => ({ ...structuredClone(event), ...Object.fromEntries(["op_id", "eventId", "clientEventId"].map((key) => [key, `${event.eventId}-again`])) });

      const shapes = {
        "each with its own key": (event) => shortId(event, "local-7"),
        "without a key": (event) => without(shortId(event, "local-7"), ...KEY),
        "without a key, and the till only in the header": (event) => without(shortId(event, "local-7"), ...KEY, ...TILL),
        "named only by the event": (event) => without(shortId(event, "local-7"), ...KEY, ...CLIENT, ...LOCAL),
      };
      for (const [name, shape] of Object.entries(shapes)) {
        test(`from two tills that both say local-7, ${name}`, async () => {
          const { first, sendOther } = await fromTwoTills(shape);
          const second = await sendOther();
          await assertBothSaved([first, second]);
          for (const { shop, event, answer } of [first, second]) {
            assert.equal((await saved(shop, again(event))).billId, answer.billId, "and each till still gets its own back");
          }
          await assertBothSaved([first, second]);
        });
      }

      test("from two tills, with one value in different fields", async () => {
        const places = {
          "a client id": (id) => (event) => having(event, CLIENT, id),
          "a local id": (id) => (event) => Object.assign(having(event, LOCAL, id), { entity_id: id }),
          "a key": (id) => (event) => having(without(event, ...KEY), ["idempotencyKey"], id),
        };
        const names = Object.keys(places);
        const pairs = names.flatMap((here) => names.filter((there) => there !== here).map((there) => [here, there, []]));
        pairs.push(["a client id", "a local id", KEY], ["a local id", "a client id", KEY]);
        const tills = await openCounters();
        const sales = [];
        for (const [index, [here, there, fields]] of pairs.entries()) {
          const shapeAs = (place) => (event) => without(places[place](`local-${index}`)(event), ...fields);
          const { first, sendOther } = await fromTwoTills(shapeAs(here), shapeAs(there), tills);
          sales.push(first, await sendOther());
          await assertBothSaved(sales).catch((error) => { error.message = `${here}, then ${there}${fields.length ? ", no keys" : ""}: ${error.message}`; throw error; });
        }
      });

      test("from one till, with keys and client ids of their own and one local id", async () => {
        const shop = await openShop();
        const forms = [sale(shop), altered(sale(shop), change)];
        const sales = [];
        for (const form of forms) sales.push({ shop, form, answer: await pushed(shop, queued(shop, form, { localBillId: "local-7" })) });
        await assertBothSaved(sales);
      });

      test("from one till, the second named as the first was in another field", async () => {
        const shop = await openShop();
        const forms = [sale(shop), altered(sale(shop), change)];
        const events = [queued(shop, forms[0], { localBillId: "local-7" }), having(queued(shop, forms[1]), CLIENT, "local-7")];
        const sales = [];
        for (const [index, event] of events.entries()) sales.push({ shop, form: forms[index], answer: await pushed(shop, event) });
        await assertBothSaved(sales);
      });

      test("the first saved before bills kept their key, till and client id", async () => {
        const { first, sendOther } = await fromTwoTills((event) => shortId(event, "local-7"));
        await db.bill.update({ where: { id: first.answer.billId }, data: NAMELESS });
        await assertBothSaved([first, await sendOther()]);
      });

      test("the first one's bill is gone, but its event is not", async () => {
        const { first, sendOther } = await fromTwoTills((event) => shortId(event, "local-7"));
        await removeBill(first.shop, first.answer.billId);
        await assertBothSaved([await sendOther()]);
      });
    });
  }

  describe("a copy is still the bill it was", () => {
    const begin = async (way = "sync", change, shape = (event) => event) => {
      const shop = await openShop();
      const form = sale(shop, change);
      const first = way === "online" ? await send("online", shop, form) : await pushed(shop, shape(queued(shop, form)));
      assert.ok(first.saved, JSON.stringify(first.answer ?? first.result));
      return { shop, form, first: { ...first, state: await everything(shop) } };
    };
    /** The till has swapped its own ids for the server's. */
    const swapped = (shop, form, billId) => shortId(queued(shop, form, { ids: "server" }), billId);

    const older = {
      "its key, till and client id": [],
      "no key": KEY,
      "no key, and the till only in the header": [...KEY, ...TILL],
      "no key, and named only by the event": [...KEY, ...CLIENT, ...LOCAL],
    };
    for (const [name, fields] of Object.entries(older)) {
      test(`sent again with ${name}`, async () => {
        const shape = (event) => without(event, ...fields);
        const { shop, form, first } = await begin("sync", undefined, shape);
        const copy = queued(shop, form, { localBillId: first.event.entity_id });
        await assertFirstBill(shop, first, await pushed(shop, shape(copy)));
        const other = queued(shop, altered(form, dearer), { localBillId: first.event.entity_id });
        await assertRefused(shop, await everything(shop), await pushed(shop, shape(other)));
      });
    }

    test("with another local id, and from a restored backup", async () => {
      const { shop, form, first } = await begin();
      const restored = queued(shop, form, { localBillId: first.event.entity_id });
      Object.assign(restored, { device_id: "restored-till" });
      for (const event of [queued(shop, form), restored]) await assertFirstBill(shop, first, await pushed(shop, event));
    });

    for (const [way, name] of [["sync", "queue"], ["online", "counter"]]) {
      for (const [keys, fields] of [["", []], [", without its key", KEY]]) {
        test(`with the server's ids, after the ${name} saved it${keys}`, async () => {
          const { shop, form, first } = await begin(way);
          await assertFirstBill(shop, first, await pushed(shop, without(swapped(shop, form, first.billId), ...fields)));
          await assertRefused(shop, await everything(shop), await pushed(shop, without(swapped(shop, altered(form, dearer), first.billId), ...fields)));
        });
      }
    }

    test("after a hundred other sales, and without the PIN it was approved with", async () => {
      for (const fields of [[], KEY, [...KEY, ...TILL]]) {
        await resetDatabase(db);
        const shape = (event) => without(event, ...fields);
        const cheaper = (bill) => { bill.discount = 400; bill.payments = [{ mode: "cash", amount: 600 }]; Object.assign(bill, { actualAmount: 600, buyerPaidAmount: 600 }); };
        const { shop, form, first } = await begin("sync", cheaper, (event) => { Object.assign(event.payload, { ownerPin: PIN, reason: "Old customer" }); return shape(event); });
        await laterSales(shop);
        await assertFirstBill(shop, first, await pushed(shop, shape(queued(shop, form))));
      }
    });

    test("two shops may use the same ids", async () => {
      for (const fields of [[], KEY]) {
        const [mine, theirs] = [await openShop(), await openShop()];
        const shape = (event) => having(without(shortId(event, "local-7"), ...fields), fields.length ? [] : KEY, "key-7");
        const forms = [sale(mine), sale(theirs)];
        const answers = [await saved(mine, shape(queued(mine, forms[0]))), await saved(theirs, shape(queued(theirs, forms[1])))];
        for (const [index, shop] of [mine, theirs].entries()) await assertBothSaved([{ shop, form: forms[index], answer: answers[index] }]);
      }
    });
  });

  /** A hundred and twenty synced sales after the ones a test made, as far as a search could see. */
  function laterSales(shop) {
    return db.offlineSyncEvent.createMany({
      data: Array.from({ length: 120 }, (_, index) => {
        const id = `later-${index}`;
        const request = { eventId: id, type: "CREATE_BILL", entity_id: id, payload: { localBillId: id, clientBillId: id, idempotencyKey: id } };
        return { shopId: shop.id, eventId: id, type: "CREATE_BILL", status: "synced", attempts: 1, requestJson: JSON.stringify(request), resultJson: JSON.stringify({ billId: id, localBillId: id }) };
      }),
    });
  }

  describe("what a sale costs", () => {
    /** Every read of the stored sync events, however it is asked for. */
    const readsDuring = async (work) => {
      const reads = [];
      seen = (params) => {
        const isRead = params.model === "OfflineSyncEvent" ? /^(find|count|aggregate|groupBy)/.test(params.action) : !params.model && JSON.stringify(params.args ?? "").includes("OfflineSyncEvent");
        if (isRead) reads.push(params.action);
      };
      try { await work(); return reads; } finally { seen = null; }
    };

    test("a fresh sale, and a copy, read no stored sync event", async () => {
      const [mine, other] = await openCounters();
      await laterSales(mine);
      const sales = [mine, other, mine, other, mine].map((shop) => ({ shop, form: sale(shop) }));
      const fresh = await readsDuring(async () => {
        for (const row of sales) row.answer = await pushed(row.shop, queued(row.shop, row.form));
      });
      await assertBothSaved(sales);
      const copies = await readsDuring(async () => {
        for (const { shop, form, answer } of sales) assert.equal((await saved(shop, queued(shop, form))).billId, answer.billId);
      });
      const keyless = await readsDuring(() => saved(mine, without(queued(mine, sale(mine)), ...KEY, ...TILL)));
      // A till whose clock is wrong, in a shop without old bills.
      const misdated = await readsDuring(() => saved(mine, inJune(queued(mine, sale(mine)))));
      assert.deepEqual({ fresh, copies, keyless, misdated }, { fresh: [], copies: [], keyless: [], misdated: [] });
    });
  });

  // Until 13 June 2026 the server saved a bill without its key, till or client id. Only the sync
  // event that brought it still names them. Every app version has sent all three.
  describe("a bill saved before bills kept their key", () => {
    const UNCLEAR = "BILL_MAY_BE_SAVED_ALREADY";

    async function beginInJune(change) {
      const shop = await openShop();
      const form = sale(shop, change);
      const first = await saved(shop, inJune(queued(shop, form)));
      // The rows under it got their columns in the same migration.
      const where = { shopId: shop.id };
      const child = { idempotencyKey: null, sourceDeviceId: null };
      await db.bill.update({ where: { id: first.billId }, data: { ...NAMELESS, createdAt: JUNE } });
      await db.payment.updateMany({ where, data: { ...child, clientPaymentId: null } });
      await db.stockLedger.updateMany({ where, data: { ...child, clientMovementId: null } });
      await db.udharLedger.updateMany({ where, data: { ...child, clientLedgerId: null } });
      await db.offlineSyncEvent.updateMany({ where: { shopId: shop.id }, data: { createdAt: JUNE, updatedAt: JUNE } });
      return { shop, form, first: { ...first, state: await everything(shop) } };
    }
    /** Parked for the owner: not saved, not answered as saved, and nothing has moved. */
    async function assertUnclear(shop, before, answer, billId) {
      assert.deepEqual([answer.saved, answer.code, answer.result.status, answer.retryable], [false, UNCLEAR, "conflict", false], JSON.stringify(answer.result));
      assert.ok(answer.message.length <= 160 && !/purchase|payment|udhar|ledger|server changed|unsynced local changes/i.test(answer.message), answer.message);
      assert.deepEqual(await everything(shop), before);
      const review = await db.syncConflict.findFirstOrThrow({ where: { shopId: shop.id, sourceEventId: answer.event.eventId } });
      assert.deepEqual([review.status, review.reasonCode, JSON.parse(review.serverSnapshotJson).id], ["open", UNCLEAR, billId]);
    }

    test("gets its copy back, by its key or by its till and client id", async () => {
      for (const fields of [[], KEY]) {
        await resetDatabase(db);
        const { shop, form, first } = await beginInJune();
        await assertFirstBill(shop, first, await pushed(shop, without(inJune(queued(shop, form)), ...fields)));
        const other = await pushed(shop, without(inJune(queued(shop, altered(form, dearer))), ...fields));
        await assertRefused(shop, await everything(shop), other);
        assert.equal(other.code, REUSED);
      }
    });

    test("gets its copy back after a hundred later sales", async () => {
      const { shop, form, first } = await beginInJune();
      await laterSales(shop);
      await assertFirstBill(shop, first, await pushed(shop, inJune(queued(shop, form))));
    });

    test("is not taken for another till's sale of the same goods", async () => {
      const { shop, form, first } = await beginInJune((bill) => { bill.clientBillId = "local-7"; });
      const other = await openTill(shop.tenant, shop);
      const theirs = { ...sale(other), clientBillId: "local-7" };
      await assertBothSaved([{ shop, form, answer: first }, { shop: other, form: theirs, answer: await pushed(other, inJune(queued(other, theirs))) }]);
    });

    test("sends a copy to review when nothing says whose bill it is", async () => {
      const { shop, form, first } = await beginInJune();
      await db.offlineSyncEvent.deleteMany({ where: { shopId: shop.id } });
      await assertUnclear(shop, first.state, await pushed(shop, inJune(queued(shop, form))), first.billId);
      // Other goods are another sale, and saving that is better than stranding it.
      const other = altered(sale(shop), dearer);
      assert.notEqual((await saved(shop, inJune(queued(shop, other)))).billId, first.billId);
    });

    test("is saved again when its event names it, but the bill itself is gone", async () => {
      const { shop, form, first } = await beginInJune();
      const kept = await saved(shop, inJune(queued(shop, sale(shop))));
      await db.bill.update({ where: { id: kept.billId }, data: { ...NAMELESS, createdAt: JUNE } });
      await removeBill(shop, first.billId);
      const again = await saved(shop, inJune(queued(shop, form)));
      assert.ok(![first.billId, kept.billId].includes(again.billId));
      assert.equal(await db.bill.count({ where: { shopId: shop.id } }), 2);
    });

    test("does not hold up a fresh sale from a till with a wrong clock, or without a date", async () => {
      const { shop, form, first } = await beginInJune();
      const sales = [{ shop, form, answer: first }];
      const undated = (event) => Object.assign(event, { client_created_at: undefined });
      for (const dated of [inJune, undated]) {
        for (const change of [() => {}, dearer]) {
          const fresh = altered(sale(shop), change);
          sales.push({ shop, form: fresh, answer: await pushed(shop, dated(queued(shop, fresh))) });
        }
      }
      await assertBothSaved(sales);
      // With the old event cleaned up, only a sale that says the same as the old bill waits.
      await db.offlineSyncEvent.deleteMany({ where: { shopId: shop.id } });
      const other = altered(sale(shop), (bill) => { bill.items[0].quantity = 1; bill.items[0].ratePerRateUnit = 1000; });
      await saved(shop, undated(queued(shop, other)));
      const same = undated(queued(shop, sale(shop)));
      await assertUnclear(shop, await everything(shop), await pushed(shop, same), first.billId);
    });

    test("is one of at most twenty that a sale is compared with", async () => {
      const { shop, form, first } = await beginInJune();
      const { id: _, ...row } = await db.bill.findUniqueOrThrow({ where: { id: first.billId } });
      const { id: __, billId: ___, ...item } = await db.billItem.findFirstOrThrow({ where: { billId: first.billId } });
      // Another 40 bills for the same money, of something else, and 40 events that hold one short id.
      for (let index = 0; index < 40; index += 1) await db.bill.create({ data: { ...row, billNo: `OLD-${index}`, items: { create: { ...item, productId: null, name: "Wheat" } } } });
      const request = (index) => JSON.stringify({ type: "CREATE_BILL", device_id: "another-till", payload: { clientBillId: "local-7", idempotencyKey: `old-${index}` } });
      await db.offlineSyncEvent.createMany({ data: Array.from({ length: 40 }, (_row, index) => ({ shopId: shop.id, eventId: `old-${index}`, type: "CREATE_BILL", status: "synced", createdAt: new Date(JUNE - 60_000), requestJson: request(index), resultJson: "{}" })) });

      // However many there are, its own key still finds it.
      const copy = having(inJune(queued(shop, form)), CLIENT, "local-7");
      assert.equal((await saved(shop, copy)).billId, first.billId);

      let rows = 0;
      seen = (params, result) => { if (["OfflineSyncEvent", "Bill"].includes(params.model) && params.action === "findMany") rows += result.length; };
      const fresh = without(having(inJune(queued(shop, altered(sale(shop), (bill) => { bill.items[0].product = shop.other; }))), CLIENT, "local-7"), ...KEY);
      const answer = await saved(shop, fresh).finally(() => { seen = null; });
      assert.notEqual(answer.billId, first.billId);
      assert.ok(rows > 21 && rows <= 42, `${rows} old events and bills were read`);
      const [entry, ...more] = await db.auditLog.findMany({ where: { shopId: shop.id, action: "BILL_COPY_NOT_COMPARED" } });
      assert.deepEqual([JSON.parse(entry.metadataJson).reason, more.length], ["too_many_old_records", 0], "that the rest was not looked at is written down");
    });

    test("does not hold up a late sale from then that nothing else looks like", async () => {
      const shop = await openShop();
      const form = sale(shop);
      await assertBothSaved([{ shop, form, answer: await pushed(shop, inJune(queued(shop, form))) }]);
    });
  });

  describe("at the same moment, on PostgreSQL", { skip: onSqlite && "needs PostgreSQL: SQLite runs one writer at a time" }, () => {
    const shapes = { "with keys": [], "without keys": KEY, "without keys, and the till only in the header": [...KEY, ...TILL] };
    for (const [name, fields] of Object.entries(shapes)) {
      test(`four copies of one sale, ${name}: one bill, and all get it`, async () => {
        const shop = await openShop();
        for (let round = 1; round <= 5; round += 1) {
          const form = sale(shop);
          const answers = await Promise.all(Array.from({ length: 4 }, () => pushed(shop, without(queued(shop, form), ...fields))));
          const bills = await db.bill.findMany({ where: { shopId: shop.id, clientBillId: form.clientBillId } });
          assert.equal(bills.length, 1);
          assert.deepEqual(answers.map(({ saved: ok, billId }) => [ok, billId]), answers.map(() => [true, bills[0].id]), JSON.stringify(answers.map(({ code }) => code)));
          assert.equal(await stockOf(shop), 50 - 2 * round);
        }
        assert.equal((await reviewsOf(shop)).length, 0);
      });

      test(`two tills that share a short id, ${name}: two bills`, async () => {
        const tills = await openCounters();
        const sales = [];
        for (let round = 1; round <= 5; round += 1) {
          sales.push(...await Promise.all(tills.map(async (shop) => {
            const form = sale(shop);
            return { shop, form, answer: await pushed(shop, without(shortId(queued(shop, form), `local-${round}`), ...fields)) };
          })));
          await assertBothSaved(sales);
        }
      });
    }
  });
}
