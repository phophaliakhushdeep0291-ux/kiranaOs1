/**
 * Does `db.$transaction(async tx => …)` tell the truth about its COMMIT?
 *
 * Prisma 5.14 resolved it when COMMIT failed, so a sale that was never saved was
 * answered as saved and the till dropped its only copy. See src/lib/commit-outcome.js.
 *
 * Every failure here is a real one. A temporary trigger runs inside COMMIT and
 * raises an error, waits on a lock this test holds, or marks the reply. It stays
 * inside COMMIT even when a transaction ends with SET CONSTRAINTS ALL IMMEDIATE.
 * The app reaches PostgreSQL through a relay in this file, which can lose the
 * reply to a COMMIT that succeeded. Nothing sleeps for a guessed time.
 */
import test, { after, afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createIntegrationContext, resetDatabase, assertSuccess, TEST_DATABASE_URL } from "./setup.js";
import { activateDeviceViaApi, billPayload, createCustomer, createProduct, createTenant, login, unique } from "./factories.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";
import { classifySyncError } from "../../src/utils/syncRules.js";

const PROBE = "commit_outcome_probe";
const LOST_REPLY = "commit_outcome_lose_this_reply";
const HOLD_KEY = 1_800_000_000 + process.pid;

if (isSqliteTestDatabaseUrl(TEST_DATABASE_URL)) {
  test("commit outcome tests", {
    skip: "SQLite has no deferred triggers and no connection to lose, so its COMMIT cannot be made to fail this way; PostgreSQL proves this in CI.",
  }, () => {});
} else {
  const relay = await startRelay(new URL(TEST_DATABASE_URL));
  const relayed = new URL(TEST_DATABASE_URL);
  relayed.hostname = "127.0.0.1";
  relayed.port = String(relay.port);
  // db.js reads this when the context first imports it.
  process.env.DATABASE_URL = relayed.toString();

  const ctx = await createIntegrationContext();
  const { default: db, Prisma, PrismaClient } = await import("../../src/db.js");
  const { confirmInteractiveCommits } = await import("../../src/lib/commit-outcome.js");
  const { isWriteConflict, serializableTransaction } = await import("../../src/lib/transactions.js");

  // Its own direct connection: it must see the truth while the app's is broken.
  const direct = new URL(TEST_DATABASE_URL);
  direct.searchParams.set("connection_limit", "1");
  const observer = new PrismaClient({ datasources: { db: { url: direct.toString() } }, log: [] });

  let probedTable = null;

  beforeEach(async () => resetDatabase(ctx.db));
  afterEach(async () => {
    relay.restore();
    await releaseCommits();
    await disarm();
    // A test that broke connections leaves dead ones in the app's pool.
    await db.$disconnect();
  });
  after(async () => {
    for (const name of [PROBE, `${PROBE}_queue`]) await observer.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${name}"() CASCADE`);
    await observer.$executeRawUnsafe(`DROP TABLE IF EXISTS "${PROBE}"`);
    await observer.$disconnect();
    await ctx.close();
    await relay.close();
  });

  // ── Making COMMIT fail ────────────────────────────────────────────────────

  /**
   * `action` runs inside the COMMIT of any transaction that writes to `table`.
   *
   * Two steps, because SET CONSTRAINTS ALL IMMEDIATE fires deferred triggers in a
   * statement before COMMIT. The first trigger then only queues the action, on a
   * constraint it defers again, and that one is left for COMMIT itself.
   */
  async function duringCommit(table, action) {
    await disarm();
    await observer.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "${PROBE}" (action text NOT NULL)`);
    await observer.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION "${PROBE}"() RETURNS trigger AS $probe$
      BEGIN
        IF NEW.action = 'wait' THEN PERFORM pg_advisory_xact_lock(${HOLD_KEY});
        ELSIF NEW.action = 'lose reply' THEN RAISE NOTICE '${LOST_REPLY}';
        ELSE RAISE EXCEPTION 'forced COMMIT failure' USING ERRCODE = NEW.action;
        END IF;
        RETURN NULL;
      END;
      $probe$ LANGUAGE plpgsql`);
    await observer.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION "${PROBE}_queue"() RETURNS trigger AS $probe$
      BEGIN
        SET CONSTRAINTS "${PROBE}_in_commit" DEFERRED;
        INSERT INTO "${PROBE}" VALUES (TG_ARGV[0]);
        RETURN NULL;
      END;
      $probe$ LANGUAGE plpgsql`);
    await observer.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${PROBE}_in_commit" ON "${PROBE}"`);
    await observer.$executeRawUnsafe(`
      CREATE CONSTRAINT TRIGGER "${PROBE}_in_commit" AFTER INSERT ON "${PROBE}"
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "${PROBE}"()`);
    await observer.$executeRawUnsafe(`
      CREATE CONSTRAINT TRIGGER "${PROBE}" AFTER INSERT OR UPDATE ON "${table}"
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "${PROBE}_queue"('${action}')`);
    probedTable = table;
  }

  async function disarm() {
    if (probedTable) await observer.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${PROBE}" ON "${probedTable}"`);
    probedTable = null;
  }

  const releaseCommits = () => observer.$queryRaw`SELECT pg_advisory_unlock_all()::text AS released`;

  /** Starts `work`, returns once its COMMIT is seen waiting, and holds it there. */
  async function holdCommit(table, work) {
    await duringCommit(table, "wait");
    await observer.$queryRawUnsafe(`SELECT pg_advisory_lock(${HOLD_KEY})::text AS held`);
    let finished = false;
    const result = work().finally(() => { finished = true; });
    result.catch(() => { /* reported by whoever awaits it */ });
    for (const deadline = Date.now() + 10_000; ;) {
      const [waiting] = await observer.$queryRaw`
        SELECT pid FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND objid::bigint = ${HOLD_KEY}
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      if (waiting) return { pid: waiting.pid, result };
      if (finished || Date.now() > deadline) throw new Error("the transaction never waited inside COMMIT");
      await delay(5);
    }
  }

  // ── What was saved ────────────────────────────────────────────────────────

  async function supplierNamed(name) {
    const { shop } = await createTenant(ctx.db);
    return ctx.db.supplier.create({ data: { shopId: shop.id, name } });
  }
  const savedName = async (supplier) => (await observer.supplier.findUniqueOrThrow({ where: { id: supplier.id } })).name;
  const rename = (supplier) => async (tx) => {
    await tx.supplier.update({ where: { id: supplier.id }, data: { name: "after" } });
    return "saved";
  };

  const notSaved = (error) => {
    assert.equal(error.code, "COMMIT_NOT_SAVED", error.stack);
    assert.equal(classifySyncError(error).retryable, true, "the till must keep the change and send it again");
    return true;
  };

  const runners = {
    "db.$transaction": (work, options) => db.$transaction(work, options),
    serializableTransaction: (work, options) => serializableTransaction(work, options),
  };

  for (const [name, run] of Object.entries(runners)) {
    describe(`${name}: a COMMIT that saved nothing is an error`, () => {
      for (const [sqlstate, meaning] of [["23514", "a refused constraint"], ["40P01", "a deadlock"], ["53100", "a full disk"]]) {
        test(`${meaning} (${sqlstate})`, async () => {
          const supplier = await supplierNamed("before");
          await duringCommit("Supplier", sqlstate);
          await assert.rejects(run(rename(supplier)), notSaved);
          assert.equal(await savedName(supplier), "before");
        });
      }

      test("the connection closed during COMMIT", async () => {
        const supplier = await supplierNamed("before");
        const held = await holdCommit("Supplier", () => run(rename(supplier)));
        await observer.$queryRaw`SELECT pg_terminate_backend(${held.pid}::int)`;
        await assert.rejects(held.result, notSaved);
        await releaseCommits();
        assert.equal(await savedName(supplier), "before");
      });

      test("a database error the callback swallowed, which turns COMMIT into a rollback", async () => {
        const supplier = await supplierNamed("before");
        await assert.rejects(run(async (tx) => {
          await rename(supplier)(tx);
          await tx.supplier.create({ data: { id: supplier.id, shopId: supplier.shopId, name: "duplicate id" } }).catch(() => null);
          return "saved";
        }), (error) => classifySyncError(error).retryable === true);
        assert.equal(await savedName(supplier), "before");
      });
    });
  }

  describe("a COMMIT whose reply was lost", () => {
    test("is a success when PostgreSQL did save it", async () => {
      const supplier = await supplierNamed("before");
      await duringCommit("Supplier", "lose reply");
      assert.equal(await db.$transaction(rename(supplier)), "saved");
      assert.equal(relay.repliesLost, 1, "the reply really was lost");
      assert.equal(await savedName(supplier), "after");
    });

    test("waits for a COMMIT PostgreSQL is still working on", async () => {
      const supplier = await supplierNamed("before");
      const held = await holdCommit("Supplier", () => db.$transaction(rename(supplier)));
      const askedAgain = relay.nextConnection();
      relay.cutConnections();
      await Promise.race([askedAgain, held.result]);
      await releaseCommits();
      assert.equal(await held.result, "saved");
      assert.equal(await savedName(supplier), "after");
    });

    test("is an error to retry when the database cannot be asked", async () => {
      const supplier = await supplierNamed("before");
      await duringCommit("Supplier", "lose reply");
      relay.goOfflineWithNextLostReply();
      await assert.rejects(db.$transaction(rename(supplier)), (error) => {
        assert.equal(error.code, "COMMIT_OUTCOME_UNKNOWN", error.stack);
        assert.equal(error.statusCode, 503);
        assert.equal(classifySyncError(error).retryable, true);
        return true;
      });
      assert.equal(await savedName(supplier), "after", "it was saved, which is why a retry must not save it twice");
    });
  });

  test("a BEGIN that failed never runs the callback without a transaction", async () => {
    const supplier = await supplierNamed("before");
    // The one simulated failure in this file: the engine's answer to a refused BEGIN.
    const library = db._engine.engine;
    const { startTransaction } = library;
    library.startTransaction = async () => JSON.stringify({ is_panic: false, message: "FATAL: simulated", backtrace: null });
    try {
      await assert.rejects(db.$transaction(rename(supplier)), /FATAL: simulated/);
    } finally {
      library.startTransaction = startTransaction;
    }
    assert.equal(await savedName(supplier), "before");
  });

  test("an error in a statement another layer adds before COMMIT is not taken for a failed COMMIT", async () => {
    const supplier = await supplierNamed("before");
    const layered = new PrismaClient({ log: [] });
    const runTransaction = layered.$transaction.bind(layered);
    layered.$transaction = (work, options) => runTransaction(async (tx) => {
      const value = await work(tx);
      await tx.$executeRawUnsafe("DO $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$");
      return value;
    }, options);
    confirmInteractiveCommits(layered, Prisma);
    try {
      let attempts = 0;
      await assert.rejects(serializableTransaction((tx) => { attempts += 1; return rename(supplier)(tx); }, { client: layered }), isWriteConflict);
      assert.equal(attempts, 3, "a write conflict is retried, whichever statement met it");
      assert.equal(await savedName(supplier), "before");
    } finally {
      await layered.$disconnect();
    }
  });

  describe("what already worked is unchanged", () => {
    test("a serialization failure at COMMIT is still a write conflict, and still retried", async () => {
      const supplier = await supplierNamed("before");
      await duringCommit("Supplier", "40001");
      await assert.rejects(db.$transaction(rename(supplier)), { code: "P2034" });
      let attempts = 0;
      await assert.rejects(serializableTransaction(async (tx) => {
        attempts += 1;
        return rename(supplier)(tx);
      }), { code: "P2034" });
      assert.equal(attempts, 3);
      assert.equal(await savedName(supplier), "before");
    });

    test("the callback's own value, error and options pass through", async () => {
      const supplier = await supplierNamed("before");
      const thrown = new Error("the callback refused");
      await assert.rejects(db.$transaction(async (tx) => { await rename(supplier)(tx); throw thrown; }), (error) => error === thrown);
      assert.equal(await savedName(supplier), "before");
      await assert.rejects(db.$transaction(async (tx) => { await delay(60); return rename(supplier)(tx); }, { timeout: 20 }), { code: "P2028" });
      const [{ level }] = await db.$transaction((tx) => tx.$queryRaw`SELECT current_setting('transaction_isolation') AS level`, { isolationLevel: "Serializable" });
      assert.equal(level, "serializable");
      assert.equal(await db.$transaction(rename(supplier)), "saved");
      assert.equal(await savedName(supplier), "after");
      // Services tell a client from a transaction by this property.
      assert.equal(await db.$transaction(async (tx) => typeof tx.$transaction), "undefined");
    });

    test("the batch form still returns its results and still reports a failed COMMIT", async () => {
      const supplier = await supplierNamed("before");
      const batch = () => db.$transaction([db.supplier.update({ where: { id: supplier.id }, data: { name: "after" } }), db.supplier.count()]);
      await duringCommit("Supplier", "23514");
      await assert.rejects(batch());
      await disarm();
      const [updated, count] = await batch();
      assert.equal(updated.name, "after");
      assert.equal(count, 1);
    });
  });

  // ── Through the real routes ───────────────────────────────────────────────

  describe("a till's queued change", () => {
    async function openTill() {
      const tenant = await createTenant(ctx.db, { ownerPin: "1234" });
      const { accessToken: token } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
      const device = await activateDeviceViaApi(ctx, token, { deviceId: unique("till") });
      const auth = { token, headers: { "x-device-id": device.deviceId } };
      const shopId = tenant.shop.id;
      const product = await createProduct(ctx.db, shopId, { stockBaseQty: 50 });
      const customer = await createCustomer(ctx.db, shopId, { udharAmount: 500 });
      const stock = async () => (await observer.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty;

      const changes = {
        sale: {
          table: "Bill",
          event: { type: "CREATE_BILL", payload: { localBillId: unique("local-bill"), bill: billPayload(product, { quantity: 2 }) } },
          effect: async () => ({ rows: await observer.bill.count({ where: { shopId } }), moved: 50 - await stock() }),
          once: { rows: 1, moved: 2 },
        },
        purchase: {
          table: "PurchaseHistory",
          event: { type: "STOCK_PURCHASE", payload: { localMovementId: unique("local-move"), productId: product.id, quantity: 10, enteredUnit: "piece", billAmount: 100, supplierName: "Lost Traders" } },
          effect: async () => ({ rows: await observer.purchaseHistory.count({ where: { shopId } }), moved: await stock() - 50 }),
          once: { rows: 1, moved: 10 },
        },
        expense: {
          table: "Expense",
          event: { type: "CREATE_EXPENSE", payload: { localExpenseId: unique("local-expense"), title: "Tea", amount: 10, category: "other", paymentMode: "cash" } },
          effect: async () => ({ rows: await observer.expense.count({ where: { shopId } }) }),
          once: { rows: 1 },
        },
        "udhar payment": {
          table: "UdharLedger",
          event: { type: "UDHAR_PAYMENT", payload: { localPaymentId: unique("local-payment"), customerId: customer.id, amount: 200, mode: "cash" } },
          effect: async () => ({
            rows: await observer.udharLedger.count({ where: { shopId, type: "payment" } }),
            moved: 500 - (await observer.customer.findUniqueOrThrow({ where: { id: customer.id } })).udharAmount,
          }),
          once: { rows: 1, moved: 200 },
        },
      };

      return {
        shopId,
        auth,
        changes,
        push: (event) => ctx.post("/api/sync/push", { events: [event] }, auth),
        serverRecord: (eventId) => observer.offlineSyncEvent.findUniqueOrThrow({ where: { shopId_eventId: { shopId, eventId } } }),
        idMappings: () => observer.syncIdMapping.count({ where: { shopId } }),
        /** What two minutes do to an event whose first request died with the database. */
        abandonFirstAttempt: (eventId) => observer.offlineSyncEvent.update({
          where: { shopId_eventId: { shopId, eventId } }, data: { updatedAt: new Date(Date.now() - 60 * 60_000) },
        }),
      };
    }
    const nothing = (once) => Object.fromEntries(Object.keys(once).map((key) => [key, 0]));

    /** The event and mapping rows are written after the change's own transaction, so they can make its loss permanent. */
    async function assertRefusedThenSavedOnce(till, kind, event, response) {
      const { effect, once } = till.changes[kind];
      const [refused] = assertSuccess(response).results;
      assert.deepEqual(await effect(), nothing(once), "COMMIT failed, so nothing was saved");
      assert.equal(refused.success, false, `the server answered "${refused.status}" for a ${kind} it did not save`);
      assert.equal(refused.status, "failed");
      assert.equal(refused.result.retryable, true);
      assert.equal((await till.serverRecord(event.eventId)).status, "failed");
      assert.equal(await till.idMappings(), 0, "no server id for something that does not exist");

      await disarm();
      const [accepted] = assertSuccess(await till.push(event)).results;
      assert.equal(accepted.status, "synced", JSON.stringify(accepted));
      assert.deepEqual(await effect(), once);
    }

    test("sale: the connection killed during COMMIT, then saved once by the retry", async () => {
      const till = await openTill();
      const event = { eventId: unique("event-killed"), ...till.changes.sale.event };
      const held = await holdCommit("Bill", () => till.push(event));
      await observer.$queryRaw`SELECT pg_terminate_backend(${held.pid}::int)`;
      const response = await held.result;
      await releaseCommits();
      await assertRefusedThenSavedOnce(till, "sale", event, response);
    });

    for (const kind of ["sale", "purchase", "expense", "udhar payment"]) {
      test(`${kind}: not saved, so not acknowledged, then saved once by the retry`, async () => {
        const till = await openTill();
        const { table, event: change } = till.changes[kind];
        const event = { eventId: unique(`event-${change.type}`), ...change };
        await duringCommit(table, "53100");
        await assertRefusedThenSavedOnce(till, kind, event, await till.push(event));
      });

      test(`${kind}: saved but unconfirmed, and the retry does not save it twice`, async () => {
        const till = await openTill();
        const { table, event: change, effect, once } = till.changes[kind];
        const event = { eventId: unique(`event-${change.type}`), ...change };
        await duringCommit(table, "lose reply");
        relay.goOfflineWithNextLostReply();

        const response = await till.push(event);
        assert.ok(response.status >= 500, `an unknown outcome must read as transient, got ${response.status} ${response.text}`);
        assert.deepEqual(await effect(), once, "PostgreSQL did save it");

        relay.restore();
        await disarm();
        await till.abandonFirstAttempt(event.eventId);
        const [replayed] = assertSuccess(await till.push(event)).results;
        assert.equal(replayed.success, true, JSON.stringify(replayed));
        assert.deepEqual(await effect(), once);
      });
    }

    test("a direct request answers 503, not success", async () => {
      const till = await openTill();
      await duringCommit("Expense", "53100");
      const body = { title: "Tea", amount: 10, category: "other", paymentMode: "cash", idempotencyKey: unique("direct-expense") };
      const refused = await ctx.post("/api/expenses", body, till.auth);
      assert.equal(refused.status, 503, refused.text);
      assert.equal(refused.body.code, "COMMIT_NOT_SAVED");
      await disarm();
      assertSuccess(await ctx.post("/api/expenses", body, till.auth), 201);
      assert.equal(await observer.expense.count({ where: { shopId: till.shopId } }), 1);
    });
  });
}

/**
 * Forwards bytes between the app and PostgreSQL. A reply that carries LOST_REPLY
 * is held until PostgreSQL has confirmed the COMMIT, and then dropped with its
 * connection, which is what a network failure at that moment looks like.
 */
async function startRelay(target) {
  const clients = new Set();
  let offline = false;
  let offlineNext = false;
  let announceConnection = null;
  const relay = { repliesLost: 0 };

  const cut = () => { for (const client of clients) client.destroy(); };
  const server = net.createServer((client) => {
    client.on("error", () => {});
    if (offline) return void client.destroy();
    clients.add(client);
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    upstream.on("error", () => client.destroy());
    client.on("close", () => { clients.delete(client); upstream.end(); });
    upstream.on("close", () => client.destroy());
    client.pipe(upstream);
    let withheld = null;
    upstream.on("data", (chunk) => {
      if (!withheld && !chunk.includes(LOST_REPLY)) return void client.write(chunk);
      withheld = Buffer.concat([withheld ?? Buffer.alloc(0), chunk]);
      if (!withheld.includes("COMMIT\0")) return;
      relay.repliesLost += 1;
      if (offlineNext) { offline = true; cut(); }
      client.destroy();
    });
    announceConnection?.();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  return Object.assign(relay, {
    port: server.address().port,
    cutConnections: cut,
    nextConnection: () => new Promise((resolve) => { announceConnection = resolve; }),
    goOfflineWithNextLostReply: () => { offlineNext = true; },
    restore: () => { offline = false; offlineNext = false; announceConnection = null; relay.repliesLost = 0; },
    close: () => { cut(); return new Promise((resolve) => server.close(resolve)); },
  });
}
