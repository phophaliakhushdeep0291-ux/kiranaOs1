// Synthetic shops, written by the database itself so that a year of trade takes seconds.
//
// No real shop's numbers are known. Every rate below is an assumption, and is repeated in the
// report. Rows are written in time order across all shops, as real trade would write them, so
// one shop's supplier payments end up spread over the whole table.
import { activateTestSubscription, createProduct, createTenant } from "../../tests/integration/factories.js";

export const DAYS = 365;
export const PROFILES = {
  small: { billsPerDay: 40, purchasesPerDay: 2, paymentsPerDay: 1, suppliers: 15 },
  busy: { billsPerDay: 200, purchasesPerDay: 10, paymentsPerDay: 6, suppliers: 40 },
};
export const RULES = {
  udharBills: "1 in 5", gstBills: "1 in 2", billRows: "4 without GST, 6 with",
  purchasesPaidInFull: "1 in 3", purchasesPartPaid: "1 in 3 (30% in cash)", purchasesOnCredit: "1 in 3",
  supplierPayments: "10% of a bill from the last 30 days that still has money due",
  reversedPayments: "1 in 50", largestSupplier: "about 1 purchase in 5 (square-law spread)",
  closedPeriods: "every month before the current one",
};

// 25 characters that start with the time, like the cuid Prisma makes, so the indexes fill in the same way.
const FUNCTIONS = [
  `CREATE OR REPLACE FUNCTION lc_id(at timestamp, n bigint, salt text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT 'c' || lpad(to_hex((extract(epoch FROM at) * 1000)::bigint), 11, '0') || lpad(to_hex(n & 65535), 4, '0') || substr(md5(salt || n::text), 1, 9) $$`,
  `CREATE OR REPLACE FUNCTION lc_iso(at timestamp) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$`,
  `CREATE OR REPLACE FUNCTION lc_quote(value text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE WHEN value IS NULL THEN 'null' ELSE '"' || value || '"' END $$`,
  // A shop's n-th purchase and payment, from the number alone, so that a payment can name its purchase.
  `CREATE OR REPLACE FUNCTION lc_at(start timestamp, n bigint, per_day int) RETURNS timestamp LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT start + (n / per_day) * interval '1 day' + interval '4 hours' + (n % per_day) * (interval '12 hours' / per_day) $$`,
  `CREATE OR REPLACE FUNCTION lc_purchase_paise(n bigint) RETURNS bigint LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT (500 + (n * 6553) % 9500) * 100 $$`,
  `CREATE OR REPLACE FUNCTION lc_paid_buying(n bigint) RETURNS bigint LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE n % 3 WHEN 0 THEN lc_purchase_paise(n) WHEN 1 THEN lc_purchase_paise(n) * 3 / 10 ELSE 0 END $$`,
];

export async function createShops(db, { profile, count, ensureSystemAccounts, resolveOperationalLocation }) {
  for (const statement of FUNCTIONS) await db.$executeRawUnsafe(statement);
  await db.$executeRawUnsafe(`CREATE UNLOGGED TABLE IF NOT EXISTS lc_shop (n int, "shopId" text, "locationId" text, suppliers text[], customers text[], products text[])`);
  const shops = [];
  for (let n = 0; n < count; n += 1) {
    const tenant = await createTenant(db, { shopName: `Synthetic shop ${n + 1}` });
    const shopId = tenant.shop.id;
    await activateTestSubscription(db, shopId);
    const location = await resolveOperationalLocation(shopId);
    await ensureSystemAccounts(shopId, db);
    await db.supplier.createMany({ data: Array.from({ length: PROFILES[profile].suppliers }, (_, i) => ({ shopId, name: `Supplier ${i + 1}` })) });
    await db.customer.createMany({ data: Array.from({ length: 50 }, (_, i) => ({ shopId, name: `Customer ${i + 1}` })) });
    const products = [];
    for (let i = 0; i < 20; i += 1) products.push((await createProduct(db, shopId, { name: `Product ${i + 1}`, stockBaseQty: 100000 })).id);
    const ids = async (model) => (await db[model].findMany({ where: { shopId }, orderBy: { name: "asc" }, select: { id: true } })).map((row) => row.id);
    await db.$executeRawUnsafe(`INSERT INTO lc_shop VALUES ($1::int, $2, $3, $4::text[], $5::text[], $6::text[])`, n, shopId, location.id, await ids("supplier"), await ids("customer"), products);
    shops.push({ shopId, tenant, products });
  }
  return shops;
}

