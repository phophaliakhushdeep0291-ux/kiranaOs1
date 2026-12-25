/**
 * Can a change that commits late fall behind the sync cursor and never reach
 * another till? On PostgreSQL, yes. See docs/SYNC_LATE_COMMITS.md.
 *
 * A change takes its feed number (`ChangeLog.seq`) when its row is written, not
 * when its transaction commits. Each case holds one transaction, the "late" one,
 * open after it has taken its number, lets another commit, and drives a till
 * through the real pull and acknowledge routes before and after the late commit.
 *
 * The hold is a temporary trigger on ChangeLog that waits for an advisory lock
 * this test owns, so raw writes and unmodified service code are held the same
 * way. The test sees the wait in `pg_locks` before it moves on. Nothing sleeps
 * for a guessed time.
 *
 * "KNOWN GAP" tests are `todo`: their assertion is the behaviour a till needs, and
 * it fails today. The last test fails if one of them stopped before reaching that
 * assertion, so a broken barrier cannot pass for the finding. When a fix lands,
 * remove `todo`. The scenarios accept a fix that makes the second writer wait as
 * well as one that holds the till back.
 */
import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createIntegrationContext, resetDatabase, assertSuccess, TEST_DATABASE_URL } from "./setup.js";
import { activateDeviceViaApi, billPayload, createCustomer, createProduct, createTenant, customerPayload, login, unique } from "./factories.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

const EPOCH = encodeURIComponent(new Date(0).toISOString());
const DAY_MS = 24 * 60 * 60 * 1000;
// The till's own cap: sync-pull.ts MAX_PULL_PAGES_PER_CYCLE.
const MAX_PULL_PAGES_PER_CYCLE = 10;
const HOLD_KEY = 1_700_000_000 + process.pid;
const HOLD = "late_commit_hold";

