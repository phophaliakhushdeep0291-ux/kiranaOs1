// What every candidate must keep: node stage-behaviour.mjs <database filled by stage-fill>
//
// Each check runs on the present code and on each candidate, and compares the answers. One extra
// "candidate" is wrong on purpose: if the checks did not catch it, they would prove nothing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createProduct, createTenant, unique } from "../../tests/integration/factories.js";
import { openApp, withFlags } from "./app.mjs";
import { INDEXES } from "./indexes.mjs";
import { openAdmin } from "./server.mjs";

const [name] = process.argv.slice(2);
const { db, close } = await openApp(name, { connections: 5 });
const watcher = openAdmin(name);
const { attachSupplierPayments, pullSince, pushOfflineActions } = await import("../../src/modules/sync/sync.service.js");
const { settledPaiseByPurchase } = await import("../../src/modules/suppliers/purchase-money.js");
const { supplierCashPaidForDay } = await import("../../src/modules/reports/supplier-cash.js");
const { getSupplierStatement } = await import("../../src/modules/suppliers/suppliers.service.js");
const { getBankReconciliation } = await import("../../src/modules/finance/bank-reconciliation.service.js");
const { closeAccountingPeriod, createAccountingPeriod, getTrialBalance, postFinancialLedgerRows } = await import("../../src/modules/finance/general-ledger.service.js");
const { postBillCreatedLedger } = await import("../../src/modules/finance/financial-ledger.service.js");
const { resolveOperationalLocation } = await import("../../src/modules/stores/location-context.service.js");
const { serializableTransaction } = await import("../../src/lib/transactions.js");