const LEDGER_COLUMNS = `"id","shopId","customerId","supplierId","billId","paymentId","purchaseBillId","sourceType","sourceId","entryType","direction","amountPaise","paymentMode","businessDate","idempotencyKey","evidenceJson","createdAt"`;

/** The rows of `days` days from day `day`, every shop together, in time order. */
function ledgerChunk({ billsPerDay, purchasesPerDay, paymentsPerDay }, start, day, days) {
  const from = `'${start}'::timestamp`;
  const series = (perDay) => `generate_series(${day * perDay}::bigint, ${(day + days) * perDay - 1}::bigint)`;
  return `
  WITH bill AS (
    SELECT s."shopId", b.n, b.at, lc_id(b.at, b.n, 'bill' || s.n) AS id, (5000 + (b.n * 7919) % 95000) AS paise,
      b.n % 5 = 0 AS udhar, b.n % 2 = 0 AS gst, CASE WHEN b.n % 9 < 5 THEN 'cash' ELSE 'upi' END AS mode,
      CASE WHEN b.n % 5 = 0 THEN s.customers[1 + (b.n % 50)] END AS customer
    FROM lc_shop s CROSS JOIN (SELECT n, lc_at(${from}, n, ${billsPerDay}) AS at FROM ${series(billsPerDay)} n) b
  ), purchase AS (
    SELECT s."shopId", p.n, p.at, lc_id(p.at, p.n, 'purchase' || s.n) AS id, lc_purchase_paise(p.n) AS paise, lc_paid_buying(p.n) AS paid,
      s.suppliers[1 + floor(cardinality(s.suppliers) * power(((p.n * 7919) % 1000) / 1000.0, 2))::int] AS supplier
    FROM lc_shop s CROSS JOIN (SELECT n, lc_at(${from}, n, ${purchasesPerDay}) AS at FROM ${series(purchasesPerDay)} n) p
  ), payment AS (
    SELECT s."shopId", s.n AS shop, q.n, q.at, t.target,
      'supplier_payment_' || md5('payment' || s.n || ':' || q.n) AS payment_id, lc_id(q.at, q.n, 'payment' || s.n) AS ledger_id,
      lc_id(lc_at(${from}, t.target, ${purchasesPerDay}), t.target, 'purchase' || s.n) AS purchase_id, lc_purchase_paise(t.target) / 10 AS paise,
      s.suppliers[1 + floor(cardinality(s.suppliers) * power(((t.target * 7919) % 1000) / 1000.0, 2))::int] AS supplier,
      CASE q.n % 3 WHEN 0 THEN 'cash' WHEN 1 THEN 'upi' ELSE 'bank' END AS mode
    FROM lc_shop s CROSS JOIN (SELECT n, lc_at(${from}, n, ${paymentsPerDay}) + interval '7 minutes' AS at FROM ${series(paymentsPerDay)} n) q
    CROSS JOIN LATERAL (SELECT (q.n / ${paymentsPerDay}) * ${purchasesPerDay} AS bought) b
    CROSS JOIN LATERAL (SELECT greatest(0, b.bought - 3 - (q.n * 104729) % greatest(1, least(b.bought, ${purchasesPerDay * 30}))) AS near) w
    CROSS JOIN LATERAL (SELECT w.near - w.near % 3 + 1 + q.n % 2 AS target) t
    WHERE b.bought > 0
  ), rows AS (
    SELECT b.at, 0 AS part, r.k, b."shopId", b.customer, NULL AS supplier, b.id AS bill, CASE WHEN r.k = 1 AND NOT b.udhar THEN lc_id(b.at, b.n, 'tender') END AS payment, NULL AS purchase,
      'bill' AS source_type, b.id AS source_id, r.entry, r.direction, r.paise, CASE WHEN r.k = 1 THEN CASE WHEN b.udhar THEN 'credit' ELSE b.mode END END AS mode,
      'bill:' || b.id || ':' || r.entry || CASE WHEN r.k = 1 AND NOT b.udhar THEN ':' || lc_id(b.at, b.n, 'tender') ELSE '' END AS key, NULL AS evidence, NULL AS fixed_id
    FROM bill b CROSS JOIN LATERAL (VALUES
      (0, 'sale', 'credit', b.paise), (1, CASE WHEN b.udhar THEN 'udhar_debit' ELSE b.mode || '_in' END, 'debit', b.paise),
      (2, 'cost_of_goods_sold', 'debit', b.paise * 4 / 5), (3, 'inventory_sale', 'credit', b.paise * 4 / 5),
      (4, 'gst_output', 'credit', b.paise * 5 / 105), (5, 'gst_sales_reclassification', 'debit', b.paise * 5 / 105)) AS r(k, entry, direction, paise)
    WHERE r.k < 4 OR b.gst
    UNION ALL
    SELECT p.at, 1, r.k, p."shopId", NULL, p.supplier, NULL, NULL, p.id, 'purchase', p.id, r.entry, r.direction, r.paise, CASE WHEN r.k = 1 THEN 'cash' END, 'purchase:' || p.id || ':' || r.entry, NULL, NULL
    FROM purchase p CROSS JOIN LATERAL (VALUES (0, 'inventory_purchase', 'debit', p.paise), (1, 'cash_out', 'credit', p.paid), (2, 'supplier_payable', 'credit', p.paise - p.paid)) AS r(k, entry, direction, paise)
    WHERE r.paise > 0
    UNION ALL
    SELECT q.at, 2, 0, q."shopId", NULL, q.supplier, NULL, NULL, q.purchase_id, 'supplier_payment', q.payment_id, 'supplier_payment', 'debit', q.paise, q.mode, 'supplier-payment-id:' || q.payment_id,
      '{"version":1,"paymentDetailsHash":"' || md5(q.payment_id) || md5(q.purchase_id) || '","capturedAt":"' || lc_iso(q.at) || '","sourceType":"supplier_payment","sourceId":"' || q.payment_id || '","purchaseBillId":"' || q.purchase_id || '","supplierId":"' || q.supplier || '","entryType":"supplier_payment","amountPaise":"' || q.paise || '","paymentMode":"' || q.mode || '"}', q.ledger_id
    FROM payment q
    UNION ALL
    SELECT q.at + interval '1 hour', 3, 0, q."shopId", NULL, q.supplier, NULL, NULL, q.purchase_id, 'supplier_payment_reversal', q.ledger_id, 'supplier_payment', 'credit', -q.paise, q.mode, 'supplier-payment-reversal-of:' || q.ledger_id,
      '{"version":1,"capturedAt":"' || lc_iso(q.at + interval '1 hour') || '","sourceType":"supplier_payment_reversal","sourceId":"' || q.ledger_id || '","purchaseBillId":"' || q.purchase_id || '","supplierId":"' || q.supplier || '","entryType":"supplier_payment","amountPaise":"-' || q.paise || '","paymentMode":"' || q.mode || '","offlineSyncEventId":"event-' || md5(q.ledger_id) || '"}', NULL
    FROM payment q WHERE q.n % 50 = 49
  ), numbered AS (
    SELECT rows.*, row_number() OVER (ORDER BY at, "shopId", part, source_id, k) AS place FROM rows
  )
  INSERT INTO "FinancialLedger" (${LEDGER_COLUMNS})
  SELECT coalesce(fixed_id, lc_id(at, place, 'row')), "shopId", customer, supplier, bill, payment, purchase, source_type, source_id, entry, direction, paise, mode, at, key,
    coalesce(evidence, '{"version":1,"capturedAt":"' || lc_iso(at) || '","sourceType":"' || source_type || '","sourceId":"' || source_id || '","billId":' || lc_quote(bill) || ',"paymentId":' || lc_quote(payment)
      || ',"purchaseBillId":' || lc_quote(purchase) || ',"entryType":"' || entry || '","direction":"' || direction || '","amountPaise":"' || paise || '","paymentMode":' || lc_quote(mode) || '}'), at
  FROM numbered ORDER BY place`;
}

