// Module loader hooks: apply the candidate changes to the application source in memory, as it
// is loaded. No file is written. Every edit must match exactly once, so a later change to the
// source stops the run instead of quietly measuring the wrong thing.
//
// Each edit is switched by `globalThis.__ledgerCost`, so old and new can take turns inside one
// process, on one connection, under the same load.
//
// Two candidates have since been made in the application itself: the narrow select of a pull and
// the period check once per date. With their flag off, these edits put the former code back, so
// "baseline" still means the code the report measured (commit 3a199cb5).

const FLAG = "globalThis.__ledgerCost?.";

const EDITS = {
  "/src/modules/sync/sync.service.js": [
    // Made: only the nine columns the pull uses, instead of all 22.
    [
      `    select: { id: true, sourceType: true, sourceId: true, purchaseBillId: true, supplierId: true, amountPaise: true, paymentMode: true, businessDate: true, createdAt: true },
  });
  const byPurchase = new Map();`,
      `    ...(${FLAG}narrow ? { select: { id: true, sourceType: true, sourceId: true, purchaseBillId: true, supplierId: true, amountPaise: true, paymentMode: true, businessDate: true, createdAt: true } } : {}),
  });
  const byPurchase = new Map();`,
    ],
    // Not a candidate: lets the measuring script call this one function on its own.
    ["async function attachSupplierPayments(", "export async function attachSupplierPayments("],
  ],
  "/src/modules/suppliers/suppliers.service.js": [
    // Candidate: the ten columns the supplier statement uses.
    [
      "      take: (Number(limit) * 4) + 1,\n",
      `      take: (Number(limit) * 4) + 1,
      ...(${FLAG}narrow ? { select: { id: true, sourceType: true, sourceId: true, purchaseBillId: true, businessDate: true, createdAt: true, entryType: true, amountPaise: true, paymentMode: true } } : {}),\n`,
    ],
  ],
  "/src/modules/finance/bank-reconciliation.service.js": [
    // Candidate: this screen reads evidenceJson for furniture orders, so it has to stay.
    [
      "      take: 5_001,\n",
      `      take: 5_001,
      ...(${FLAG}narrow ? { select: { id: true, sourceType: true, sourceId: true, billId: true, paymentId: true, purchaseBillId: true, businessDate: true, entryType: true, amountPaise: true, paymentMode: true, evidenceJson: true } } : {}),\n`,
    ],
  ],
  "/src/modules/finance/general-ledger.service.js": [
    // Made: within one posting, look a business date up once. The shop lock taken by the first
    // look-up is held until commit, so no other transaction can close a period in between.
    // `firstDateOnly` is a deliberately WRONG version, to show that the checks notice one.
    [
      "  for (const businessDate of businessDates.values()) await assertPeriodOpen(shopId, businessDate, client);\n",
      `  if (${FLAG}firstDateOnly) await assertPeriodOpen(shopId, new Date(rows[0].businessDate), client);
  else if (${FLAG}periodOnce) for (const businessDate of businessDates.values()) await assertPeriodOpen(shopId, businessDate, client);
  else for (const row of rows) await assertPeriodOpen(shopId, new Date(row.businessDate), client);\n`,
    ],
    // Not a candidate: tells the measuring script when a posting starts and ends.
    [
      "export async function postFinancialLedgerRows(client, rows) {\n",
      `export async function postFinancialLedgerRows(client, rows) {
  const finished = ${FLAG}onPosting?.(rows);
  try { return await postLedgerRowsUntimed(client, rows); } finally { finished?.(); }
}
async function postLedgerRowsUntimed(client, rows) {\n`,
    ],
    // Not candidates: they tell the measuring script which part of a posting begins.
    ["  const market = client.shop ?", `  ${FLAG}onPart?.("shopRead");\n  const market = client.shop ?`],
    ["  await lockAccountingShop(shopId, client);\n  const locked =", `  ${FLAG}onPart?.("shopLock");\n  await lockAccountingShop(shopId, client);\n  ${FLAG}onPart?.("periodChecks");\n  const locked =`],
    ["  const createdRows = [];\n", `  ${FLAG}onPart?.("ledgerRows");\n  const createdRows = [];\n`],
    ["  let accounts = await client.chartOfAccount", `  ${FLAG}onPart?.("accounts");\n  let accounts = await client.chartOfAccount`],
    ["  for (const sourceRows of groups.values()) {\n    const source = sourceRows[0];\n", `  ${FLAG}onPart?.("journal");\n  for (const sourceRows of groups.values()) {\n    const source = sourceRows[0];\n`],
  ],
};

export function load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  const file = Object.keys(EDITS).find((suffix) => url.endsWith(suffix));
  if (!file) return loaded;
  let source = String(loaded.source);
  for (const [before, after] of EDITS[file]) {
    if (source.split(before).length !== 2) throw new Error(`ledger-cost: the source of ${file} has changed; expected exactly one\n${before}`);
    source = source.replace(before, () => after);
  }
  return { ...loaded, source };
}
