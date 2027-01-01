// At how many supplier payments does it start to matter? node stage-sweep.mjs <empty database>
//
// Shops that differ only in their number of supplier payments, each payment on its own page, as
// in a real table where a day's bills lie between two payments. One request asks about one purchase.
import fs from "node:fs";
import { anonymousPlan, load, openApp, pages, summary, timed } from "./app.mjs";
import { fillSweep, settle, withoutIndexes } from "./fixture.mjs";
import { INDEXES } from "./indexes.mjs";

const [name] = process.argv.slice(2);
const COUNTS = [100, 1000, 5000, 20000];
const { db, wire, close } = await openApp(name, { counted: true });
const direct = (await import("./server.mjs")).openAdmin(name);
const { attachSupplierPayments } = await import("../../src/modules/sync/sync.service.js");

let shops;
await withoutIndexes(db, ['"FinancialLedger"'], async () => { shops = await fillSweep(db, { counts: COUNTS, start: "2026-01-01" }); });
await settle(db, ["FinancialLedger"]);
const purchase = (count, turn) => ({ id: `purchase-${String(Math.floor((((turn * 7919) % count) + 1) * 2 / 3)).padStart(20, "0")}` });

const out = { load: [], shops: {} };
for (const index of ["none", "partial"]) {
  await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "${INDEXES.partial.name}"`);
  if (index === "partial") await db.$executeRawUnsafe(INDEXES.partial.create);
  for (const { count, shopId } of shops) {
    const [{ plan }] = await wire.explain(/FROM "public"\."FinancialLedger"/, () => attachSupplierPayments(shopId, [purchase(count, 1)]));
    const locks = await db.$transaction(async (tx) => {
      const { settledPaiseByPurchase } = await import("../../src/modules/suppliers/purchase-money.js");
      await settledPaiseByPurchase(tx, shopId, [purchase(count, 1).id]);
      return tx.$queryRawUnsafe(`SELECT locktype, count(*)::int AS locks FROM pg_locks WHERE mode = 'SIReadLock' AND pid = pg_backend_pid() AND relation = '"FinancialLedger"'::regclass GROUP BY 1 ORDER BY 1`);
    }, { isolationLevel: "Serializable" });
    (out.shops[count] ??= {})[index] = { pagesTouched: pages(plan).total, readLocksInOneSerializableTransaction: Object.fromEntries(locks.map((row) => [row.locktype, row.locks])), ...anonymousPlan(plan) };
  }
}
// Server time of the same statement, warm, taking turns between the shops.
const sql = `SELECT * FROM "FinancialLedger" WHERE "shopId" = $1 AND "purchaseBillId" IN ($2) AND "sourceType" IN ('supplier_payment', 'supplier_payment_reversal') ORDER BY "businessDate", "id"`;
const times = {};
for (let round = 0; round < 6; round += 1) for (const index of round % 2 ? ["partial", "none"] : ["none", "partial"]) {
  await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "${INDEXES.partial.name}"`);
  if (index === "partial") await db.$executeRawUnsafe(INDEXES.partial.create);
  out.load.push(load()[0]);
  for (const { count, shopId } of shops) for (let turn = 0; turn < 12; turn += 1) {
    const ms = await timed(() => direct.$queryRawUnsafe(sql, shopId, purchase(count, turn).id));
    if (turn > 1) ((times[count] ??= {})[index] ??= []).push(ms);
  }
}
for (const [count, variants] of Object.entries(times)) for (const [index, list] of Object.entries(variants)) Object.assign(out.shops[count][index], summary(list));
out.load = { min: Math.min(...out.load), max: Math.max(...out.load) };
fs.writeFileSync(process.env.LEDGER_COST_OUT, JSON.stringify(out, null, 2));
await direct.$disconnect(); await close();