export async function fillLedger(db, { profile, start, days = DAYS, chunk = 28 }) {
  for (let day = 0; day < days; day += chunk) {
    await db.$executeRawUnsafe(ledgerChunk(PROFILES[profile], start, day, Math.min(chunk, days - day)));
  }
}

/** Purchase rows whose paid and due agree with the ledger just written. */
export async function fillPurchases(db, { profile, start, days = DAYS }) {
  const { purchasesPerDay } = PROFILES[profile];
  await db.$executeRawUnsafe(`
    WITH settled AS (
      SELECT "shopId", "purchaseBillId" AS id, sum("amountPaise")::bigint AS paise FROM "FinancialLedger"
      WHERE "sourceType" IN ('supplier_payment', 'supplier_payment_reversal') GROUP BY 1, 2
    ), purchase AS (
      SELECT s.*, p.n AS no, p.at, lc_id(p.at, p.n, 'purchase' || s.n) AS id, lc_purchase_paise(p.n) AS bill, lc_paid_buying(p.n) AS paid,
        1 + floor(cardinality(s.suppliers) * power(((p.n * 7919) % 1000) / 1000.0, 2))::int AS supplier
      FROM lc_shop s CROSS JOIN (SELECT n, lc_at('${start}'::timestamp, n, ${purchasesPerDay}) AS at FROM generate_series(0::bigint, ${days * purchasesPerDay - 1}::bigint) n) p
    ), money AS (SELECT p.*, p.paid + coalesce(x.paise, 0) AS total_paid FROM purchase p LEFT JOIN settled x ON x."shopId" = p."shopId" AND x.id = p.id)
    INSERT INTO "PurchaseHistory" ("id","shopId","locationId","productId","supplierId","supplierName","qtyBase","pricePerRateUnit","pricePerRateUnitPaise","totalCost","totalCostPaise","billAmount","billAmountPaise","invoiceNumber",
      "purchasePaymentStatus","purchasePaymentMode","purchasePaidAmount","purchasePaidAmountPaise","purchaseDueAmount","purchaseDueAmountPaise","createdAt","updatedAt")
    SELECT id, "shopId", "locationId", products[1 + no % 20], suppliers[supplier], 'Supplier ' || supplier, 10, bill / 1000.0, bill / 10, bill / 100.0, bill, bill / 100.0, bill, 'INV-' || no,
      CASE WHEN total_paid >= bill THEN 'paid' WHEN total_paid > 0 THEN 'partial' ELSE 'due' END, CASE WHEN paid > 0 THEN 'cash' END, total_paid / 100.0, total_paid, (bill - total_paid) / 100.0, bill - total_paid, at, at
    FROM money ORDER BY at, "shopId"`);
}

