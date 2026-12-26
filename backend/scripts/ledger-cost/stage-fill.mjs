// Fills one empty database with synthetic shops: node stage-fill.mjs <database> <profile> <shops> <journals: one|none>
import fs from "node:fs";
import { openApp } from "./app.mjs";
import { DAYS, PROFILES, createShops, fillJournals, fillLedger, fillPeriods, fillPurchases, settle, withoutIndexes } from "./fixture.mjs";

const [name, profile, count] = process.argv.slice(2);
const { db, close } = await openApp(name);
const { ensureSystemAccounts } = await import("../../src/modules/finance/general-ledger.service.js");
const { resolveOperationalLocation } = await import("../../src/modules/stores/location-context.service.js");

const now = new Date();
const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAYS * 86_400_000).toISOString().slice(0, 10);
const began = performance.now();
const steps = {};
const step = async (label, work) => { const from = performance.now(); const value = await work(); steps[label] = Number(((performance.now() - from) / 1000).toFixed(1)); return value; };
const shops = await step("shops", () => createShops(db, { profile, count: Number(count), ensureSystemAccounts, resolveOperationalLocation }));
const shopId = shops[0].shopId;
await step("ledger", () => withoutIndexes(db, ['"FinancialLedger"'], () => fillLedger(db, { profile, start })));
await step("purchases", () => fillPurchases(db, { profile, start }));
await step("journals", () => withoutIndexes(db, ['"JournalEntry"', '"JournalLine"'], () => fillJournals(db, shopId)));
await step("periods", async () => { for (const shop of shops) await fillPeriods(db, shop.shopId, now); });
await step("vacuum", () => settle(db));

const one = async (sql, ...args) => Number((await db.$queryRawUnsafe(sql, ...args))[0].n);
const size = (relation) => one(`SELECT ${relation} AS n`);
const mine = shopId;
if (await one(`SELECT count(*) AS n FROM "PurchaseHistory" WHERE "purchaseDueAmountPaise" < 0 OR "purchasePaidAmountPaise" + "purchaseDueAmountPaise" <> "billAmountPaise"`)) throw new Error("ledger-cost: the synthetic purchases do not add up");
if (await one(`SELECT coalesce(sum("debitPaise" - "creditPaise"), 0) AS n FROM "JournalLine"`)) throw new Error("ledger-cost: the synthetic journals do not balance");
const result = {
  profile, shops: shops.length, days: DAYS, ...PROFILES[profile], fillSeconds: Math.round((performance.now() - began) / 1000), steps,
  ledgerRows: await one(`SELECT count(*) AS n FROM "FinancialLedger"`),
  ledgerRowsPerShop: await one(`SELECT count(*) AS n FROM "FinancialLedger" WHERE "shopId" = $1`, mine),
  settlementRowsPerShop: await one(`SELECT count(*) AS n FROM "FinancialLedger" WHERE "shopId" = $1 AND "sourceType" IN ('supplier_payment', 'supplier_payment_reversal')`, mine),
  rowsWithAPurchasePerShop: await one(`SELECT count(*) AS n FROM "FinancialLedger" WHERE "shopId" = $1 AND "purchaseBillId" IS NOT NULL`, mine),
  purchasesPerShop: await one(`SELECT count(*) AS n FROM "PurchaseHistory" WHERE "shopId" = $1`, mine),
  ledgerTableMB: Math.round(await size(`pg_relation_size('"FinancialLedger"')`) / 1048576),
  ledgerIndexesMB: Math.round(await size(`pg_indexes_size('"FinancialLedger"')`) / 1048576),
  databaseMB: Math.round(await size(`pg_database_size(current_database())`) / 1048576),
  averageLedgerRowBytes: await one(`SELECT round(avg(pg_column_size(l.*))) AS n FROM (SELECT * FROM "FinancialLedger" LIMIT 20000) l`),
  averageEvidenceBytes: await one(`SELECT round(avg(length("evidenceJson"))) AS n FROM (SELECT "evidenceJson" FROM "FinancialLedger" LIMIT 20000) l`),
};
fs.writeFileSync(process.env.LEDGER_COST_OUT, JSON.stringify(result, null, 2));
await close();
