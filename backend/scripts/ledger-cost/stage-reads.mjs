// Supplier history reads: node stage-reads.mjs <database> <counted|timed|first>
//
// Every case calls the application's own function. The candidate index is built and dropped
// between rounds, and the narrow select is switched per call, so the four variants take turns.
import fs from "node:fs";
import { anonymousPlan, load, openApp, pages, summary, tally, timed, withFlags } from "./app.mjs";
import { INDEXES } from "./indexes.mjs";

const [name, mode] = process.argv.slice(2);
const counted = mode !== "timed";
const { db, wire, close } = await openApp(name, { counted });
const { attachSupplierPayments } = await import("../../src/modules/sync/sync.service.js");
const { settledPaiseByPurchase } = await import("../../src/modules/suppliers/purchase-money.js");
const { supplierCashPaidForDay } = await import("../../src/modules/reports/supplier-cash.js");
const { getSupplierStatement } = await import("../../src/modules/suppliers/suppliers.service.js");
const { getBankReconciliation } = await import("../../src/modules/finance/bank-reconciliation.service.js");

const [{ shopId }] = await db.$queryRawUnsafe(`SELECT "shopId" FROM lc_shop WHERE n = 0`);
const purchases = await db.purchaseHistory.findMany({ where: { shopId }, orderBy: { createdAt: "asc" }, select: { id: true, createdAt: true, supplierId: true } });
const ids = purchases.map((row) => row.id);
const [{ supplierId }] = await db.$queryRawUnsafe(`SELECT "supplierId" FROM "PurchaseHistory" WHERE "shopId" = $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`, shopId);
const paid = await db.$queryRawUnsafe(`SELECT "purchaseBillId" AS id FROM "FinancialLedger" WHERE "shopId" = $1 AND "sourceType" = 'supplier_payment' GROUP BY 1 ORDER BY 1`, shopId);
const lastDay = purchases.at(-1).createdAt;
await bankStatement(shopId);

// A different purchase each time, as real requests would name.
let turn = 0;
const onePaid = () => paid[(turn += 37) % paid.length].id;
const dayOf = (back) => { const start = new Date(lastDay); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - back); return { start, end: new Date(start.getTime() + 86_399_999) }; };
const month = () => ids.slice(-Math.round(ids.length / 12));
const settlementsWhere = { shopId, sourceType: "supplier_payment_reversal" };

const CASES = {
  pullOnePurchase: { what: "Sync pull after one purchase or payment (sync.service.js:972)", narrow: true, repeat: 30, run: () => attachSupplierPayments(shopId, [{ id: onePaid() }]) },
  pullThousandPurchases: { what: "A till's daily full read, one page of up to 1,000 purchases (sync.service.js:972)", narrow: true, repeat: 6, run: () => attachSupplierPayments(shopId, purchases.slice(-1000)) },
  settledOnePurchase: { what: "Paid since buying, one purchase: an edit or a replay (purchase-money.js:12)", repeat: 30, run: () => settledPaiseByPurchase(db, shopId, [onePaid()]) },
  settledMonth: { what: "Payment summary for a month (reports.service.js:1191)", repeat: 8, run: () => settledPaiseByPurchase(db, shopId, month()) },
  settledYear: { what: "Payment summary for a year (reports.service.js:1191)", repeat: 6, run: () => settledPaiseByPurchase(db, shopId, ids) },
  closingDay: { what: "Supplier cash in one daily closing, four queries (supplier-cash.js:14)", repeat: 10, run: () => supplierCashPaidForDay(db, shopId, dayOf((turn += 1) % 300)) },
  reversalCount: { what: "Was a payment on this purchase reversed? (sync.service.js:3297)", repeat: 30, run: () => db.financialLedger.count({ where: { ...settlementsWhere, purchaseBillId: onePaid() } }) },
  supplierStatement: { what: "Statement of the largest supplier, 500 lines (suppliers.service.js:157)", narrow: true, repeat: 6, run: () => getSupplierStatement(shopId, supplierId) },
  bankReconciliation: { what: "Bank screen, 50 statement lines of one month (bank-reconciliation.service.js:682)", narrow: true, repeat: 4, run: () => getBankReconciliation(shopId, { limit: 50 }) },
};