const sqlite = isSqliteTestDatabaseUrl(TEST_DATABASE_URL);
const postgresOnly = sqlite
  ? "SQLite has one writer, so a second change cannot take a number while the first is open (proved by the SQLite test in this file)"
  : false;

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("late commit tests skipped", { skip: ctx.reason }, () => {});
} else {
  const { PrismaClient } = await import("../../src/db.js");
  const { runChangeFeedRetention } = await import("../../src/workers/syncCleanup.worker.js");

  /** A client with one connection of its own, so no two sides of a case share one. */
  function connect(name) {
    const url = new URL(TEST_DATABASE_URL);
    url.searchParams.set("connection_limit", "1");
    url.searchParams.set("application_name", name);
    return new PrismaClient({ datasources: { db: { url: url.toString() } }, log: [] });
  }
  // Both connect on first use, so the SQLite run opens neither.
  const observer = sqlite ? null : connect("late_commit_observer");
  const writer = sqlite ? null : connect("late_commit_writer");

  beforeEach(async () => resetDatabase(ctx.db));
  after(async () => {
    if (!sqlite) await ctx.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${HOLD}"() CASCADE`);
    await observer?.$disconnect();
    await writer?.$disconnect();
    await ctx.close();
  });

  // ── Barrier ───────────────────────────────────────────────────────────────

  const sqlText = (value) => `'${String(value).replaceAll("'", "''")}'`;

  /** Polls an observable condition. The interval only sets how often we look. */
  async function until(description, check, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
      await delay(5);
    }
  }

  /** The sequence itself shows numbers that open transactions hold. ChangeLog does not. */
  async function lastNumberTaken() {
    const [{ number }] = await observer.$queryRaw`SELECT last_value::text AS number FROM "ChangeLog_seq_seq"`;
    return BigInt(number);
  }

  const settled = (promise) => {
    const state = { done: false };
    state.result = promise.finally(() => { state.done = true; });
    state.result.catch(() => { /* reported by whoever awaits it */ });
    return state;
  };

  /**
   * Starts `work` and returns once its transaction is waiting with its feed number
   * already taken. `matching` picks the feed row that triggers the wait. By default
   * the wait is inside COMMIT; `at: "write"` waits right after that feed row.
   */
  async function startLate(matching, work, { at = "commit", abort = false } = {}) {
    await observer.$queryRawUnsafe(`SELECT pg_advisory_lock(${HOLD_KEY})::text AS held`);
    const when = Object.entries(matching).map(([column, value]) => `NEW."${column}" = ${sqlText(value)}`).join(" AND ");
    await ctx.db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION "${HOLD}"() RETURNS trigger AS $hold$
      BEGIN
        PERFORM pg_advisory_xact_lock(TG_ARGV[0]::bigint);
        IF TG_ARGV[1] = 'abort' THEN RAISE EXCEPTION 'late transaction rolled back by the test'; END IF;
        RETURN NULL;
      END;
      $hold$ LANGUAGE plpgsql`);
    await ctx.db.$executeRawUnsafe(`
      CREATE CONSTRAINT TRIGGER "${HOLD}" AFTER INSERT ON "ChangeLog"
      ${at === "commit" ? "DEFERRABLE INITIALLY DEFERRED" : "NOT DEFERRABLE"}
      FOR EACH ROW WHEN (${when})
      EXECUTE FUNCTION "${HOLD}"('${HOLD_KEY}', '${abort ? "abort" : "commit"}')`);

    const running = settled(work());
    const pid = await until("the late transaction to wait with its number taken", async () => {
      if (running.done) throw new Error(`The late change finished without being held: ${JSON.stringify(await running.result)}`);
      const [waiting] = await observer.$queryRaw`
        SELECT pid FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND objid::bigint = ${HOLD_KEY}
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      return waiting?.pid;
    });
    const number = await lastNumberTaken();
    let released = false;
    return {
      pid,
      /** Highest number handed out while the late transaction was open. */
      number,
      async finish() {
        if (!released) await observer.$queryRawUnsafe(`SELECT pg_advisory_unlock(${HOLD_KEY})::text AS released`);
        released = true;
        try {
          return await running.result;
        } finally {
          await ctx.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${HOLD}" ON "ChangeLog"`);
        }
      },
    };
  }

  /**
   * Runs a second change next to the late one and says what became of it:
   * "committed" while the late transaction is still open, or "blocked" behind it,
   * seen as an ungranted lock that the late transaction is holding up.
   */
  async function startSecond(late, work) {
    const running = settled(work());
    const outcome = await until("the second change to commit or to wait for the late one", async () => {
      if (running.done) return "committed";
      const [blocked] = await observer.$queryRaw`
        SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
        WHERE a.datname = current_database() AND ${late.pid}::int = ANY (pg_blocking_pids(a.pid)) LIMIT 1`;
      return blocked ? "blocked" : null;
    });
    if (outcome === "committed") await running.result;
    return { outcome, finish: () => running.result };
  }

  /** Every step of a case that a failure must not leave half done. */
  async function whileLate(late, steps) {
    let second;
    try {
      second = await steps();
    } finally {
      await late.finish().catch((error) => { late.error = error; });
    }
    if (late.error) throw late.error;
    return second?.finish?.();
  }

  // ── Shops and tills ───────────────────────────────────────────────────────

  /** Pulls and acknowledges exactly as pullServerChanges() in sync-pull.ts does. */
  function createTill(auth) {
    const held = new Map();
    const till = {
      cursor: "0",
      entity: (type, id) => held.get(`${type}:${id}`) ?? null,
      async pullPage(limit = 500) {
        const page = assertSuccess(await ctx.get(`/api/sync/pull?since=${EPOCH}&afterSeq=${till.cursor}&limit=${limit}`, auth));
        for (const change of page.changes) held.set(`${change.entity_type}:${change.entity_id}`, change.entity);
        till.cursor = page.sync.nextServerSeq;
        const { acknowledgement } = assertSuccess(await ctx.post("/api/sync/ack", { server_seq: till.cursor }, auth));
        assert.equal(acknowledgement.accepted, true, "the server accepts the position the till reached");
        return page.sync.hasMore;
      },
      async sync(limit) {
        for (let page = 0; page < MAX_PULL_PAGES_PER_CYCLE; page += 1) if (!(await till.pullPage(limit))) return;
      },
    };
    return till;
  }

  /** A shop with one till that has read everything so far. */
  async function openShop() {
    const tenant = await createTenant(ctx.db, { ownerPin: "1234" });
    const { accessToken: token } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
    const device = await activateDeviceViaApi(ctx, token, { deviceId: unique("till") });
    const auth = { token, headers: { "x-device-id": device.deviceId }, ownerPin: tenant.ownerPin };
    const shopId = tenant.shop.id;
    const product = await createProduct(ctx.db, shopId, { name: unique("Late rice"), stockBaseQty: 50 });
    const otherProduct = await createProduct(ctx.db, shopId, { name: unique("Other dal"), stockBaseQty: 50 });
    const till = createTill(auth);
    await till.sync();
    assert.ok(till.entity("product", product.id), "the till starts up to date");
    return { shopId, auth, deviceId: device.deviceId, product, otherProduct, till };
  }

  const setPrice = (client, product, price) => client.product.update({ where: { id: product.id }, data: { defaultPricePerRateUnit: price } });
  const startLatePriceChange = (shop, options) => startLate(
    { shopId: shop.shopId, entityType: "product", entityId: shop.product.id },
    () => writer.$transaction([setPrice(writer, shop.product, 25)]),
    options,
  );
  const feedNumbers = async (shopId, entityType, entityId) => (await ctx.db.changeLog.findMany({
    where: { shopId, entityType, entityId }, orderBy: { seq: "asc" }, select: { seq: true },
  })).map((row) => BigInt(row.seq));

  const sell = async (shop, product) => assertSuccess(await ctx.post("/api/bills/confirm", billPayload(product), shop.auth), 201);
  const buy = async (shop, product) => assertSuccess(await ctx.post("/api/inventory/purchase", {
    idempotencyKey: unique("late-purchase"), productId: product.id, quantity: 10, enteredUnit: "piece", billAmount: 100, supplierName: "Late Traders",
  }, shop.auth), 201);

  const spend = async (shop) => assertSuccess(await ctx.post("/api/expenses", {
    title: "Tea", amount: 10, category: "other", paymentMode: "cash", idempotencyKey: unique("late-expense"),
  }, shop.auth), 201);

  /** A price change that commits after the till has read past its number. */
  async function overtakenPriceChange(shop) {
    const late = await startLatePriceChange(shop);
    await whileLate(late, async () => {
      const second = await startSecond(late, () => createCustomer(ctx.db, shop.shopId));
      await shop.till.sync();
      return second;
    });
    return { late, overtakenAt: shop.till.cursor };
  }

  const knownGaps = new Map();
  /** `scenario` returns the check a till needs to pass. Reaching it is recorded. */
  function knownGap(name, scenario) {
    knownGaps.set(name, false);
    test(`KNOWN GAP: ${name}`, { skip: postgresOnly, todo: "docs/SYNC_LATE_COMMITS.md, not fixed" }, async (t) => {
      const check = await scenario(t);
      knownGaps.set(name, true);
      check();
    });
  }

  describe("a change that commits after a later one", () => {
    test("SQLite: a second change cannot take a number while the first is open", {
      skip: sqlite ? false : "PostgreSQL run; this case is about SQLite's single writer",
    }, async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const tenant = await createTenant(ctx.db);
      const product = await createProduct(ctx.db, tenant.shop.id);
      const customer = await createCustomer(ctx.db, tenant.shop.id);
      const file = decodeURIComponent(TEST_DATABASE_URL.slice("file:".length).split("?")[0]);
      // No busy timeout: a refused write fails at once instead of waiting.
      const [first, second] = [new DatabaseSync(file), new DatabaseSync(file)];
      try {
        const tip = (connection) => connection.prepare('SELECT max("seq") AS seq FROM "ChangeLog"').get().seq;
        const before = tip(second);
        const editCustomer = () => second.prepare('UPDATE "Customer" SET "name" = ? WHERE "id" = ?').run("Second", customer.id);
        first.exec("BEGIN");
        first.prepare('UPDATE "Product" SET "name" = ? WHERE "id" = ?').run("First", product.id);
        assert.throws(editCustomer, /database is locked/);
        assert.equal(tip(second), before, "the open change is not visible yet");
        first.exec("COMMIT");
        const firstNumber = tip(second);
        editCustomer();
        assert.ok(firstNumber > before && tip(second) > firstNumber, "numbers follow commit order");
      } finally {
        first.close();
        second.close();
      }
    });

    // This one describes today's mechanism, so a fix that numbers changes at commit
    // is expected to change it.
    test("a number is taken when the row is written and is visible only after commit", { skip: postgresOnly }, async () => {
      const shop = await openShop();
      const visible = async () => BigInt((await ctx.db.changeLog.aggregate({ _max: { seq: true } }))._max.seq);
      const before = await visible();
      await writer.$transaction(async (tx) => {
        await setPrice(tx, shop.product, 25);
        assert.equal(await lastNumberTaken(), before + 1n, "the number is gone although COMMIT has not been sent");
        assert.equal(await visible(), before, "nobody else can see it");
      });
      assert.equal(await visible(), before + 1n, "it appears under the number it took while open");
    });

    // ── The finding ─────────────────────────────────────────────────────────

    knownGap("a till never receives a change that commits after it read a later one in the same shop", async (t) => {
      const shop = await openShop();
      const { late, overtakenAt } = await overtakenPriceChange(shop);
      await shop.till.sync();
      t.diagnostic(`late change holds number ${late.number}; the till had acknowledged ${overtakenAt} before it committed`);
      return () => assert.equal(shop.till.entity("product", shop.product.id).defaultPricePerRateUnit, 25, "the till must receive the new price");
    });

    knownGap("a late change is skipped when it commits between two pages of one pull", async (t) => {
      const shop = await openShop();
      const late = await startLatePriceChange(shop);
      let firstPage;
      await whileLate(late, async () => {
        const second = await startSecond(late, async () => {
          for (let count = 0; count < 3; count += 1) await createCustomer(ctx.db, shop.shopId);
        });
        firstPage = { hasMore: await shop.till.pullPage(1), cursor: shop.till.cursor };
        return second;
      });
      await shop.till.sync(1);
      t.diagnostic(`late change holds number ${late.number}; page 1 ended at ${firstPage.cursor}, more pages: ${firstPage.hasMore}`);
      return () => assert.equal(shop.till.entity("product", shop.product.id).defaultPricePerRateUnit, 25, "a later page must bring the new price");
    });

    for (const [what, entityType, write] of [
      ["a sale", "bill", (shop) => sell(shop, shop.product)],
      ["an expense", "expense", spend],
    ]) {
      knownGap(`${what} that commits after a new customer never reaches the other till`, async (t) => {
        const shop = await openShop();
        const late = await startLate({ shopId: shop.shopId, entityType }, () => write(shop));
        await whileLate(late, async () => {
          const second = await startSecond(late, async () => assertSuccess(await ctx.post("/api/customers", customerPayload(), shop.auth), 201));
          await shop.till.sync();
          return second;
        });
        await shop.till.sync();
        const rows = await ctx.db.changeLog.findMany({ where: { shopId: shop.shopId, entityType }, orderBy: { seq: "asc" } });
        t.diagnostic(`${what} holds numbers ${rows.map((row) => row.seq).join(", ")}; the till is at ${shop.till.cursor}`);
        return () => assert.ok(shop.till.entity(entityType, rows[0].entityId), `the till must receive ${what}`);
      });
    }

    knownGap("a purchase overtaken by a sale leaves the other till with the old stock and no purchase", async (t) => {
      const shop = await openShop();
      const late = await startLate({ shopId: shop.shopId, entityType: "purchase_history" }, () => buy(shop, shop.product), { at: "write" });
      await whileLate(late, async () => {
        const second = await startSecond(late, () => sell(shop, shop.otherProduct));
        await shop.till.sync();
        return second;
      });
      const purchase = await ctx.db.purchaseHistory.findFirstOrThrow({ where: { shopId: shop.shopId } });
      const { stockBaseQty } = await ctx.db.product.findUniqueOrThrow({ where: { id: shop.product.id } });
      await shop.till.sync();
      const onTill = {
        stock: shop.till.entity("product", shop.product.id).stockBaseQty,
        purchase: Boolean(shop.till.entity("purchase_history", purchase.id)),
      };
      t.diagnostic(`server stock ${stockBaseQty}, till stock ${onTill.stock}; purchase on the till: ${onTill.purchase}`);
      return () => assert.deepEqual(onTill, { stock: stockBaseQty, purchase: true });
    });

    knownGap("the fleet view calls a till current while it lacks a committed change", async (t) => {
      const shop = await openShop();
      await overtakenPriceChange(shop);
      await shop.till.sync();
      const fleet = assertSuccess(await ctx.get("/api/sync/devices", shop.auth));
      const { state, lag } = fleet.devices.find((row) => row.device_id === shop.deviceId);
      const upToDate = shop.till.entity("product", shop.product.id).defaultPricePerRateUnit === 25;
      t.diagnostic(`fleet state "${state}", lag ${lag}; the till has the change: ${upToDate}`);
      return () => assert.ok(upToDate || state !== "current", "a till that lacks a committed change must not be shown as current");
    });

    knownGap("cleanup deletes a change that no till has received", async (t) => {
      const shop = await openShop();
      const { late } = await overtakenPriceChange(shop);
      await shop.till.sync();
      // Past the 30-day retention, as every row of the feed becomes in time.
      await ctx.db.changeLog.updateMany({ where: { shopId: shop.shopId }, data: { createdAt: new Date(Date.now() - 60 * DAY_MS) } });
      const cleanup = await runChangeFeedRetention({ dryRun: false, confirm: true, shopId: shop.shopId });
      const kept = await ctx.db.changeLog.count({ where: { shopId: shop.shopId, seq: late.number } });
      const received = shop.till.entity("product", shop.product.id).defaultPricePerRateUnit === 25;
      t.diagnostic(`cleanup deleted ${cleanup.deletedChangeLogRows} rows up to ${cleanup.shops[0].watermark}; late change ${late.number} kept: ${kept === 1}`);
      return () => assert.ok(received || kept === 1, "cleanup must keep a change until a till has received it");
    });

    // ── What already holds ──────────────────────────────────────────────────

    test("a later change to the same row brings the missed one with it", { skip: postgresOnly }, async () => {
      const shop = await openShop();
      await overtakenPriceChange(shop);
      await ctx.db.product.update({ where: { id: shop.product.id }, data: { category: "repaired" } });
      await shop.till.sync();
      const { category, defaultPricePerRateUnit } = shop.till.entity("product", shop.product.id);
      assert.deepEqual({ category, defaultPricePerRateUnit }, { category: "repaired", defaultPricePerRateUnit: 25 });
    });

    test("different shops: another shop's later change cannot move this shop's till past an open one", { skip: postgresOnly }, async () => {
      const [shop, neighbour] = [await openShop(), await openShop()];
      const before = shop.till.cursor;
      const late = await startLatePriceChange(shop);
      await whileLate(late, async () => {
        const second = await startSecond(late, () => setPrice(ctx.db, neighbour.product, 30));
        assert.equal(second.outcome, "committed", "shops do not wait for each other");
        await Promise.all([shop.till.sync(), neighbour.till.sync()]);
        assert.ok(BigInt(neighbour.till.cursor) > late.number, "the neighbour's change has the later number");
        assert.equal(shop.till.cursor, before, "this till stays where it was");
        return second;
      });
      await shop.till.sync();
      assert.equal(shop.till.entity("product", shop.product.id).defaultPricePerRateUnit, 25);
      assert.equal(neighbour.till.entity("product", neighbour.product.id).defaultPricePerRateUnit, 30);
    });

    test("same row: the second change waits for the first, so numbers follow commit order", { skip: postgresOnly }, async () => {
      const shop = await openShop();
      const before = shop.till.cursor;
      const late = await startLatePriceChange(shop);
      await whileLate(late, async () => {
        const second = await startSecond(late, () => ctx.db.product.update({ where: { id: shop.product.id }, data: { category: "second" } }));
        assert.equal(second.outcome, "blocked", "the second change waits for the row");
        await shop.till.sync();
        assert.equal(shop.till.cursor, before, "there is nothing to read yet");
        return second;
      });
      await shop.till.sync();
      const { category, defaultPricePerRateUnit } = shop.till.entity("product", shop.product.id);
      assert.deepEqual({ category, defaultPricePerRateUnit }, { category: "second", defaultPricePerRateUnit: 25 });
      assert.ok(BigInt(shop.till.cursor) > late.number, "the waiting change took its number after the first committed");
    });

    test("rollback: a number that is never used loses nothing and holds nothing up", { skip: postgresOnly }, async () => {
      const shop = await openShop();
      const late = await startLatePriceChange(shop, { abort: true });
      let customer;
      await assert.rejects(whileLate(late, async () => {
        const second = await startSecond(late, async () => { customer = await createCustomer(ctx.db, shop.shopId); });
        await shop.till.sync();
        return second;
      }), /rolled back by the test/);
      await shop.till.sync();
      assert.equal(await ctx.db.changeLog.count({ where: { seq: late.number } }), 0, "the number stays a permanent hole");
      assert.ok(BigInt(shop.till.cursor) > late.number, "the till reads past the hole");
      assert.ok(shop.till.entity("customer", customer.id));
      const { defaultPricePerRateUnit } = await ctx.db.product.findUniqueOrThrow({ where: { id: shop.product.id } });
      assert.equal(shop.till.entity("product", shop.product.id).defaultPricePerRateUnit, defaultPricePerRateUnit, "till and server agree");
    });

    test("pages: a late change the till has not paged up to yet is received", { skip: postgresOnly }, async () => {
      const shop = await openShop();
      const earlier = await createCustomer(ctx.db, shop.shopId);
      const late = await startLatePriceChange(shop);
      let later;
      await whileLate(late, async () => {
        const second = await startSecond(late, async () => { later = await createCustomer(ctx.db, shop.shopId); });
        const more = await shop.till.pullPage(1);
        if (second.outcome === "committed") assert.equal(more, true, "page 1 is not the last");
        assert.ok(BigInt(shop.till.cursor) < late.number, "page 1 ends before the open change");
        return second;
      });
      await shop.till.sync(1);
      assert.equal(shop.till.entity("product", shop.product.id).defaultPricePerRateUnit, 25);
      assert.ok(shop.till.entity("customer", earlier.id) && shop.till.entity("customer", later.id));
    });

    test("two sales: the shop's bill counter makes the second wait, so neither is missed", { skip: postgresOnly }, async () => {
      const shop = await openShop();
      const late = await startLate({ shopId: shop.shopId, entityType: "bill" }, () => sell(shop, shop.product));
      await whileLate(late, async () => {
        const second = await startSecond(late, () => sell(shop, shop.otherProduct));
        assert.equal(second.outcome, "blocked", "the second sale waits for the first");
        await shop.till.sync();
        return second;
      });
      await shop.till.sync();
      const bills = await ctx.db.bill.findMany({ where: { shopId: shop.shopId } });
      assert.equal(bills.length, 2);
      for (const bill of bills) assert.ok(shop.till.entity("bill", bill.id), `the till has ${bill.billNo}`);
    });

    test("a sale overtaken by a purchase is retried under new numbers, so it is not missed", { skip: postgresOnly }, async (t) => {
      const shop = await openShop();
      const late = await startLate({ shopId: shop.shopId, entityType: "bill" }, () => sell(shop, shop.product), { at: "write" });
      let outcome;
      let overtakenAt;
      await whileLate(late, async () => {
        const second = await startSecond(late, () => buy(shop, shop.otherProduct));
        await shop.till.sync();
        ({ outcome } = second);
        overtakenAt = BigInt(shop.till.cursor);
        return second;
      });
      await shop.till.sync();
      const [bill, ...others] = await ctx.db.bill.findMany({ where: { shopId: shop.shopId } });
      assert.equal(others.length, 0, "the retry did not sell twice");
      const [firstNumber] = await feedNumbers(shop.shopId, "bill", bill.id);
      t.diagnostic(`the purchase ${outcome}; the sale took ${late.number}, the till read to ${overtakenAt}, the sale committed as ${firstNumber}`);
      if (outcome === "committed") assert.ok(firstNumber > late.number, "the committed sale carries numbers taken by the retry");
      assert.ok(firstNumber > overtakenAt, "the till had not read past them");
      assert.ok(shop.till.entity("bill", bill.id));
    });

    test("every known gap above ran as far as its own check", { skip: postgresOnly }, () => {
      assert.deepEqual([...knownGaps].filter(([, reached]) => !reached).map(([name]) => name), []);
    });
  });
}