/** One journal per source for one shop, as postFinancialLedgerRows writes them. */
export async function fillJournals(db, shopId) {
  await db.$executeRawUnsafe(`
    INSERT INTO "JournalEntry" ("id","shopId","sourceType","sourceId","businessDate","description","evidenceJson","postedAt","createdAt")
    SELECT lc_id("businessDate", row_number() OVER (ORDER BY "businessDate", "sourceId"), 'journal'), "shopId", "sourceType", "sourceId" || ':' || substr(md5("sourceId"), 1, 24), "businessDate", "sourceType" || ':' || "sourceId",
      '{"version":2,"projectionVersion":"general-ledger-v1","originalSourceId":"' || "sourceId" || '","batchSourceId":"' || "sourceId" || ':' || substr(md5("sourceId"), 1, 24) || '","ledgerRowIds":' || json_agg("id")::text || ',"ledgerIdempotencyKeys":' || json_agg("idempotencyKey")::text || '}', "businessDate", "businessDate"
    FROM "FinancialLedger" WHERE "shopId" = $1 GROUP BY "shopId", "sourceType", "sourceId", "businessDate" ORDER BY "businessDate"`, shopId);
  await db.$executeRawUnsafe(`
    INSERT INTO "JournalLine" ("id","shopId","journalEntryId","accountId","financialLedgerId","lineNumber","debitPaise","creditPaise","evidenceJson","createdAt")
    SELECT lc_id(l."businessDate", row_number() OVER (ORDER BY l."businessDate", l."id", m.side), 'line'), l."shopId", j."id", a."id", l."id", row_number() OVER (PARTITION BY j."id" ORDER BY l."id", m.side),
      CASE WHEN m.side = 'debit' THEN abs(l."amountPaise") ELSE 0 END, CASE WHEN m.side = 'credit' THEN abs(l."amountPaise") ELSE 0 END,
      '{"version":1,"projectionVersion":"general-ledger-v1","accountCode":"' || m.code || '"}', l."businessDate"
    FROM "FinancialLedger" l
    JOIN "JournalEntry" j ON j."shopId" = l."shopId" AND j."sourceType" = l."sourceType" AND j."sourceId" = l."sourceId" || ':' || substr(md5(l."sourceId"), 1, 24)
    CROSS JOIN LATERAL (
      SELECT CASE l."entryType" WHEN 'sale' THEN '4000' WHEN 'cash_in' THEN '1000' WHEN 'upi_in' THEN '1010' WHEN 'udhar_debit' THEN '1100' WHEN 'cost_of_goods_sold' THEN '5000' WHEN 'inventory_sale' THEN '1200'
        WHEN 'gst_output' THEN '2200' WHEN 'gst_sales_reclassification' THEN '4000' WHEN 'inventory_purchase' THEN '1200' WHEN 'cash_out' THEN '1000' WHEN 'supplier_payable' THEN '2000' END AS code, l."direction" AS side
      WHERE l."entryType" <> 'supplier_payment'
      UNION ALL SELECT '2000', CASE WHEN l."amountPaise" > 0 THEN 'debit' ELSE 'credit' END WHERE l."entryType" = 'supplier_payment'
      UNION ALL SELECT CASE l."paymentMode" WHEN 'upi' THEN '1010' WHEN 'bank' THEN '1020' ELSE '1000' END, CASE WHEN l."amountPaise" > 0 THEN 'credit' ELSE 'debit' END WHERE l."entryType" = 'supplier_payment'
    ) m
    JOIN "ChartOfAccount" a ON a."shopId" = l."shopId" AND a."code" = m.code
    WHERE l."shopId" = $1 ORDER BY l."businessDate"`, shopId);
}