async function setIndex(kind) {
  for (const index of Object.values(INDEXES)) await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "${index.name}"`);
  if (kind !== "none") await db.$executeRawUnsafe(INDEXES[kind].create);
}
const variantsOf = (spec) => (spec.narrow ? [false, true] : [false]);
const label = (index, narrow) => (index === "none" ? (narrow ? "narrow" : "baseline") : `${index}${narrow ? "+narrow" : ""}`);

const out = Object.fromEntries(Object.entries(CASES).map(([key, spec]) => [key, { what: spec.what, variants: {} }]));

if (mode === "first") {
  // The first read after the pages have left PostgreSQL's memory. The operating system may still
  // hold them, so the number of pages read is the finding and the time is the best case.
  await db.$executeRawUnsafe(`CREATE UNLOGGED TABLE lc_other (id int PRIMARY KEY, pad text STORAGE PLAIN)`);
  await db.$executeRawUnsafe(`INSERT INTO lc_other SELECT n, repeat('x', 7000) FROM generate_series(1, 20000) n`);
  const readOtherData = () => db.$transaction([
    db.$executeRawUnsafe("SET LOCAL enable_seqscan = off"), db.$executeRawUnsafe("SET LOCAL enable_bitmapscan = off"),
    ...Array.from({ length: 3 }, () => db.$queryRawUnsafe("SELECT sum(length(pad)) FROM lc_other WHERE id > 0")),
  ]);
  for (const index of ["none", "full"]) {
    await setIndex(index);
    for (const key of ["pullOnePurchase", "pullThousandPurchases", "supplierStatement"]) {
      const runs = [];
      for (let round = 0; round < 5; round += 1) {
        await readOtherData();
        const plans = await wire.explain(/FROM "public"\."FinancialLedger"/, CASES[key].run);
        runs.push({ read: plans.reduce((sum, { plan }) => sum + pages(plan).read, 0), hit: plans.reduce((sum, { plan }) => sum + pages(plan).hit, 0), ms: plans.reduce((sum, { plan }) => sum + plan["Execution Time"], 0) });
      }
      runs.sort((left, right) => left.ms - right.ms);
      out[key].variants[label(index, false)] = { runs: runs.length, pagesReadMedian: runs.map((run) => run.read).sort((l, r) => l - r)[2], medianMs: Number(runs[2].ms.toFixed(2)), worstMs: Number(runs.at(-1).ms.toFixed(2)) };
    }
  }
  await db.$executeRawUnsafe("DROP TABLE lc_other");
} else if (counted) {
  for (const index of ["none", "full", "partial"]) {
    await setIndex(index);
    for (const [key, spec] of Object.entries(CASES)) for (const narrow of variantsOf(spec)) {
      turn = 0;
      const flag = narrow ? { narrow } : {};
      const { statements } = await withFlags(flag, () => wire.record(spec.run));
      turn = 0;
      const plans = await withFlags(flag, () => wire.explain(/FROM "public"\."FinancialLedger"/, spec.run));
      const ledger = statements.filter((row) => row.kind === "ledgerRows");
      out[key].variants[label(index, narrow)] = {
        ...tally(statements), ledgerStatements: ledger.length, ledgerRowsSent: ledger.reduce((sum, row) => sum + row.rows, 0), ledgerBytesSent: ledger.reduce((sum, row) => sum + row.bytes, 0),
        ledgerPagesTouched: plans.reduce((sum, { plan }) => sum + pages(plan).total, 0),
        ...(narrow ? {} : { plans: plans.map(({ plan }) => anonymousPlan(plan)) }),
      };
    }
  }
} else {
  const rounds = Number(process.env.LEDGER_COST_ROUNDS || 6);
  const times = {}; const loads = []; const cached = {};
  for (let round = 0; round < rounds; round += 1) {
    for (const index of round % 2 ? ["full", "none"] : ["none", "full"]) {
      await setIndex(index);
      loads.push(load()[0]);
      for (const [key, spec] of Object.entries(CASES)) {
        for (const narrow of variantsOf(spec)) await withFlags(narrow ? { narrow } : {}, spec.run); // warm, not timed
        for (let i = 0; i < spec.repeat; i += 1) {
          const order = i % 2 ? variantsOf(spec).toReversed() : variantsOf(spec);
          for (const narrow of order) ((times[key] ??= {})[label(index, narrow)] ??= []).push(await withFlags(narrow ? { narrow } : {}, () => timed(spec.run)));
        }
      }
      // Whether PostgreSQL kept planning for the values sent or settled on one plan for all of them.
      const [use] = await db.$queryRawUnsafe(`SELECT sum(generic_plans)::int AS generic, sum(custom_plans)::int AS custom FROM pg_prepared_statements WHERE statement LIKE '%"FinancialLedger"%'`);
      cached[index] = use;
    }
  }
  for (const [key, variants] of Object.entries(times)) for (const [variant, list] of Object.entries(variants)) out[key].variants[variant] = summary(list);
  out.load = { min: Math.min(...loads), max: Math.max(...loads) }; out.preparedPlans = cached;
}
await setIndex("none");
fs.writeFileSync(process.env.LEDGER_COST_OUT, JSON.stringify(out, null, 2));
await close();

async function bankStatement(shop) {
  if (await db.bankStatementImport.count({ where: { shopId: shop } })) return;
  const at = (day) => new Date(lastDay.getTime() - day * 86_400_000);
  await db.bankStatementImport.create({ data: {
    shopId: shop, accountType: "upi", accountName: "Synthetic", fileName: "synthetic.csv", statementFrom: at(30), statementTo: at(0), rowCount: 50, importedCount: 50, duplicateCount: 0, fingerprint: "synthetic",
    transactions: { create: Array.from({ length: 50 }, (_, i) => ({ shopId: shop, rowNumber: i + 1, transactionDate: at(i % 30), description: `UPI ${i}`, direction: "credit", amountPaise: BigInt(5000 + i * 911), fingerprint: `line-${i}` })) },
  } });
}
