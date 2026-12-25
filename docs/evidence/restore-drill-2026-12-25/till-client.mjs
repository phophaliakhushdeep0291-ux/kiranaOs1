// Drives the real server (src/server.js, in its own process) for the local restore drill.
//   seed      on the source, before the backup: a second shop, two tills, one synced credit sale
//   late      on the source, after the backup: a sale the backup cannot contain
//   restored  on the restored copy, in a freshly started server: replay, new sale, cursors
//   rebuild   on a restored copy: the "make every till rebuild" step in backend/docs/DISASTER_RECOVERY.md
// Run through drill-env.sh from backend/. State (synthetic logins only) stays in DRILL_WORK_DIR.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import db from "../../../backend/src/db.js";
import { createTenant } from "../../../backend/tests/integration/factories.js";

const phase = process.argv[2];
const statePath = path.join(process.env.DRILL_WORK_DIR, "till-state.json");
const base = `http://127.0.0.1:${process.env.PORT}`;
const output = {};
const record = (name, value) => { output[name] = value; };

async function startServer() {
  const child = spawn(process.execPath, ["--import", "./src/instrumentation.js", "src/server.js"], { stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  const startedAt = Date.now();
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.slice(-1500)}`);
    if (log.includes("KiranaOS backend started")) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(log, /KiranaOS backend started/, log.slice(-1500));
  record("serverReadyMs", Date.now() - startedAt);
  record("syncFeedTriggersVerifiedAtStartup", /Sync change feed verified/.test(log));
  return async () => { child.kill("SIGTERM"); await new Promise((resolve) => child.once("close", resolve)); };
}

async function call(method, url, { till, pin, body, expect = [200, 201] } = {}) {
  const response = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", ...(till?.token ? { authorization: `Bearer ${till.token}` } : {}), ...(till?.deviceId ? { "x-device-id": till.deviceId } : {}), ...(pin ? { "x-owner-pin": pin } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await response.json();
  if (!expect.includes(response.status)) throw new Error(`${method} ${url}: ${response.status} ${JSON.stringify(json)}`);
  return { status: response.status, data: json.data, code: json.code };
}

const signIn = async (owner, deviceId) => {
  const { data } = await call("POST", "/api/auth/login", { body: { mobile: owner.mobile, password: owner.password } });
  const till = { token: data.accessToken, deviceId };
  await call("POST", "/api/devices/activate", { till, body: { deviceId, deviceName: deviceId, platform: "test", fingerprintHash: `fp-${deviceId}` } });
  return till;
};
const pull = async (till, afterSeq) => (await call("GET", `/api/sync/pull?since=1970-01-01T00:00:00.000Z&afterSeq=${afterSeq}&limit=1000`, { till })).data;
const push = async (till, event) => (await call("POST", "/api/sync/push", { till, body: { events: [event] } })).data;
const serverSeq = async (till) => (await call("GET", "/api/sync/status", { till })).data.cursor;
const trialBalance = async (till) => {
  const { data } = await call("GET", "/api/accounting/trial-balance", { till });
  return { status: data.status, totalDebitPaise: data.totalDebitPaise, totalCreditPaise: data.totalCreditPaise, differencePaise: data.differencePaise };
};
const creditSale = (state, n) => ({
  eventId: `drill-sale-${n}`, type: "CREATE_BILL",
  payload: {
    localBillId: `drill-local-bill-${n}`, clientBillId: `drill-local-bill-${n}`, idempotencyKey: `create-bill:drill:${n}`,
    bill: {
      localBillId: `drill-local-bill-${n}`, clientBillId: `drill-local-bill-${n}`, idempotencyKey: `create-bill:drill:${n}`,
      billType: "normal_sale", gstMode: "inclusive", customerId: state.customerId, customerName: "Drill Customer",
      items: [{ productId: state.productId, name: "Drill Rice", quantity: 3, enteredUnit: "piece", ratePerRateUnit: 33.35, gstRate: 0 }],
      discount: 0, actualAmount: 100.05, buyerPaidAmount: 40.02, waivedAmount: 0, creditAmount: 60.03, payments: [{ mode: "cash", amount: 40.02 }],
    },
  },
});
// Everything one replayed sale could double: read straight from the database.
const shopFacts = async (shopId, state) => {
  const [bills, payments, product, customer, counter, ledger, feed] = await Promise.all([
    db.bill.count({ where: { shopId } }), db.payment.count({ where: { shopId } }),
    db.product.findUnique({ where: { id: state.productId } }), db.customer.findUnique({ where: { id: state.customerId } }),
    db.billCounter.findUnique({ where: { shopId } }), db.financialLedger.count({ where: { shopId } }),
    db.changeLog.aggregate({ where: { shopId }, _max: { seq: true } }),
  ]);
  return { bills, payments, ledgerRows: ledger, stock: product.stockBaseQty, customerDuePaise: String(customer.udharAmountPaise), lastBillNumber: counter.lastNumber, maxSeq: String(feed._max.seq) };
};

const stop = await startServer();
try {
  if (phase === "seed") {
    const tenant = await createTenant(db, { shopName: "Drill Shop Two", ownerPin: "1234", ownerMobile: "9800000021" });
    const state = { shopId: tenant.shop.id, owner: { mobile: tenant.ownerMobile, password: tenant.ownerPassword } };
    state.tillA = await signIn(state.owner, "drill-till-a");
    state.tillB = await signIn(state.owner, "drill-till-b");
    state.productId = (await call("POST", "/api/products", { till: state.tillA, pin: "1234", body: { name: "Drill Rice", category: "grocery", displayUnit: "piece", baseUnit: "piece", rateUnit: "piece", conversionToBase: 1, defaultPricePerRateUnit: 33.35, costPerRateUnit: 25.5, minPricePerRateUnit: 25.5, gstRate: 0, stockBaseQty: 100 } })).data.id;
    state.customerId = (await call("POST", "/api/customers", { till: state.tillA, body: { name: "Drill Customer", mobile: "9700000001", type: "udhar" } })).data.id;
    const sale = await push(state.tillA, creditSale(state, 1));
    assert.equal(sale.summary.synced, 1, JSON.stringify(sale.results));
    record("firstPush", sale.summary);
    // Till B is fully caught up at the moment of the backup.
    const pulled = await pull(state.tillB, 0);
    state.cursorAtBackup = pulled.sync.nextServerSeq;
    record("tillBAck", (await call("POST", "/api/sync/ack", { till: state.tillB, body: { server_seq: state.cursorAtBackup } })).data.acknowledgement);
    state.facts = await shopFacts(state.shopId, state);
    state.trialBalance = await trialBalance(state.tillA);
    record("facts", state.facts); record("trialBalance", state.trialBalance); record("cursorAtBackup", state.cursorAtBackup);
    fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
  } else {
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (phase === "late") {
      const sale = await push(state.tillA, creditSale(state, 2));
      assert.equal(sale.summary.synced, 1, JSON.stringify(sale.results));
      state.cursorAfterLateSale = (await pull(state.tillB, state.cursorAtBackup)).sync.nextServerSeq;
      await call("POST", "/api/sync/ack", { till: state.tillB, body: { server_seq: state.cursorAfterLateSale } });
      record("lateSale", sale.summary); record("cursorAfterLateSale", state.cursorAfterLateSale); record("facts", await shopFacts(state.shopId, state));
      fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
    } else if (phase === "restored") {
      const restored = await shopFacts(state.shopId, state);
      assert.deepEqual(restored, state.facts, "restored shop must equal the shop at the backup point");
      assert.deepEqual(await trialBalance(state.tillA), state.trialBalance);
      record("shopEqualsBackupPoint", true); record("trialBalance", state.trialBalance);

      const replay = await push(state.tillA, creditSale(state, 1));
      const afterReplay = await shopFacts(state.shopId, state);
      record("replay", { summary: replay.summary, resultStatus: replay.results[0].status });
      assert.equal(replay.summary.duplicates, 1); assert.equal(replay.summary.synced, 0);
      assert.deepEqual(afterReplay, restored, "a replayed event must change nothing");
      record("replayChangedNothing", true);

      // A till exactly at the backup cursor must receive the next sale and nothing older.
      const fresh = await push(state.tillA, creditSale(state, 3));
      assert.equal(fresh.summary.synced, 1, JSON.stringify(fresh.results));
      const next = await pull(state.tillB, state.cursorAtBackup);
      const seqs = next.changes.map((change) => BigInt(change.server_version));
      assert.ok(seqs.length > 0 && seqs.every((seq) => seq > BigInt(state.cursorAtBackup)));
      const after = await shopFacts(state.shopId, state);
      assert.equal(after.bills, restored.bills + 1); assert.equal(after.lastBillNumber, restored.lastBillNumber + 1); assert.equal(after.stock, restored.stock - 3);
      record("nextSale", { summary: fresh.summary, cursorBefore: state.cursorAtBackup, changesDelivered: seqs.length, billsDelivered: next.changes.filter((change) => change.entity_type === "bill").length, facts: after });

      record("trialBalanceAfterNewSale", await trialBalance(state.tillA));

      // Till B had already synced past the backup point. What does the restored server tell it?
      const ahead = await pull(state.tillB, state.cursorAfterLateSale);
      record("tillAheadOfRestoredServer", { tillCursor: state.cursorAfterLateSale, serverSeq: after.maxSeq, httpStatus: 200, changesDelivered: ahead.changes.length, newSaleDelivered: ahead.changes.some((change) => change.entity_type === "bill" && change.entity?.clientBillId === "drill-local-bill-3")});
      // The per-shop restore raises dataEpoch so every till must rebuild. Does the same step work here?
      await db.shop.update({ where: { id: state.shopId }, data: { dataEpoch: { increment: 1 } } });
      const refused = await call("GET", `/api/sync/pull?since=1970-01-01T00:00:00.000Z&afterSeq=${state.cursorAfterLateSale}`, { till: state.tillB, expect: [409] });
      record("sameTillAfterRaisingDataEpoch", { httpStatus: refused.status, code: refused.code });
    } else if (phase === "rebuild") {
      const till = await signIn(state.owner, "drill-till-b");
      await pull(till, 0);
      const before = await shopFacts(state.shopId, state);
      record("shopsRaised", await db.$executeRawUnsafe('UPDATE "Shop" SET "dataEpoch" = "dataEpoch" + 1'));
      record("devicesStillAccepted", Number((await db.$queryRawUnsafe('SELECT count(*) AS n FROM "Device" d JOIN "Shop" s ON s.id = d."shopId" WHERE d."dataEpoch" = s."dataEpoch"'))[0].n));
      const refusedPull = await call("GET", "/api/sync/pull?since=1970-01-01T00:00:00.000Z&afterSeq=0", { till, expect: [409] });
      const refusedPush = await call("POST", "/api/sync/push", { till, body: { events: [creditSale(state, 9)] }, expect: [409] });
      assert.deepEqual(await shopFacts(state.shopId, state), before, "a refused till must not write");
      record("beforeSigningIn", { pull: refusedPull.code, push: refusedPush.code, salesWritten: 0 });
      const again = await signIn(state.owner, "drill-till-b");
      const full = await pull(again, 0);
      const bills = full.changes.filter((change) => change.entity_type === "bill" && change.entity).length;
      assert.equal(bills, before.bills);
      const sale = await push(again, creditSale(state, 9));
      assert.equal(sale.summary.synced, 1, JSON.stringify(sale.results));
      record("afterSigningIn", { billsOnServer: before.bills, billsDelivered: bills, newSale: sale.results[0].status });
    } else throw new Error("phase must be seed, late, restored or rebuild");
  }
  console.log(JSON.stringify({ type: "till_client", phase, status: "passed", ...output }, null, 2));
} finally {
  await stop();
  await db.$disconnect();
}