/** Twelve monthly periods, all but the current one closed. */
export async function fillPeriods(db, shopId, now) {
  for (let back = 12; back >= 0; back -= 1) {
    const startsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    const endsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back + 1, 1) - 1);
    await db.accountingPeriod.create({ data: { shopId, name: startsAt.toISOString().slice(0, 7), startsAt, endsAt, ...(back ? { status: "closed", closedAt: endsAt } : {}) } });
  }
}

/** Shops that differ only in how many supplier payments they have, each payment on a page of its own. */
export async function fillSweep(db, { counts, start }) {
  for (const statement of FUNCTIONS) await db.$executeRawUnsafe(statement);
  const filler = (await createTenant(db, { shopName: "Synthetic filler" })).shop.id;
  const shops = [];
  for (const count of counts) shops.push({ count, shopId: (await createTenant(db, { shopName: `Synthetic ${count}` })).shop.id });
  for (const { count, shopId } of shops) {
    await db.$executeRawUnsafe(`
      INSERT INTO "FinancialLedger" (${LEDGER_COLUMNS})
      SELECT lc_id(at, n * 16 + k, $1), CASE WHEN k = 0 THEN $1 ELSE $2 END, NULL, CASE WHEN k = 0 THEN 'supplier-' || n % 40 END, CASE WHEN k > 0 THEN lc_id(at, n * 16 + k, 'b' || $1) END, NULL,
        CASE WHEN k = 0 THEN 'purchase-' || lpad((n * 2 / 3)::text, 20, '0') END, CASE WHEN k = 0 THEN 'supplier_payment' ELSE 'bill' END, CASE WHEN k = 0 THEN 'supplier_payment_' || md5($1 || n) ELSE lc_id(at, n * 16 + k, 'b' || $1) END,
        CASE WHEN k = 0 THEN 'supplier_payment' ELSE 'sale' END, 'debit', 10000 + n, 'cash', at, 'sweep:' || $1 || ':' || n || ':' || k, '{"version":1,"pad":"' || repeat('x', 400) || '"}', at
      FROM (SELECT n, '${start}'::timestamp + n * interval '1 minute' AS at FROM generate_series(1::bigint, ${count}::bigint) n) p CROSS JOIN generate_series(0, 8) k ORDER BY n, k`, shopId, filler);
  }
  return shops;
}

/**
 * Runs `work` with the secondary indexes and foreign keys of the big tables taken away, then puts
 * the same definitions back. Filling is several times faster. The indexes come back tightly packed,
 * so their sizes here are the smallest they would be in a real shop.
 */
export async function withoutIndexes(db, tables, work) {
  for (const setting of ["synchronous_commit = off", "jit = off", "work_mem = '48MB'", "maintenance_work_mem = '128MB'"]) await db.$executeRawUnsafe(`SET ${setting}`);
  const keys = await db.$queryRawUnsafe(`SELECT conrelid::regclass::text AS "table", quote_ident(conname) AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE contype = 'f' AND conrelid = ANY($1::text[]::regclass[])`, tables);
  const indexes = await db.$queryRawUnsafe(`SELECT indexrelid::regclass::text AS name, pg_get_indexdef(indexrelid) AS definition FROM pg_index WHERE NOT indisprimary AND indrelid = ANY($1::text[]::regclass[])`, tables);
  for (const { table, name } of keys) await db.$executeRawUnsafe(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
  for (const { name } of indexes) await db.$executeRawUnsafe(`DROP INDEX ${name}`);
  await work();
  for (const { definition } of indexes) await db.$executeRawUnsafe(definition);
  for (const { table, name, definition } of keys) await db.$executeRawUnsafe(`ALTER TABLE ${table} ADD CONSTRAINT ${name} ${definition}`);
}

export async function settle(db, tables = ["FinancialLedger", "PurchaseHistory", "JournalEntry", "JournalLine", "AccountingPeriod", "ChartOfAccount", "Shop", "Product", "Supplier", "ChangeLog"]) {
  for (const table of tables) await db.$executeRawUnsafe(`VACUUM (ANALYZE) "${table}"`);
}
