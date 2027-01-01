// The candidate index, in the two forms measured. Neither is in the schema or in a migration.
const columns = `"FinancialLedger" ("shopId", "purchaseBillId", "sourceType")`;

export const INDEXES = {
  full: { name: "lc_ledger_purchase_full", create: `CREATE INDEX "lc_ledger_purchase_full" ON ${columns}` },
  // Most ledger rows are bills and name no purchase. Leaving them out keeps the index small.
  partial: { name: "lc_ledger_purchase_partial", create: `CREATE INDEX "lc_ledger_purchase_partial" ON ${columns} WHERE "purchaseBillId" IS NOT NULL` },
};