const plain = (value) => JSON.stringify(value, (_, item) => (typeof item === "bigint" ? `${item}n` : item instanceof Map ? [...item] : item));
const digest = (value) => createHash("sha256").update(plain(value)).digest("hex").slice(0, 16);
async function setIndex(kind) {
  for (const index of Object.values(INDEXES)) await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "${index.name}"`);
  if (kind) await db.$executeRawUnsafe(INDEXES[kind].create);
}
const VARIANTS = {
  baseline: {}, narrow: { flags: { narrow: true } }, indexFull: { index: "full" }, indexPartial: { index: "partial" },
  indexPartialAndNarrow: { index: "partial", flags: { narrow: true } }, periodOnce: { flags: { periodOnce: true } },
  everything: { index: "partial", flags: { narrow: true, periodOnce: true } },
};
const out = { sameAnswers: {}, paymentsAndReversals: {}, closedPeriod: {} };

// 1. The same history, statement, closing and bank screen for a whole shop-year.
const [{ shopId: yearShop }] = await db.$queryRawUnsafe(`SELECT "shopId" FROM lc_shop WHERE n = 0`);
const purchases = await db.purchaseHistory.findMany({ where: { shopId: yearShop }, orderBy: { id: "asc" } });
const suppliers = await db.supplier.findMany({ where: { shopId: yearShop }, orderBy: { name: "asc" }, take: 5 });
async function yearAnswers() {
  const history = [];
  for (let at = 0; at < purchases.length; at += 1000) history.push(...await attachSupplierPayments(yearShop, purchases.slice(at, at + 1000)));
  const settled = [...await settledPaiseByPurchase(db, yearShop, purchases.map((row) => row.id))].sort();
  const closings = [];
  for (let day = 0; day < 20; day += 1) { const start = new Date(purchases.at(-1).createdAt.getTime() - day * 86_400_000); closings.push(await supplierCashPaidForDay(db, yearShop, { start, end: new Date(start.getTime() + 86_399_999) })); }
  const statements = [];
  for (const supplier of suppliers) statements.push(await getSupplierStatement(yearShop, supplier.id, { limit: 500 }));
  return { purchases: history.length, payments: history.reduce((sum, row) => sum + row.supplierPayments.length, 0), history: digest(history), settled: digest(settled), closings: digest(closings), statements: digest(statements), bank: digest(await getBankReconciliation(yearShop, { limit: 50 })) };
}

// 2. Payments and reversals on one purchase, through the sync push, two of them in the same millisecond.
async function paymentsAndReversals() {
  const { shop, owner, ownerPin } = await createTenant(db);
  const shopId = shop.id; const product = await createProduct(db, shopId, { stockBaseQty: 0 });
  await resolveOperationalLocation(shopId);
  const user = { userId: owner.id, role: "owner", shopId, deviceId: "till-1" };
  const push = async (type, entity, id, payload) => (await pushOfflineActions(shopId, [{ eventId: `event-${id}`, clientEventId: `event-${id}`, type, operation_type: type, entity_type: entity, entity_id: id, ownerPin, payload }], user)).results[0];
  const movementId = unique("stock_purchase");
  const bought = await push("STOCK_PURCHASE", "inventory_movement", movementId, { movementId, clientMovementId: movementId, idempotencyKey: movementId, productId: product.id, quantity: 2, enteredUnit: "piece", supplierName: "Acme", invoiceNumber: "INV-1", billAmount: 1000, purchasePaymentStatus: "partial", purchasePaidAmount: 300, purchaseDueAmount: 700, purchasePaymentMode: "cash" });
  const purchaseHistoryId = bought.purchaseHistoryId; const names = new Map(); const steps = [];
  const note = async (label, result) => {
    const [row] = await attachSupplierPayments(shopId, [await db.purchaseHistory.findUniqueOrThrow({ where: { id: purchaseHistoryId } })]);
    const settled = (await settledPaiseByPurchase(db, shopId, [purchaseHistoryId])).get(purchaseHistoryId) ?? 0n;
    steps.push({ label, answer: result.status === "synced" ? "synced" : result.code, paid: row.purchasePaidAmount, due: row.purchaseDueAmount, status: row.purchasePaymentStatus, settledPaise: Number(settled),
      order: row.supplierPayments.map((entry) => { if (entry.local_id) names.set(entry.id, entry.local_id.split("~")[0]); return entry.reverses_payment_id ? `undo ${names.get(entry.reverses_payment_id)}` : names.get(entry.id); }) });
  };
  const ids = {};
  const pay = async (label, amount, paidAt) => { ids[label] = `${label}~${unique("payment")}`; await note(`pay ${amount}`, await push("RECORD_SUPPLIER_PAYMENT", "payment", ids[label], { purchaseHistoryId, paymentId: ids[label], amount, mode: "upi", reference: null, paidAt })); };
  const undo = async (label) => { const id = unique("undo"); await note(`undo ${label}`, await push("REVERSE_SUPPLIER_PAYMENT", "payment", id, { paymentId: ids[label], reason: "Wrong supplier", ownerPin })); };
  const now = Date.now(); const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
  await pay("late", 100, at(5)); await pay("early", 150, at(60)); await pay("tie-a", 50, at(30)); await pay("tie-b", 25, at(30));
  await undo("early"); await undo("early"); await pay("too-much", 5000, at(1)); await undo("late"); await pay("rest", 625, at(0));
  const pulled = await pullSince(shopId, new Date(0).toISOString(), { role: "owner" });
  assert.equal(pulled.purchaseHistory[0].supplierPayments.length, steps.at(-1).order.length, "the pull carries the same payments");
  return steps;
}

// 3. A closed period refuses a posting, however the two meet.
const DAY = { april: new Date("2026-04-10T06:00:00.000Z"), may: new Date("2026-05-10T06:00:00.000Z") };
async function periodShop() {
  const shopId = (await createTenant(db)).shop.id;
  const april = await createAccountingPeriod(shopId, { name: "April", startsAt: "2026-04-01T00:00:00.000Z", endsAt: "2026-04-30T23:59:59.999Z" });
  return { shopId, april, rowsLeft: async () => (await db.financialLedger.count({ where: { shopId } })) + (await db.journalEntry.count({ where: { shopId } })) };
}
const closeApril = (shop, client) => closeAccountingPeriod(shop.shopId, shop.april.id, { reason: "Month end" }, null, client);
/** A six-row GST bill, as the till's bills post it. */
const postBill = (shop, businessDate, client) => { const id = unique("bill"); return postBillCreatedLedger(client, { shopId: shop.shopId, bill: { id, grandTotal: 105, gst: 5, billType: "normal_sale", items: [{ lineCost: 80 }] }, tenderPayments: [{ id: unique("pay"), mode: "cash", amount: 105 }], businessDate }); };
const pair = (shop, businessDate) => { const sourceId = unique("batch"); return [["sale", "credit"], ["cash_in", "debit"]].map(([entryType, direction]) => ({ shopId: shop.shopId, sourceType: "bill", sourceId, entryType, direction, amountPaise: 100n, businessDate, idempotencyKey: `${sourceId}:${entryType}` })); };
const answer = (work) => work.then(() => "posted", (error) => error.code ?? error.message);
async function untilSomeoneWaits() {
  for (let i = 0; i < 200; i += 1) {
    const [{ n }] = await watcher.$queryRawUnsafe(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("ledger-cost: nobody waited for the shop lock, so the race was not tested");
}
async function closedPeriod() {
  const result = {};
  const record = async (label, shop, got) => { result[label] = { answer: got, rowsLeft: await shop.rowsLeft() }; };

  let shop = await periodShop(); await closeApril(shop);
  await record("bill dated in a closed month", shop, await answer(serializableTransaction((tx) => postBill(shop, DAY.april, tx))));
  shop = await periodShop(); await closeApril(shop);
  await record("one batch, closed date first", shop, await answer(postFinancialLedgerRows(db, [...pair(shop, DAY.april), ...pair(shop, DAY.may)])));
  shop = await periodShop(); await closeApril(shop);
  await record("one batch, closed date last", shop, await answer(postFinancialLedgerRows(db, [...pair(shop, DAY.may), ...pair(shop, DAY.april)])));
  shop = await periodShop(); await closeApril(shop);
  await record("two postings in one transaction, second one closed", shop, await answer(serializableTransaction(async (tx) => { await postBill(shop, DAY.may, tx); await postBill(shop, DAY.april, tx); })));

  shop = await periodShop();
  let waiting;
  await db.$transaction(async (tx) => { await closeApril(shop, tx); waiting = answer(serializableTransaction((other) => postBill(shop, DAY.april, other))); await untilSomeoneWaits(); }, { isolationLevel: "Serializable", timeout: 15000 });
  await record("the month is closed while the bill waits", shop, await waiting);

  shop = await periodShop(); let closing;
  await db.$transaction(async (tx) => { await postBill(shop, DAY.april, tx); closing = answer(closeApril(shop)); await untilSomeoneWaits(); }, { isolationLevel: "Serializable", timeout: 15000 });
  const closed = await closing;
  const trial = await getTrialBalance(shop.shopId, { from: shop.april.startsAt.toISOString(), to: shop.april.endsAt.toISOString() });
  await record("the bill is posted while the closing waits", shop, `${closed === "posted" ? "closed" : closed} after the bill, difference ${trial.differencePaise}`);
  result["and the month then refuses the next bill"] = { answer: await answer(serializableTransaction((tx) => postBill(shop, DAY.april, tx))), rowsLeft: await shop.rowsLeft() };
  return result;
}

for (const [variant, { index, flags = {} }] of Object.entries(VARIANTS)) {
  await setIndex(index);
  out.sameAnswers[variant] = await withFlags(flags, yearAnswers);
  out.paymentsAndReversals[variant] = await withFlags(flags, paymentsAndReversals);
  out.closedPeriod[variant] = await withFlags(flags, closedPeriod);
}
await setIndex(null);
const wrong = await withFlags({ firstDateOnly: true }, closedPeriod);

const agree = (part) => { for (const [variant, value] of Object.entries(out[part])) assert.deepEqual(value, out[part].baseline, `${part}: ${variant} differs from the present code`); };
agree("sameAnswers"); agree("paymentsAndReversals"); agree("closedPeriod");
const REFUSED = { answer: "ACCOUNTING_PERIOD_CLOSED", rowsLeft: 0 };
for (const label of ["bill dated in a closed month", "one batch, closed date first", "one batch, closed date last", "two postings in one transaction, second one closed", "the month is closed while the bill waits"]) assert.deepEqual(out.closedPeriod.baseline[label], REFUSED, label);
assert.deepEqual(out.closedPeriod.baseline["the bill is posted while the closing waits"], { answer: "closed after the bill, difference 0", rowsLeft: 7 });
assert.deepEqual(out.closedPeriod.baseline["and the month then refuses the next bill"], { answer: "ACCOUNTING_PERIOD_CLOSED", rowsLeft: 7 });
assert.notDeepEqual(wrong["one batch, closed date last"], REFUSED, "the check must notice a version that looks at the first date only");

const report = {
  variantsThatAgree: Object.keys(VARIANTS), sameAnswers: out.sameAnswers.baseline, paymentsAndReversals: out.paymentsAndReversals.baseline, closedPeriod: out.closedPeriod.baseline,
  wrongOnPurpose: { what: "looks up only the first row's date", "one batch, closed date last": wrong["one batch, closed date last"] },
};
fs.writeFileSync(process.env.LEDGER_COST_OUT, JSON.stringify(report, null, 2));
await watcher.$disconnect(); await close();
