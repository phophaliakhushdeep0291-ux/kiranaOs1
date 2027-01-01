import test, { after, afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { createBillCopies } from "./bill-copies.js";
import { unique } from "./factories.js";
import { resolveOperationalLocation } from "../../src/modules/stores/location-context.service.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// A sync event that has been "processing" for two minutes can be taken over by another attempt.
// The first attempt may only have been slow. It used to end the event by its id alone, so it
// could turn a saved sale into a failed one, open a review for a change that was saved, or point
// a till's id at another record.
//
// Only the attempt that holds the event may end it now. One that lost it answers with what the
// other one left.
//
// No test sleeps: an attempt is stopped at a chosen database call, and its age is written into
// the row. Every test goes through the routes the till uses.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("sync worker fence tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { db } = ctx;
  const { PrismaClient } = await import("../../src/db.js");
  const onSqlite = isSqliteTestDatabaseUrl(TEST_DATABASE_URL);
  const { PIN, envelope, localId, openShop, sale, queued, everything } = createBillCopies(ctx);

  /** Called for every database call of the server. The first call that fits a hold waits there. */
  let holds = [];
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
  /** It has the event, and looks up the bill or the customer the event is about. */
  const BEFORE_ITS_WORK = ({ model, action }) => ["Bill", "Customer"].includes(model) && action.startsWith("find");
  /** What the event does to the shop is saved. That it is done is not. */
  const WORK_DONE = ({ model, action }) => (model === "SyncIdMapping" && action === "upsert") || (model === "OfflineSyncEvent" && action === "update");
  const LOST_CONNECTION = () => new Error("Server has closed the connection.");

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));
  afterEach(() => {
    for (const hold of holds) hold.release();
    holds = [];
  });

  const where = (shop, event) => ({ shopId_eventId: { shopId: shop.id, eventId: event.eventId } });
  const rowOf = (shop, event) => db.offlineSyncEvent.findUniqueOrThrow({ where: where(shop, event) });
  const setRow = (shop, event, data) => db.offlineSyncEvent.update({ where: where(shop, event), data });
  const threeMinutesAgo = () => new Date(Date.now() - 3 * 60_000);

  /** Sends the events and stops that attempt at the first call that fits. */
  async function stopped(request, at) {
    const hold = holdAt(at);
    const answer = request();
    await Promise.race([hold.arrived, answer.then((value) => { throw new Error(`it ended without being stopped: ${JSON.stringify(value).slice(0, 400)}`); })]);
    return { ...hold, answer, resume: () => { hold.release(); return answer; }, breakDown: (error = LOST_CONNECTION()) => { hold.fail(error); return answer; } };
  }
  /** The same, and the event then looks as it does when the attempt has been away for three minutes. */
  async function delayed(shop, events, point) {
    const attempt = await stopped(() => shop.push(...events), point);
    await setRow(shop, events[0], { updatedAt: threeMinutesAgo() });
    return attempt;
  }
  const pushOne = async (shop, event) => (await shop.push(event)).results[0];
  const verdict = ({ status, success, code }) => ({ status, success, code: code ?? null });
  const SAVED = { status: "synced", success: true, code: null };
  const SAVED_BY_THE_OTHER = { status: "duplicate", success: true, code: "ALREADY_SYNCED" };
  const COME_BACK_LATER = { status: "failed", success: false, code: "SYNC_EVENT_IN_PROGRESS" };

  /** All that ending an event writes. What the event did to the shop is `everything`. */
  async function records(shop) {
    const query = { where: { shopId: shop.id }, orderBy: { id: "asc" } };
    return {
      events: await db.offlineSyncEvent.findMany(query),
      reviews: await db.syncConflict.findMany(query),
      mappings: await db.syncIdMapping.findMany(query),
      audits: await db.auditLog.findMany({ ...query, where: { shopId: shop.id, action: { in: ["OFFLINE_SYNC_CONFLICT", "SYNC_CONFLICT_REPLAYED"] } } }),
    };
  }
  const saleOf = (shop) => queued(shop, sale(shop));
  const newCustomer = (name = "Asha") => {
    const id = localId("customer");
    return envelope("CREATE_CUSTOMER", "customer", id, { localCustomerId: id, customer: { name } });
  };
  /** An edit on a till that had the customer as it is now. */
  async function customerEdit(shop, name = "Meena Devi") {
    const { updatedAt } = await db.customer.findUniqueOrThrow({ where: { id: shop.customer.server } });
    return envelope("UPDATE_CUSTOMER", "customer", shop.customer.local, { localCustomerId: shop.customer.local, baseUpdatedAt: updatedAt.toISOString(), customer: { name } });
  }
  async function assertOneSale(shop, event, billId) {
    const { bills, products } = await everything(shop);
    assert.deepEqual(bills.map((bill) => [bill.id, bill.idempotencyKey]), [[billId, event.payload.idempotencyKey]], "one sale, one bill");
    assert.equal(products.find((product) => product.id === shop.product.server).stockBaseQty, 48, "and its stock moved once");
  }

  describe("an attempt that comes back after another one saved the event", () => {
    for (const [when, point] of [["before it did its work", BEFORE_ITS_WORK], ["with its work done", WORK_DONE]]) {
      test(`a sale, delayed ${when}: a lost connection does not make it a failed sale`, async () => {
        const shop = await openShop();
        const event = saleOf(shop);
        const late = await delayed(shop, [event], point);
        const winner = await pushOne(shop, event);
        assert.deepEqual(verdict(winner), SAVED);
        const before = await records(shop);

        const [answer] = (await late.breakDown()).results;

        assert.deepEqual(await records(shop), before, "the event, its ids and its reviews are as the other one left them");
        assert.deepEqual([verdict(answer), answer.serverId], [SAVED_BY_THE_OTHER, winner.serverId]);
        await assertOneSale(shop, event, winner.serverId);
        assert.deepEqual(verdict(await pushOne(shop, event)), SAVED_BY_THE_OTHER, "and it stays saved");
      });

      test(`a sale, delayed ${when}: it ends well too`, async () => {
        const shop = await openShop();
        const event = saleOf(shop);
        const late = await delayed(shop, [event], point);
        const winner = await pushOne(shop, event);
        const before = await records(shop);

        const { results: [answer], idMappings } = await late.resume();

        assert.deepEqual(await records(shop), before);
        assert.deepEqual([verdict(answer), answer.serverId], [SAVED_BY_THE_OTHER, winner.serverId]);
        assert.deepEqual(idMappings.bills, { [event.entity_id]: winner.serverId }, "the till still learns the bill's id");
        await assertOneSale(shop, event, winner.serverId);
      });
    }

    test("an edit: it does not open a review against the edit that was saved", async () => {
      const shop = await openShop();
      const event = await customerEdit(shop);
      const late = await delayed(shop, [event], BEFORE_ITS_WORK);
      const winner = await pushOne(shop, event);
      assert.deepEqual(verdict(winner), SAVED);
      const before = await records(shop);
      assert.deepEqual([before.reviews, before.audits], [[], []]);

      // It now finds the customer changed since the till read it: by its own event.
      const [answer] = (await late.resume()).results;

      assert.deepEqual(await records(shop), before, "no review, no audit entry, and the event is still saved");
      assert.deepEqual([verdict(answer), answer.serverId], [SAVED_BY_THE_OTHER, winner.serverId]);
      assert.equal((await db.customer.findUniqueOrThrow({ where: { id: shop.customer.server } })).name, "Meena Devi");
    });

    test("a new customer: the till's id keeps the customer the other one saved", async () => {
      const shop = await openShop();
      const event = newCustomer();
      const late = await delayed(shop, [event], WORK_DONE);
      const winner = await pushOne(shop, event);
      const before = await records(shop);

      const { results: [answer], idMappings } = await late.resume();

      assert.deepEqual(await records(shop), before);
      assert.equal(before.mappings.find((row) => row.localId === event.entity_id).serverId, winner.serverId);
      assert.deepEqual([verdict(answer), answer.serverId], [SAVED_BY_THE_OTHER, winner.serverId]);
      assert.deepEqual(idMappings.customers, { [event.entity_id]: winner.serverId }, "its own result is not passed off as the event's");
    });

    test("the rest of its push uses the ids the other one saved", async () => {
      const shop = await openShop();
      const event = newCustomer();
      const next = queued(shop, sale(shop, (form) => { form.customer = { local: event.entity_id, server: null }; }));
      const late = await delayed(shop, [event, next], WORK_DONE);
      const winner = await pushOne(shop, event);

      const { results } = await late.resume();

      assert.deepEqual(results.map(verdict), [SAVED_BY_THE_OTHER, SAVED]);
      assert.equal((await db.bill.findUniqueOrThrow({ where: { id: results[1].serverId } })).customerId, winner.serverId);
    });
  });

  describe("an attempt that comes back after another one ended differently", () => {
    test("a review the owner has closed is not written again", async () => {
      const shop = await openShop();
      const event = await customerEdit(shop);
      await db.customer.update({ where: { id: shop.customer.server }, data: { name: "Someone changed it first" } });
      const late = await delayed(shop, [event], BEFORE_ITS_WORK);
      const winner = await pushOne(shop, event);
      assert.deepEqual(verdict(winner), { status: "conflict", success: false, code: "SYNC_CUSTOMER_VERSION_CONFLICT" });
      const closed = await ctx.post("/api/sync/resolve-conflict", { conflict_id: winner.result.conflict_id, resolution: "dismiss" }, { ...shop.options, ownerPin: PIN });
      assert.equal(closed.status, 200, closed.text);
      const before = await records(shop);
      assert.deepEqual([before.reviews.length, before.audits.length], [1, 1]);

      const [answer] = (await late.resume()).results;

      assert.deepEqual(await records(shop), before);
      assert.deepEqual([verdict(answer), answer.result.retryable, answer.result.conflict_id], [verdict(winner), false, winner.result.conflict_id]);
    });

    for (const [how, end] of [["ends well", "resume"], ["loses its connection", "breakDown"]]) {
      test(`the other one is still at work: a late attempt that ${how} leaves the event to it`, async () => {
        const shop = await openShop();
        const event = saleOf(shop);
        const late = await delayed(shop, [event], WORK_DONE);
        const second = await stopped(() => shop.push(event), BEFORE_ITS_WORK);
        const before = await records(shop);
        assert.deepEqual([before.events.at(-1).status, before.events.at(-1).attempts], ["processing", 2]);

        const { results: [answer], idMappings } = await late[end]();

        assert.deepEqual(await records(shop), before);
        assert.deepEqual([verdict(answer), answer.result.retryable, idMappings.bills], [COME_BACK_LATER, true, {}]);
        const [winner] = (await second.resume()).results;
        assert.deepEqual(verdict(winner), SAVED);
        assert.deepEqual([(await rowOf(shop, event)).status, (await rowOf(shop, event)).attempts], ["synced", 2]);
        await assertOneSale(shop, event, winner.serverId);
      });
    }

    test("the other one failed: the event stays open for the next send, which finds the sale", async () => {
      const shop = await openShop();
      const event = saleOf(shop);
      const late = await delayed(shop, [event], WORK_DONE);
      const second = await stopped(() => shop.push(event), BEFORE_ITS_WORK);
      const [failure] = (await second.breakDown()).results;
      assert.deepEqual([failure.status, failure.result.retryable], ["failed", true]);
      const before = await records(shop);

      const [answer] = (await late.resume()).results;

      assert.deepEqual(await records(shop), before);
      assert.deepEqual([verdict(answer), answer.result.retryable], [COME_BACK_LATER, true]);
      const again = await pushOne(shop, event);
      assert.deepEqual([verdict(again), (await rowOf(shop, event)).attempts], [SAVED, 3]);
      await assertOneSale(shop, event, again.serverId);
    });

    test("nobody took it over: a slow attempt still ends its own event", async () => {
      const shop = await openShop();
      const event = saleOf(shop);
      const slow = await delayed(shop, [event], WORK_DONE);
      const [answer] = (await slow.resume()).results;
      assert.deepEqual([verdict(answer), (await rowOf(shop, event)).status], [SAVED, "synced"]);
      await assertOneSale(shop, event, answer.serverId);
    });
  });

  describe("the database refuses the end of an event", () => {
    /** The next write that would give an event this status, or a review, is refused: at once, or by COMMIT. */
    async function refusing(table, status, atCommit, work) {
      const condition = status ? `NEW."status" = '${status}'` : "TRUE";
      const event = table === "OfflineSyncEvent" ? "UPDATE" : "INSERT";
      if (onSqlite) {
        await db.$executeRawUnsafe(`CREATE TRIGGER fence_refusal BEFORE ${event} ON "${table}" WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`);
      } else {
        await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION fence_refusal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
        await db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER fence_refusal AFTER ${event} ON "${table}" DEFERRABLE INITIALLY ${atCommit ? "DEFERRED" : "IMMEDIATE"} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION fence_refusal()`);
      }
      try {
        return await work();
      } finally {
        await db.$executeRawUnsafe(onSqlite ? "DROP TRIGGER fence_refusal" : `DROP TRIGGER fence_refusal ON "${table}"`);
      }
    }

    for (const atCommit of onSqlite ? [false] : [false, true]) {
      const name = atCommit ? "by its COMMIT" : "at once";
      test(`a sale that is saved but cannot be marked so, refused ${name}, is found by the next send`, async () => {
        const shop = await openShop();
        const event = saleOf(shop);
        const answer = await refusing("OfflineSyncEvent", "synced", atCommit, () => pushOne(shop, event));
        assert.deepEqual([answer.success, answer.result.retryable, (await rowOf(shop, event)).status], [false, true, "failed"], JSON.stringify(answer));
        const again = await pushOne(shop, event);
        assert.deepEqual(verdict(again), SAVED);
        await assertOneSale(shop, event, again.serverId);
        assert.equal((await db.syncIdMapping.findFirstOrThrow({ where: { shopId: shop.id, localId: event.entity_id } })).serverId, again.serverId);
      });

      test(`a review that cannot be saved, refused ${name}, does not leave the event parked without one`, async () => {
        const shop = await openShop();
        const event = await customerEdit(shop);
        await db.customer.update({ where: { id: shop.customer.server }, data: { name: "Someone changed it first" } });
        const refused = await refusing("SyncConflict", null, atCommit, () => ctx.post("/api/sync/push", { events: [event] }, shop.options));
        assert.notEqual(refused.body?.data?.results?.[0]?.status, "conflict", "the till is not told to stop sending it");
        assert.notEqual((await rowOf(shop, event)).status, "conflict");
        await setRow(shop, event, { updatedAt: threeMinutesAgo() });
        const again = await pushOne(shop, event);
        assert.equal(again.status, "conflict");
        const { events, reviews } = await records(shop);
        assert.deepEqual([events.at(-1).status, reviews.map((row) => [row.id, row.status])], ["conflict", [[again.result.conflict_id, "open"]]]);
      });
    }
  });

  describe("recovering a stored table bill", () => {
    const MESSAGE = "Include every guest order line before settling the table.";
    const REPLAYED = "replayed_after_validation_fix";
    const RECOVERY_CLAIM = ({ model, action, args }) => model === "OfflineSyncEvent" && ["update", "updateMany"].includes(action) && Boolean(args.data?.attempts);
    const REPLAY_DONE = ({ model, action, args }) => model === "AuditLog" && action === "create" && args.data?.action === "SYNC_COMPLETED";

    /** A table's bill that an older server refused, because one line had lost its order's ids. */
    async function openTable() {
      const shop = await openShop();
      await db.shop.update({ where: { id: shop.id }, data: { settingsJson: JSON.stringify({ customerOrdering: { enabled: true }, businessProfile: { businessType: "restaurant" } }) } });
      const location = await resolveOperationalLocation(shop.id);
      const table = await db.restaurantTable.create({ data: { shopId: shop.id, code: "t1", name: "T1" } });
      const line = (qty) => ({ productId: shop.product.server, name: "Dosa", price: 500, qty, unit: "piece" });
      const order = await db.customerOrder.create({ data: {
        shopId: shop.id, locationId: location.id, customerName: "T1", customerMobile: "", tableId: table.id, tableName: "T1",
        fulfillmentType: "dine_in", status: "accepted", fulfillmentStatus: "preparing", estimatedTotal: 1500, itemsJson: JSON.stringify([line(1), line(2)]),
      } });
      const id = unique("table-bill");
      const item = (quantity) => ({ productId: shop.product.server, name: "Dosa", quantity, enteredUnit: "piece", ratePerRateUnit: 500, gstRate: 0, lineDiscount: 0 });
      const event = envelope("CREATE_BILL", "bill", id, {
        clientBillId: id, idempotencyKey: id, billType: "normal_sale", gstMode: "none", customerName: "T1", discount: 0, locationId: location.id,
        items: [{ ...item(1), guestOrderId: order.id, guestOrderLineId: `${order.id}-0` }, item(2)],
        payments: [{ mode: "cash", amount: 1500 }],
      });
      const table_ = { ...shop, event };
      table_.review = () => db.syncConflict.create({ data: { shopId: shop.id, sourceEventId: event.eventId, entityType: "bill", entityId: id, reasonCode: "CONFLICT", message: MESSAGE, localSnapshotJson: JSON.stringify(event) } });
      table_.refuse = async (attempts = 1) => {
        const data = { status: "conflict", attempts, error: MESSAGE, resultJson: JSON.stringify({ code: "CONFLICT", retryable: false }) };
        await db.offlineSyncEvent.upsert({ where: where(shop, event), create: { shopId: shop.id, eventId: event.eventId, type: event.type, requestJson: JSON.stringify(event), ...data }, update: data });
        return table_.review();
      };
      table_.recover = async () => {
        const answer = await ctx.post("/api/sync/retry", { op_ids: [event.eventId] }, shop.options);
        assert.equal(answer.status, 200, answer.text);
        return answer.body.data.recovery.results[0];
      };
      return table_;
    }
    async function assertRecoveredOnce(shop) {
      const row = await rowOf(shop, shop.event);
      const [bill, ...others] = await db.bill.findMany({ where: { shopId: shop.id } });
      assert.deepEqual([others.length, row.status, JSON.parse(row.resultJson).billId], [0, "synced", bill.id], "one bill, and the event names it");
      const { reviews, audits } = await records(shop);
      assert.deepEqual(reviews.map(({ sourceEventId, status, resolution }) => [sourceEventId, status, resolution]), [[shop.event.eventId, "resolved", REPLAYED]]);
      assert.deepEqual(audits.map(({ action }) => action), ["SYNC_CONFLICT_REPLAYED"], "recovered once, and written down once");
      assert.equal(reviews[0].version, 2, "the review was closed once");
    }

    test("one recovery works as before, and the next finds it done", async () => {
      const shop = await openTable();
      await shop.refuse();
      assert.equal((await shop.recover()).status, "replayed");
      await assertRecoveredOnce(shop);
      assert.equal((await shop.recover()).status, "already_recovered");
    });

    test("two at once: the one that comes second to the event does not run it again", async () => {
      const shop = await openTable();
      await shop.refuse();
      const late = await stopped(shop.recover, RECOVERY_CLAIM);
      assert.equal((await shop.recover()).status, "replayed");
      const before = await records(shop);

      const answer = await late.resume();

      assert.deepEqual(await records(shop), before);
      assert.equal(answer.status, "already_recovered");
      await assertRecoveredOnce(shop);
    });

    test("a delayed one does not write over the one that replaced it", async () => {
      const shop = await openTable();
      await shop.refuse();
      const late = await stopped(shop.recover, REPLAY_DONE);
      assert.equal((await shop.recover()).status, "replayed");
      const before = await records(shop);

      const answer = await late.resume();

      assert.deepEqual(await records(shop), before);
      assert.equal(answer.status, "already_recovered");
      await assertRecoveredOnce(shop);
    });

    test("beside a delayed attempt at the event itself", async () => {
      const shop = await openTable();
      const late = await delayed(shop, [shop.event], BEFORE_ITS_WORK);
      await shop.refuse(2);
      assert.equal((await shop.recover()).status, "replayed");
      const before = await records(shop);

      const [answer] = (await late.breakDown()).results;

      assert.deepEqual(await records(shop), before);
      assert.deepEqual(verdict(answer), SAVED_BY_THE_OTHER);
      await assertRecoveredOnce(shop);
    });

    test("an attempt at work is not disturbed, and an abandoned one can be recovered", async () => {
      const shop = await openTable();
      // An older server saved the review and stopped before it parked the event.
      const working = await stopped(() => shop.push(shop.event), BEFORE_ITS_WORK);
      await shop.review();
      const before = await records(shop);
      const answer = await shop.recover();
      assert.deepEqual([answer.status, answer.code], ["skipped", "SYNC_EVENT_IN_PROGRESS"]);
      assert.deepEqual(await records(shop), before);

      await setRow(shop, shop.event, { updatedAt: threeMinutesAgo() });
      assert.equal((await shop.recover()).status, "replayed");
      const recovered = await records(shop);
      const [late] = (await working.breakDown()).results;
      assert.deepEqual(await records(shop), recovered);
      assert.deepEqual(verdict(late), SAVED_BY_THE_OTHER);
      await assertRecoveredOnce(shop);
    });
  });

  describe("at the same moment, on PostgreSQL", { skip: onSqlite && "needs PostgreSQL: SQLite runs one writer at a time" }, () => {
    /**
     * A client with one connection of its own, so the lock and the watcher take none from the server.
     * Its pool is sized by the machine's processors. GitHub's has five, and four sends queue here.
     */
    function connect(name) {
      const url = new URL(TEST_DATABASE_URL);
      url.searchParams.set("connection_limit", "1");
      url.searchParams.set("application_name", name);
      return new PrismaClient({ datasources: { db: { url: url.toString() } }, log: [] });
    }
    // Both connect on first use, so the SQLite run opens neither.
    const locker = onSqlite ? null : connect("worker_fence_locker");
    const observer = onSqlite ? null : connect("worker_fence_observer");
    after(async () => {
      await locker?.$disconnect();
      await observer?.$disconnect();
    });

    /** Locks the event's row, starts the work, waits until `count` sessions queue for that row, then does `change` and lets go. */
    async function whileLocked(shop, event, start, count, change = async () => {}) {
      let work;
      await locker.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "OfflineSyncEvent" WHERE "shopId" = ${shop.id} AND "eventId" = ${event.eventId} FOR UPDATE`;
        work = start();
        work.catch(() => {});
        const deadline = Date.now() + 15_000;
        for (let waiting = []; waiting.length < count;) {
          assert.ok(Date.now() < deadline, `${waiting.length} of ${count} are waiting for the event`);
          // Not through `tx`: PostgreSQL shows one transaction the same activity throughout.
          waiting = await observer.$queryRaw`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%UPDATE "public"."OfflineSyncEvent"%'`;
        }
        await change(tx);
      }, { timeout: 20_000 });
      return work;
    }

    for (const [name, row] of [["an abandoned event", { status: "processing" }], ["a failed event", { status: "failed", error: "Server has closed the connection." }]]) {
      test(`four sends pick up ${name}: one gets it`, async () => {
        const shop = await openShop();
        const event = saleOf(shop);
        const first = await stopped(() => shop.push(event), BEFORE_ITS_WORK);
        await setRow(shop, event, { ...row, updatedAt: threeMinutesAgo() });

        const answers = await whileLocked(shop, event, () => Promise.all([1, 2, 3, 4].map(() => pushOne(shop, event))), 4);

        const saved = answers.filter(({ status }) => status === "synced");
        assert.equal(saved.length, 1, JSON.stringify(answers.map(verdict)));
        assert.deepEqual(answers.filter((answer) => answer !== saved[0]).map(verdict), [COME_BACK_LATER, COME_BACK_LATER, COME_BACK_LATER]);
        assert.deepEqual([(await rowOf(shop, event)).status, (await rowOf(shop, event)).attempts], ["synced", 2]);
        const before = await records(shop);
        await first.breakDown();
        assert.deepEqual(await records(shop), before);
        await assertOneSale(shop, event, saved[0].serverId);
      });
    }

    const endings = {
      "its success": { event: saleOf, point: WORK_DONE, end: "resume" },
      "its failure": { event: saleOf, point: WORK_DONE, end: "breakDown" },
      "its review": {
        event: async (shop) => {
          const event = await customerEdit(shop);
          await db.customer.update({ where: { id: shop.customer.server }, data: { name: "Someone changed it first" } });
          return event;
        },
        point: BEFORE_ITS_WORK,
        end: "resume",
      },
    };
    for (const [name, { event: make, point, end }] of Object.entries(endings)) {
      test(`the event is taken over while ${name} waits to be written`, async () => {
        const shop = await openShop();
        const event = await make(shop);
        const late = await stopped(() => shop.push(event), point);
        const before = await records(shop);

        const { results: [answer] } = await whileLocked(shop, event, () => late[end](), 1, (tx) => tx.offlineSyncEvent.update({
          where: where(shop, event), data: { attempts: { increment: 1 }, updatedAt: before.events.at(-1).updatedAt },
        }));

        const now = await records(shop);
        assert.deepEqual([now.events.at(-1).status, now.events.at(-1).attempts, now.events.at(-1).resultJson], ["processing", 2, null]);
        assert.deepEqual([now.reviews, now.mappings, now.audits], [before.reviews, before.mappings, before.audits]);
        assert.deepEqual([verdict(answer), answer.result.retryable], [COME_BACK_LATER, true]);
      });
    }

    test("two recoveries of one stored table bill: one runs", async () => {
      // Covered step by step above. Here both requests really queue for the event.
      const shop = await openShop();
      const id = unique("table-bill");
      const event = envelope("CREATE_BILL", "bill", id, { clientBillId: id, items: [{ guestOrderId: "o", guestOrderLineId: "o-0" }, { name: "Dosa" }] });
      const message = "Include every guest order line before settling the table.";
      await db.offlineSyncEvent.create({ data: { shopId: shop.id, eventId: event.eventId, type: event.type, status: "conflict", attempts: 1, error: message, requestJson: JSON.stringify(event) } });
      await db.syncConflict.create({ data: { shopId: shop.id, sourceEventId: event.eventId, entityType: "bill", entityId: id, reasonCode: "CONFLICT", message, localSnapshotJson: "{}" } });
      const recover = async () => (await ctx.post("/api/sync/retry", { op_ids: [event.eventId] }, shop.options)).body.data.recovery.results[0];

      const answers = await whileLocked(shop, event, () => Promise.all([recover(), recover()]), 2);

      assert.deepEqual(answers.map(({ status }) => status).sort(), ["failed", "skipped"], "the bill itself is not a real one, so the one that ran could not save it");
      assert.equal(await db.offlineSyncEvent.count({ where: { shopId: shop.id, eventId: { startsWith: `${event.eventId}:recovery:` } } }), 1);
      assert.equal((await rowOf(shop, event)).attempts, 2);
    });
  });
}
