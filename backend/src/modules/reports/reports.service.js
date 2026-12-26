import { rentalTendersForDay } from "./rental-tenders.js";
import { furnitureTendersForDay } from "./furniture-tenders.js";
import { paidWhileBuyingPaise, supplierCashPaidForDay } from "./supplier-cash.js";
import { settledPaiseByPurchase } from "../suppliers/purchase-money.js";
import db from "../../db.js";
import { dateRangeForDateOnly, daysBetweenInclusive, endOfZonedDay, formatDateInTimeZone, getDateRange, startOfZonedDay } from "../../utils/dates.js";
import { addMoney, round2, subtractMoney, sumMoney } from "../../utils/money.js";
import { AppError } from "../../middleware/error.js";
import { env } from "../../config/env.js";
import { getReportRangeLimit } from "../feature-gates/featureGate.service.js";
import { getLocationQuantitiesByProduct, resolveOperationalLocation } from "../stores/location-context.service.js";
import { validateGstin } from "../../utils/gst.js";
import { summarizeFinancialLedger } from "../finance/financial-ledger.service.js";
import { rateUnitFactorsFor } from "../inventory/rate-unit-factor.js";

// Estimates (kacha bills) are full sales — stock, tender, udhar — so they count in every
// sales/cash/P&L report. The one exception is GST: an estimate is not a tax document, so the
// GST report keeps its own estimate-excluding filter below.
//
// Every bill filter here carries `deletedAt: null`. Soft-deleting a bill only stamps
// `deletedAt` — it leaves `status` as "active" — and there is no global Prisma soft-delete
// middleware, so selecting on status alone silently keeps recycle-bin bills in the totals.
// listBills and getBill have always excluded them; reports were the outlier. GST_BILL_FILTER
// in particular has to stay in step with the Tally export's bill query (integrations.service.js
// buildTallyExport) — tally-voucher.js splits tax by exactly the rule getGstReport uses, so any
// filter that holds on one side and not the other makes the two disagree by the deleted bills.
const REAL_SALE_BILL_FILTER = { status: "active", deletedAt: null };
const GST_BILL_FILTER = { status: "active", billType: { not: "estimate" }, deletedAt: null };
// Cancelled bills are reported on their own line ("cancelled today"), so they need the same
// exclusion: a bill that was cancelled and then deleted has left the books entirely.
const CANCELLED_BILL_FILTER = { status: "cancelled", deletedAt: null };
const DEFAULT_TOP_LIMIT = 20;
const MAX_TOP_LIMIT = 100;
const NO_PAYMENTS = [];

// Payments come back in one query and are matched to their bills here, so a report
// never has to hydrate whole bill rows just to reach the payments hanging off them.
function groupPaymentsByBill(payments) {
  const byBill = new Map();
  for (const payment of payments) {
    const existing = byBill.get(payment.billId);
    if (existing) existing.push(payment);
    else byBill.set(payment.billId, [payment]);
  }
  return byBill;
}

function toPaise(value) {
  return Math.round(Number(value || 0) * 100);
}

function fromPaise(value) {
  return round2(Number(value || 0) / 100);
}

function startOfDay(date) {
  return startOfZonedDay(date, env.DAILY_CLOSING_TIMEZONE);
}

function endOfDay(date) {
  return endOfZonedDay(date, env.DAILY_CLOSING_TIMEZONE);
}

function parseDateOnly(dateString) {
  try {
    return dateRangeForDateOnly(dateString, env.DAILY_CLOSING_TIMEZONE).start;
  } catch {
    const err = new AppError("date must be YYYY-MM-DD", 400);
    err.code = "INVALID_REPORT_DATE";
    throw err;
  }
}

// 1..12 month of a timestamp in the shop timezone. Date.getMonth() would use the server's local
// clock, mis-bucketing rows within the UTC offset (5.5h for IST) of a month boundary.
function monthInShopTz(date, timeZone = env.DAILY_CLOSING_TIMEZONE) {
  return Number(formatDateInTimeZone(new Date(date), timeZone).slice(5, 7));
}

// Start-of-day (shop tz) for `daysBack` days before `now`, computed on the shop-tz calendar via
// UTC date math. The old `Date.setDate(getDate() - n)` mutated using the SERVER's local calendar
// and only happened to work because IST has no DST; this is robust regardless of the server clock.
function zonedDayStartDaysAgo(now, daysBack, timeZone = env.DAILY_CLOSING_TIMEZONE) {
  const [y, m, d] = formatDateInTimeZone(now, timeZone).split("-").map(Number);
  const key = new Date(Date.UTC(y, m - 1, d - daysBack)).toISOString().slice(0, 10);
  return dateRangeForDateOnly(key, timeZone).start;
}

// The twelve month-start instants of a year, on the shop's calendar.
//
// Placing a row in a month by converting its timestamp — monthInShopTz — costs a
// formatToParts per row, and on a year of bills that was about as expensive as the
// database read it followed. The boundaries, though, are the same for every row: work
// them out once and each row's month is a comparison.
//
// This is not an approximation of the zone. Each boundary is itself the shop-tz
// midnight of the 1st, resolved by the same dateRangeForDateOnly that bounds the query,
// so whatever offset the zone applies is already inside the number being compared
// against. A row belongs to month m exactly when it falls on or after that month's
// start and before the next one's — which is what converting each timestamp decided,
// one expensive call at a time.
function monthStartsInShopTz(year, timeZone = env.DAILY_CLOSING_TIMEZONE) {
  const starts = [];
  for (let month = 1; month <= 12; month++) {
    starts.push(dateRangeForDateOnly(`${year}-${String(month).padStart(2, "0")}-01`, timeZone).start.getTime());
  }
  return starts;
}

// Month names depend on the month and nothing else, so the twelve of them are built
// once for the process rather than twelve Intl formatters per request.
let monthNamesCache = null;
function monthNames() {
  if (!monthNamesCache) {
    monthNamesCache = Array.from({ length: 12 }, (_, index) =>
      new Date(2000, index).toLocaleString("en-IN", { month: "long" }));
  }
  return monthNamesCache;
}

function normalizeDateRange({ range, from, to } = {}) {
  const now = new Date();
  if (range === "today" || range === "daily") {
    return { start: startOfDay(now), end: endOfDay(now), label: "today" };
  }
  if (range === "7d") {
    return { start: zonedDayStartDaysAgo(now, 6), end: endOfDay(now), label: "7d" };
  }
  if (range === "30d") {
    return { start: zonedDayStartDaysAgo(now, 29), end: endOfDay(now), label: "30d" };
  }
  if (from || to) {
    if (!from || !to) {
      const err = new AppError("Both from and to are required for a custom report range", 400);
      err.code = "REPORT_RANGE_REQUIRED";
      throw err;
    }
    return { start: startOfDay(new Date(from)), end: endOfDay(new Date(to)), label: "custom" };
  }
  return { start: startOfDay(now), end: endOfDay(now), label: "today" };
}

async function enforceReportRangeLimit(shopId, { start, end }, requestedLabel = "custom") {
  const limit = await getReportRangeLimit(shopId);
  const days = daysBetweenInclusive(start, end);
  if (days > limit.days) {
    const err = new AppError(`Report range exceeds current plan limit of ${limit.days} days`, 403);
    err.code = "REPORT_RANGE_LIMIT_EXCEEDED";
    err.meta = { requestedDays: days, allowedDays: limit.days, feature: limit.feature, range: requestedLabel };
    throw err;
  }
  return { days, limit };
}

function activeSalesWhere(shopId, start, end, locationId = null) {
  return {
    shopId,
    ...(locationId && { locationId }),
    ...REAL_SALE_BILL_FILTER,
    businessDate: { gte: start, lte: end },
  };
}

function groupByDay(date) {
  return formatDateInTimeZone(date, env.DAILY_CLOSING_TIMEZONE);
}

function maskPhone(phone) {
  if (!phone) return "";
  const s = String(phone);
  if (s.length <= 4) return "****";
  return `${"*".repeat(Math.max(0, s.length - 4))}${s.slice(-4)}`;
}

function resolveBucket(ageDays) {
  if (ageDays <= 7) return "0_7_days";
  if (ageDays <= 30) return "8_30_days";
  if (ageDays <= 60) return "31_60_days";
  return "60_plus_days";
}

function riskLevelForBucket(bucket) {
  if (bucket === "60_plus_days") return "high";
  if (bucket === "31_60_days") return "medium";
  return "low";
}

function applyUdharCredit(debts, creditPaise) {
  let remainingCredit = Math.max(0, Number(creditPaise || 0));
  while (remainingCredit > 0 && debts.length > 0) {
    const oldest = debts[0];
    const applied = Math.min(oldest.remainingPaise, remainingCredit);
    oldest.remainingPaise -= applied;
    remainingCredit -= applied;
    if (oldest.remainingPaise <= 0) debts.shift();
  }
}

/**
 * Allocate an append-only udhar ledger into receivable-age buckets.
 *
 * Payments settle the oldest debit first. A reversed manual payment and its
 * linked counter-entry are removed as a pair, which restores the age of the
 * original debt instead of presenting the reversal as brand-new udhar.
 */
export function allocateUdharAgeing(ledgerRows = [], fallback = {}, now = new Date()) {
  const rows = [...ledgerRows].sort((a, b) => {
    const aDate = new Date(a.businessDate ?? a.createdAt ?? 0).getTime();
    const bDate = new Date(b.businessDate ?? b.createdAt ?? 0).getTime();
    return aDate - bDate || String(a.id ?? "").localeCompare(String(b.id ?? ""));
  });
  const reversedPaymentIds = new Set(
    rows
      .filter((row) => row.type === "debit" && row.mode === "reversal" && row.reversalOfLedgerId)
      .map((row) => row.reversalOfLedgerId),
  );
  const debts = [];

  for (const row of rows) {
    const amountPaise = Math.max(0, toPaise(row.amount));
    if (amountPaise <= 0) continue;
    if (row.type === "payment" && reversedPaymentIds.has(row.id)) continue;
    if (row.type === "debit" && row.mode === "reversal" && row.reversalOfLedgerId) continue;
    if (row.type === "payment") {
      applyUdharCredit(debts, amountPaise);
      continue;
    }
    const date = new Date(row.businessDate ?? row.createdAt ?? fallback.date ?? now);
    debts.push({ date: Number.isFinite(date.getTime()) ? date : new Date(now), remainingPaise: amountPaise });
  }

  // Legacy customers can predate the append-only ledger. Keep their saved
  // opening balance visible until the normal lazy migration writes its debit.
  if (rows.length === 0) {
    const legacyPaise = Math.max(0, toPaise(fallback.balance ?? 0));
    if (legacyPaise > 0) {
      const date = new Date(fallback.date ?? now);
      debts.push({ date: Number.isFinite(date.getTime()) ? date : new Date(now), remainingPaise: legacyPaise });
    }
  }

  const buckets = {
    "0_7_days": 0,
    "8_30_days": 0,
    "31_60_days": 0,
    "60_plus_days": 0,
  };
  for (const debt of debts) {
    const ageDays = Math.max(0, Math.floor((now.getTime() - debt.date.getTime()) / 86_400_000));
    buckets[resolveBucket(ageDays)] += debt.remainingPaise;
  }
  const totalPaise = Object.values(buckets).reduce((sum, amount) => sum + amount, 0);
  return {
    totalPaise,
    buckets,
    oldestPendingDate: debts.length > 0 ? debts[0].date : null,
  };
}

function sumPaymentsByMode(payments, mode) {
  return sumMoney(payments.filter((payment) => payment.mode === mode && payment.status === "confirmed").map((payment) => payment.amount));
}

function paymentModesForBill(bill) {
  const modes = bill.payments.map((p) => ({ mode: p.mode, amount: p.amount }));
  if (Number(bill.creditAmount || 0) > 0) {
    modes.push({ mode: "credit", amount: bill.creditAmount });
  }
  return modes;
}

async function countPendingSync(shopId, client = db) {
  try {
    return await client.offlineSyncEvent.count({
      where: { shopId, status: { not: "synced" } },
    });
  } catch {
    return 0;
  }
}

// ─────────────────────────────────────────────────────────────
// DAILY CLOSING — shopkeeper dashboard report
// ─────────────────────────────────────────────────────────────
export async function getDailyClosing(shopId, { date, locationId, allLocations = false } = {}, client = db) {
  const day = date ? parseDateOnly(date) : new Date();
  const start = startOfDay(day);
  const end = endOfDay(day);
  const dateKey = date ?? formatDateInTimeZone(start, env.DAILY_CLOSING_TIMEZONE);

  const [activeBills, activePayments, cancelledBillsCount, roughBillsCount, oldUdharRecovered, pendingSyncCount, lowStockProducts, topProducts, supplierCashPaid, cashExpenses, cashPurchaseReturns, reportLocation, lowStockPackRows, rentalTenders, furnitureTenders] = await Promise.all([
    // Only the four numbers the closing actually reports. The whole row was being
    // hydrated (76 columns, plus every payment) to produce two sums and a count.
    client.bill.findMany({
      where: activeSalesWhere(shopId, start, end, locationId),
      select: { grandTotal: true, creditAmount: true },
    }),
    // Payments are filtered through the bill relation, not Payment.shopId, because
    // that column is nullable — a payment with a null shopId still belongs to the day.
    client.payment.findMany({
      where: {
        status: "confirmed",
        mode: { in: ["cash", "upi", "bank"] },
        bill: activeSalesWhere(shopId, start, end, locationId),
      },
      // status is selected because sumPaymentsByMode re-checks it in JS.
      select: { amount: true, mode: true, status: true },
    }),
    client.bill.count({
      where: { shopId, ...(locationId && { locationId }), ...CANCELLED_BILL_FILTER, businessDate: { gte: start, lte: end } },
    }),
    client.bill.count({ where: { shopId, ...(locationId && { locationId }), billType: "estimate", deletedAt: null, businessDate: { gte: start, lte: end } } }),
    client.udharLedger.findMany({
      where: { shopId, ...(locationId && { locationId }), type: "payment", mode: { in: ["cash", "upi", "bank"] }, businessDate: { gte: start, lte: end }, reversedAt: null },
      select: { amount: true, mode: true },
    }),
    countPendingSync(shopId, client),
    client.product.findMany({
      where: { shopId, deletedAt: null, lowStockThreshold: { gt: 0 } },
      select: { id: true, name: true, stockBaseQty: true, lowStockThreshold: true, baseUnit: true },
      orderBy: { stockBaseQty: "asc" },
      take: 20,
    }),
    getTopProducts(shopId, { from: dateKey, to: dateKey, limit: 5, includeProfit: false, locationId }, client),
    supplierCashPaidForDay(client, shopId, { start, end, locationId }),
    client.expense.findMany({
      where: { shopId, ...(locationId && { locationId }), deletedAt: null, status: "paid", paymentMode: "cash", spentAt: { gte: start, lte: end } },
      select: { amount: true },
    }),
    client.purchaseReturn.findMany({
      where: { shopId, ...(locationId && { locationId }), status: "active", refundMode: "cash", createdAt: { gte: start, lte: end }, refundAmount: { gt: 0 } },
      select: { refundAmount: true },
    }),
    // Neither of these depends on the reads above, and both used to wait for all of
    // them and then for each other — four sequential round trips where two will do.
    // Only the location-stock lookup genuinely needs an answer first, so only it is
    // still awaited below.
    allLocations ? null : resolveOperationalLocation(shopId, locationId, client),
    client.productSellingUnit.findMany({
      where: {
        shopId,
        isActive: true,
        lowStockThreshold: { gt: 0 },
        product: { deletedAt: null, packagingMode: "per_pack" },
      },
      select: {
        id: true,
        name: true,
        onHandQty: true,
        lowStockThreshold: true,
        reorderLevel: true,
        product: { select: { id: true, name: true } },
      },
      orderBy: [{ product: { name: "asc" } }, { name: "asc" }],
    }),
    rentalTendersForDay(client, shopId, { start, end, locationId }),
    furnitureTendersForDay(client, shopId, { start, end, locationId }),
  ]);

  // One lookup for the whole list, not one per product. Bounded at 20 by the take
  // above, so this is smaller than the /inventory case it mirrors — but it is the
  // same shape, and the closing report runs at every till at end of day.
  const lowStockQuantities = allLocations
    ? null
    : await getLocationQuantitiesByProduct(client, shopId, reportLocation, lowStockProducts);
  const lowStockAtLocation = lowStockQuantities
    ? lowStockProducts.map((product) => ({
      ...product,
      stockBaseQty: lowStockQuantities.get(product.id) ?? 0,
    }))
    : lowStockProducts;

  // Which SIZE needs reordering, not just which product. A product can look
  // comfortably stocked in total while one pack size has run out — 40 loose packets
  // and one box left is not "Maggi is fine", and the pooled total cannot say so
  // because it has already added them together.
  //
  // The comparison is done here rather than in the query it came from (up in the batch
  // above) because it is between two columns of the same row, which Prisma cannot
  // express in a where clause.
  const lowStockPacks = lowStockPackRows
    .filter((unit) => Number(unit.onHandQty ?? 0) <= Number(unit.lowStockThreshold))
    .map((unit) => ({
      productId: unit.product.id,
      productName: unit.product.name,
      sellingUnitId: unit.id,
      packName: unit.name,
      onHandQty: Number(unit.onHandQty ?? 0),
      lowStockThreshold: Number(unit.lowStockThreshold),
      // How many to buy back up to, when the shopkeeper set one.
      reorderLevel: unit.reorderLevel == null ? null : Number(unit.reorderLevel),
    }));

  const billCash = sumPaymentsByMode(activePayments, "cash");
  const billUpi = sumPaymentsByMode(activePayments, "upi");
  const billBank = sumPaymentsByMode(activePayments, "bank");
  const oldUdharCash = sumMoney(oldUdharRecovered.filter((u) => u.mode === "cash").map((u) => u.amount));
  const oldUdharUpi = sumMoney(oldUdharRecovered.filter((u) => u.mode === "upi").map((u) => u.amount));
  const oldUdharBank = sumMoney(oldUdharRecovered.filter((u) => u.mode === "bank").map((u) => u.amount));
  const cashReceived = addMoney(billCash, oldUdharCash, rentalTenders.cash, furnitureTenders.cash);
  const upiReceived = addMoney(billUpi, oldUdharUpi, rentalTenders.upi, furnitureTenders.upi);
  const bankReceived = addMoney(billBank, oldUdharBank, rentalTenders.bank, furnitureTenders.bank);
  const cashExpensesPaid = sumMoney(cashExpenses.map((row) => row.amount));
  const cashPurchaseRefunds = sumMoney(cashPurchaseReturns.map((row) => row.refundAmount));
  const expectedCash = subtractMoney(addMoney(cashReceived, cashPurchaseRefunds), supplierCashPaid, cashExpensesPaid);

  return {
    date: dateKey,
    rentalTenders,
    furnitureTenders,
    totalSalesPaise: toPaise(sumMoney(activeBills.map((b) => b.grandTotal))),
    cashReceivedPaise: toPaise(cashReceived),
    upiReceivedPaise: toPaise(upiReceived),
    bankReceivedPaise: toPaise(bankReceived),
    udharGivenPaise: toPaise(sumMoney(activeBills.map((b) => b.creditAmount))),
    oldUdharRecoveredPaise: toPaise(sumMoney(oldUdharRecovered.map((u) => u.amount))),
    expectedCashPaise: toPaise(expectedCash),
    supplierCashPaidPaise: toPaise(supplierCashPaid),
    cashExpensesPaidPaise: toPaise(cashExpensesPaid),
    cashPurchaseRefundsPaise: toPaise(cashPurchaseRefunds),
    totalBills: activeBills.length,
    cancelledBills: cancelledBillsCount,
    roughBills: roughBillsCount,
    topProducts,
    location: reportLocation
      ? { id: reportLocation.id, code: reportLocation.code, name: reportLocation.name }
      : { id: "all", code: "ALL", name: "All locations" },
    lowStock: lowStockAtLocation
      .filter((p) => Number(p.stockBaseQty) <= Number(p.lowStockThreshold))
      .map((p) => ({
        productId: p.id,
        productName: p.name,
        stockBaseQty: p.stockBaseQty,
        lowStockThreshold: p.lowStockThreshold,
        baseUnit: p.baseUnit,
      })),
    lowStockPacks,
    pendingSyncCount,
    localEstimate: false,
    generatedAt: new Date().toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────
// SALES SUMMARY — today/7d/30d/custom with plan range limits
// ─────────────────────────────────────────────────────────────
export async function getSalesSummary(shopId, { range, from, to, locationId, includeProfit = false } = {}) {
  const normalized = normalizeDateRange({ range, from, to });
  await enforceReportRangeLimit(shopId, normalized, normalized.label);
  const { start, end } = normalized;

  const [bills, payments, cancelledBills] = await Promise.all([
    // Only the columns this summary reads. The whole 76-column row was hydrated for
    // every bill in the range, and the range is up to a month of trading.
    db.bill.findMany({
      where: activeSalesWhere(shopId, start, end, locationId),
      select: {
        id: true,
        grandTotal: true,
        creditAmount: true,
        paidAmount: true,
        discount: true,
        waivedAmount: true,
        grossProfit: true,
        businessDate: true,
      },
      orderBy: { businessDate: "asc" },
    }),
    // Through the bill relation, not Payment.shopId, because that column is
    // nullable. billId comes back so the per-day breakdown can still group by bill.
    db.payment.findMany({
      where: {
        status: "confirmed",
        mode: { in: ["cash", "upi", "bank"] },
        bill: activeSalesWhere(shopId, start, end, locationId),
      },
      // status is selected because sumPaymentsByMode re-checks it in JS.
      select: { billId: true, amount: true, mode: true, status: true },
    }),
    db.bill.findMany({
      where: { shopId, ...(locationId && { locationId }), ...CANCELLED_BILL_FILTER, businessDate: { gte: start, lte: end } },
      select: { grandTotal: true, businessDate: true },
    }),
  ]);

  const paymentsByBill = groupPaymentsByBill(payments);
  const totalSales = sumMoney(bills.map((b) => b.grandTotal));
  const daily = new Map();
  for (const b of bills) {
    const key = groupByDay(b.businessDate);
    const row = daily.get(key) ?? { date: key, totalSalesPaise: 0, totalBills: 0, cashSalesPaise: 0, upiSalesPaise: 0, bankSalesPaise: 0, udharSalesPaise: 0 };
    row.totalSalesPaise += toPaise(b.grandTotal);
    row.totalBills += 1;
    const billPayments = paymentsByBill.get(b.id) ?? NO_PAYMENTS;
    row.cashSalesPaise += toPaise(sumPaymentsByMode(billPayments, "cash"));
    row.upiSalesPaise += toPaise(sumPaymentsByMode(billPayments, "upi"));
    row.bankSalesPaise += toPaise(sumPaymentsByMode(billPayments, "bank"));
    row.udharSalesPaise += toPaise(b.creditAmount);
    daily.set(key, row);
  }

  const data = {
    range: normalized.label,
    from: start.toISOString(),
    to: end.toISOString(),
    totalSalesPaise: toPaise(totalSales),
    totalBills: bills.length,
    averageBillValuePaise: bills.length ? toPaise(totalSales / bills.length) : 0,
    cashSalesPaise: toPaise(sumPaymentsByMode(payments, "cash")),
    upiSalesPaise: toPaise(sumPaymentsByMode(payments, "upi")),
    bankSalesPaise: toPaise(sumPaymentsByMode(payments, "bank")),
    udharSalesPaise: toPaise(sumMoney(bills.map((b) => b.creditAmount))),
    partialSalesPaise: toPaise(sumMoney(bills.filter((b) => b.paidAmount > 0 && b.creditAmount > 0).map((b) => b.grandTotal))),
    cancelledSalesPaise: toPaise(sumMoney(cancelledBills.map((b) => b.grandTotal))),
    discountsPaise: toPaise(sumMoney(bills.map((b) => b.discount))),
    waivedAmountPaise: toPaise(sumMoney(bills.map((b) => b.waivedAmount))),
    dailyBreakdown: Array.from(daily.values()).sort((a, b) => a.date.localeCompare(b.date)),
  };

  if (includeProfit) data.grossProfitPaise = toPaise(sumMoney(bills.map((b) => b.grossProfit)));
  return data;
}

// ─────────────────────────────────────────────────────────────
// PAYMENT MODE REPORT
// ─────────────────────────────────────────────────────────────
export async function getPaymentModeReport(shopId, { from, to, locationId } = {}) {
  const { start, end } = normalizeDateRange({ from, to });
  await enforceReportRangeLimit(shopId, { start, end }, "custom");

  const [bills, payments, oldUdharRecovered] = await Promise.all([
    db.bill.findMany({
      where: activeSalesWhere(shopId, start, end, locationId),
      select: { id: true, billNo: true, grandTotal: true, creditAmount: true },
      orderBy: { businessDate: "desc" },
    }),
    // Deliberately NOT filtered by mode or status, unlike the other reports in this
    // file: the mixed-payment list counts the distinct modes on a bill, so a gift
    // card or an unconfirmed payment still has to be visible or a genuinely mixed
    // bill would look single-mode. "card" is also totalled below.
    db.payment.findMany({
      where: { bill: activeSalesWhere(shopId, start, end, locationId) },
      select: { billId: true, amount: true, mode: true, status: true },
    }),
    db.udharLedger.findMany({
      where: { shopId, ...(locationId && { locationId }), type: "payment", mode: { in: ["cash", "upi", "bank"] }, businessDate: { gte: start, lte: end }, reversedAt: null },
      select: { amount: true, mode: true },
    }),
  ]);

  const paymentsByBill = groupPaymentsByBill(payments);
  const mixedPayments = bills
    .filter((b) => {
      const billPaymentModes = new Set((paymentsByBill.get(b.id) ?? NO_PAYMENTS).map((p) => p.mode));
      if (Number(b.creditAmount || 0) > 0) {
        billPaymentModes.add("credit");
      }
      return billPaymentModes.size > 1;
    })
    .slice(0, 100)
    .map((b) => ({
      billId: b.id,
      billNo: b.billNo,
      totalPaise: toPaise(b.grandTotal),
      modes: paymentModesForBill({ ...b, payments: paymentsByBill.get(b.id) ?? NO_PAYMENTS })
        .map((p) => ({ mode: p.mode, amountPaise: toPaise(p.amount) })),
    }));

  const billCash = sumPaymentsByMode(payments, "cash");
  const billUpi = sumPaymentsByMode(payments, "upi");
  const billBank = sumPaymentsByMode(payments, "bank");
  const oldUdharCash = sumMoney(oldUdharRecovered.filter((u) => u.mode === "cash").map((u) => u.amount));
  const oldUdharUpi = sumMoney(oldUdharRecovered.filter((u) => u.mode === "upi").map((u) => u.amount));
  const oldUdharBank = sumMoney(oldUdharRecovered.filter((u) => u.mode === "bank").map((u) => u.amount));
  const totalCashInHand = addMoney(billCash, oldUdharCash);
  const totalUpiReceived = addMoney(billUpi, oldUdharUpi);
  const totalBankReceived = addMoney(billBank, oldUdharBank);

  return {
    from: start.toISOString(),
    to: end.toISOString(),
    cashPaise: toPaise(billCash),
    upiPaise: toPaise(billUpi),
    bankPaise: toPaise(billBank),
    cardPaise: toPaise(sumPaymentsByMode(payments, "card")),
    creditUdharPaise: toPaise(sumMoney(bills.map((b) => b.creditAmount))),
    mixedPayments,
    oldUdharRecoveredPaise: toPaise(sumMoney(oldUdharRecovered.map((u) => u.amount))),
    oldUdharRecoveredCashPaise: toPaise(oldUdharCash),
    oldUdharRecoveredUpiPaise: toPaise(oldUdharUpi),
    oldUdharRecoveredBankPaise: toPaise(oldUdharBank),
    totalCashInHandPaise: toPaise(totalCashInHand),
    totalUpiReceivedPaise: toPaise(totalUpiReceived),
    totalBankReceivedPaise: toPaise(totalBankReceived),
    totalCollectedPaise: toPaise(addMoney(totalCashInHand, totalUpiReceived, totalBankReceived)),
    refundPaise: 0,
    reversalPaise: 0,
    unsupported: { refunds: false, reversals: false },
  };
}

// ─────────────────────────────────────────────────────────────
// UDHAR AGEING REPORT
// ─────────────────────────────────────────────────────────────
export async function getUdharAgeing(shopId) {
  const customers = await db.customer.findMany({
    where: {
      shopId,
      OR: [
        { udharAmount: { gt: 0 } },
        { udharLedger: { some: {} } },
      ],
    },
    select: {
      id: true,
      name: true,
      mobile: true,
      deletedAt: true,
      udharAmount: true,
      createdAt: true,
      reminderOverrideUntil: true,
      // allocateUdharAgeing needs the seven columns it ages by. A customer with a long
      // history was otherwise carrying every note, bill number and idempotency key on
      // every row of it into a report that shows four bucket totals.
      udharLedger: {
        select: {
          id: true,
          type: true,
          mode: true,
          amount: true,
          businessDate: true,
          createdAt: true,
          reversalOfLedgerId: true,
        },
        orderBy: [{ businessDate: "asc" }, { id: "asc" }],
      },
    },
    orderBy: { udharAmount: "desc" },
  });

  const now = new Date();
  const buckets = {
    "0_7_days": { count: 0, amountPaise: 0 },
    "8_30_days": { count: 0, amountPaise: 0 },
    "31_60_days": { count: 0, amountPaise: 0 },
    "60_plus_days": { count: 0, amountPaise: 0 },
  };

  const rows = customers.map((c) => {
    const allocation = allocateUdharAgeing(c.udharLedger, { balance: c.udharAmount, date: c.createdAt }, now);
    if (allocation.totalPaise <= 0 || !allocation.oldestPendingDate) return null;
    const ageDays = Math.max(0, Math.floor((now.getTime() - allocation.oldestPendingDate.getTime()) / 86_400_000));
    const bucket = resolveBucket(ageDays);
    for (const [bucketName, amountPaise] of Object.entries(allocation.buckets)) {
      if (amountPaise <= 0) continue;
      buckets[bucketName].count += 1;
      buckets[bucketName].amountPaise += amountPaise;
    }
    return {
      customerId: c.id,
      name: c.name,
      phone: maskPhone(c.mobile),
      deleted: Boolean(c.deletedAt),
      balancePaise: allocation.totalPaise,
      ageingPaise: allocation.buckets,
      oldestPendingDate: allocation.oldestPendingDate.toISOString(),
      bucket,
      dueDate: null,
      promiseToPayDate: c.reminderOverrideUntil?.toISOString?.() ?? null,
      riskLevel: riskLevelForBucket(bucket),
      whatsappReminderEligible: allocation.totalPaise > 0 && Boolean(c.mobile),
    };
  }).filter(Boolean).sort((a, b) => b.balancePaise - a.balancePaise || a.name.localeCompare(b.name));

  return {
    totalPendingUdharPaise: rows.reduce((sum, row) => sum + row.balancePaise, 0),
    buckets,
    customers: rows,
    generatedAt: new Date().toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────
// P&L REPORT
// Formula:
//   grossProfit   = sum of bill.grossProfit (active bills only)
//   inventoryLoss = sum of stockLedger.damageLossValue
//   netProfit     = grossProfit - inventoryLoss
// ─────────────────────────────────────────────────────────────
export async function getPnL(shopId, { range, from, to, locationId }) {
  const { start, end } = getDateRange(range, from, to, env.DAILY_CLOSING_TIMEZONE);

  // These six reads are independent, so run them in parallel (one batch of round-trips
  // instead of six sequential ones) — matching how the other report functions already work.
  const [bills, billPayments, cancelledBills, damageEntries, udharCreated, udharRecovered, operatingExpenseRows] = await Promise.all([
    // Two columns and a count. The whole 76-column row plus every payment was being
    // hydrated for every bill in the range.
    db.bill.findMany({
      where: activeSalesWhere(shopId, start, end, locationId),
      select: { grandTotal: true, grossProfit: true },
    }),
    db.payment.findMany({
      where: {
        status: "confirmed",
        mode: { in: ["cash", "upi", "bank"] },
        bill: activeSalesWhere(shopId, start, end, locationId),
      },
      // status is selected because sumPaymentsByMode re-checks it in JS.
      select: { amount: true, mode: true, status: true },
    }),
    db.bill.findMany({
      where: {
        shopId,
        ...(locationId && { locationId }),
        ...CANCELLED_BILL_FILTER,
        businessDate: { gte: start, lte: end },
      },
      select: { grandTotal: true },
    }),
    db.stockLedger.findMany({
      where: {
        shopId,
        ...(locationId && { locationId }),
        action: "damage",
        createdAt: { gte: start, lte: end },
      },
      select: { damageLossValue: true },
    }),
    db.udharLedger.findMany({
      where: {
        shopId,
        ...(locationId && { locationId }),
        type: "debit",
        // "Udhar given this period" = credit genuinely extended to customers: bill credit
        // (mode "credit") and manual credit adjustments. Exclude system-generated debits —
        // payment reversals, negative-balance repairs, and pre-existing opening balances —
        // which would otherwise inflate the metric (e.g. every clamp adds a system_repair).
        mode: { in: ["credit", "adjustment"] },
        businessDate: { gte: start, lte: end },
      },
      select: { amount: true },
    }),
    db.udharLedger.findMany({
      where: {
        shopId,
        ...(locationId && { locationId }),
        type: "payment",
        mode: { not: "reversal" },
        reversedAt: null,
        businessDate: { gte: start, lte: end },
      },
      select: { amount: true },
    }),
    db.expense.findMany({
      where: { shopId, ...(locationId && { locationId }), deletedAt: null, spentAt: { gte: start, lte: end } },
      select: { amount: true },
    }),
  ]);

  const grossSales = sumMoney(bills.map((b) => b.grandTotal));
  const grossProfit = sumMoney(bills.map((b) => b.grossProfit));
  const inventoryLoss = sumMoney(damageEntries.map((d) => d.damageLossValue));
  const operatingExpenses = sumMoney(operatingExpenseRows.map((e) => e.amount));
  // Net profit = trading profit minus damage losses minus operating expenses (rent, salary…).
  const netProfit = subtractMoney(subtractMoney(grossProfit, inventoryLoss), operatingExpenses);

  const cashCollected = sumPaymentsByMode(billPayments, "cash");
  const upiCollected = sumPaymentsByMode(billPayments, "upi");
  const bankCollected = sumPaymentsByMode(billPayments, "bank");
  const udharGivenThisPeriod = sumMoney(udharCreated.map((u) => u.amount));
  const udharRecoveredThisPeriod = sumMoney(udharRecovered.map((u) => u.amount));
  const cancelledBillsValue = sumMoney(cancelledBills.map((b) => b.grandTotal));

  return {
    range: range ?? "custom",
    from: start.toISOString(),
    to: end.toISOString(),
    totalBills: bills.length,
    cancelledBills: cancelledBills.length,
    cancelledBillsValue,
    grossSales,
    grossProfit,
    inventoryLoss,
    operatingExpenses,
    netProfit,
    cashCollected,
    upiCollected,
    bankCollected,
    udharGivenThisPeriod,
    udharRecoveredThisPeriod,
    totalCollected: addMoney(cashCollected, upiCollected, bankCollected, udharRecoveredThisPeriod),
  };
}

// ─────────────────────────────────────────────────────────────
// GST REPORT — taxable sales + jurisdiction-aware GST collected for a period.
// Invoice discounts reduce the taxable base first. Exclusive bills then carry
// tax on top; inclusive bills carry it inside the discounted entered value.
// ─────────────────────────────────────────────────────────────
export async function getGstReport(shopId, { range, from, to, locationId } = {}) {
  const { start, end } = getDateRange(range, from, to, env.DAILY_CLOSING_TIMEZONE);

  const [shop, bills] = await Promise.all([
    db.shop.findUnique({ where: { id: shopId }, select: { gstNumber: true } }),
    db.bill.findMany({
      where: { shopId, ...(locationId && { locationId }), ...GST_BILL_FILTER, businessDate: { gte: start, lte: end } },
      select: { subtotal: true, discount: true, gst: true, gstMode: true, buyerStateCode: true },
    }),
  ]);
  const sellerStateCode = validateGstin(shop?.gstNumber).stateCode || "";

  let gstCollected = 0;
  let taxableSales = 0;
  let gstBills = 0;
  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  for (const bill of bills) {
    const gst = Number(bill.gst) || 0;
    gstCollected = addMoney(gstCollected, gst);
    const discountedEnteredValue = subtractMoney(Number(bill.subtotal) || 0, Number(bill.discount) || 0);
    const taxable = bill.gstMode === "exclusive"
      ? discountedEnteredValue
      : subtractMoney(discountedEnteredValue, gst);
    taxableSales = addMoney(taxableSales, taxable);
    if (gst !== 0) gstBills += 1;
    const buyerStateCode = String(bill.buyerStateCode || "");
    const interstate = Boolean(sellerStateCode && /^\d{2}$/.test(buyerStateCode) && buyerStateCode !== sellerStateCode);
    if (interstate) igst = addMoney(igst, gst);
    else {
      const central = round2(gst / 2);
      cgst = addMoney(cgst, central);
      sgst = addMoney(sgst, subtractMoney(gst, central));
    }
  }

  return {
    range: range ?? "custom",
    from: start.toISOString(),
    to: end.toISOString(),
    totalBills: bills.length,
    gstBills,
    taxableSales: round2(taxableSales),
    gstCollected: round2(gstCollected),
    cgst: round2(cgst),
    sgst: round2(sgst),
    igst: round2(igst),
  };
}

// ─────────────────────────────────────────────────────────────
// MONTHLY BREAKDOWN — grouped query pattern avoids obvious N+1 bill fetching
// ─────────────────────────────────────────────────────────────
export async function getMonthlyBreakdown(shopId, { year, untilMonth, locationId }) {
  const tz = env.DAILY_CLOSING_TIMEZONE;
  const daysInUntilMonth = new Date(Date.UTC(year, untilMonth, 0)).getUTCDate();
  const start = dateRangeForDateOnly(`${year}-01-01`, tz).start;
  const end = dateRangeForDateOnly(`${year}-${String(untilMonth).padStart(2, "0")}-${String(daysInUntilMonth).padStart(2, "0")}`, tz).end;
  const [bills, damageRows] = await Promise.all([
    db.bill.findMany({
      where: { shopId, ...(locationId && { locationId }), ...REAL_SALE_BILL_FILTER, businessDate: { gte: start, lte: end } },
      select: { grandTotal: true, grossProfit: true, businessDate: true },
    }),
    db.stockLedger.findMany({
      where: { shopId, ...(locationId && { locationId }), action: "damage", createdAt: { gte: start, lte: end } },
      select: { damageLossValue: true, createdAt: true },
    }),
  ]);

  // Bucket once, then read the buckets. These two passes used to be filters INSIDE the
  // month loop, so a 12-month report placed every bill twelve times to keep one answer.
  //
  // Every row here is inside [start, end] by construction, so it is on or after January's
  // boundary and the scan below always lands on a real month.
  const monthStarts = monthStartsInShopTz(year, tz);
  const byMonth = (rows, field) => {
    const buckets = new Map();
    for (const row of rows) {
      const at = new Date(row[field]).getTime();
      let month = 1;
      while (month < 12 && at >= monthStarts[month]) month += 1;
      const bucket = buckets.get(month);
      if (bucket) bucket.push(row);
      else buckets.set(month, [row]);
    }
    return buckets;
  };
  const billsByMonth = byMonth(bills, "businessDate");
  const damageByMonth = byMonth(damageRows, "createdAt");

  const months = [];
  for (let m = 1; m <= untilMonth; m++) {
    const monthBills = billsByMonth.get(m) ?? [];
    const monthDamage = damageByMonth.get(m) ?? [];
    const grossSales = sumMoney(monthBills.map((b) => b.grandTotal));
    const grossProfit = sumMoney(monthBills.map((b) => b.grossProfit));
    const inventoryLoss = sumMoney(monthDamage.map((d) => d.damageLossValue));
    months.push({
      month: m,
      monthName: monthNames()[m - 1],
      year,
      totalBills: monthBills.length,
      grossSales,
      grossProfit,
      inventoryLoss,
      netProfit: subtractMoney(grossProfit, inventoryLoss),
    });
  }

  return { year, months };
}

// ─────────────────────────────────────────────────────────────
// TOP PRODUCTS by revenue/quantity
// ─────────────────────────────────────────────────────────────
export async function getTopProducts(shopId, { from, to, locationId, limit = DEFAULT_TOP_LIMIT, includeProfit = false } = {}, client = db) {
  const safeLimit = Math.min(Math.max(Number(limit) || DEFAULT_TOP_LIMIT, 1), MAX_TOP_LIMIT);
  const range = normalizeDateRange({ from, to });
  const billFilter = activeSalesWhere(shopId, range.start, range.end, locationId);

  const items = await client.billItem.findMany({
    where: { bill: billFilter },
    select: {
      name: true,
      productId: true,
      lineTotal: true,
      lineProfit: true,
      quantityInBaseUnit: true,
    },
  });

  const agg = new Map();
  for (const item of items) {
    const key = item.productId ?? `name:${item.name}`;
    const row = agg.get(key) ?? { productId: item.productId ?? null, productName: item.name, quantitySoldBase: 0, revenue: 0, grossProfit: 0 };
    row.revenue += item.lineTotal;
    row.grossProfit += item.lineProfit;
    row.quantitySoldBase += item.quantityInBaseUnit;
    agg.set(key, row);
  }

  return Array.from(agg.values())
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, safeLimit)
    .map((p, index) => ({
      productId: p.productId,
      productName: p.productName,
      quantitySoldBase: round2(p.quantitySoldBase),
      revenuePaise: toPaise(p.revenue),
      ...(includeProfit ? { grossProfitPaise: toPaise(p.grossProfit) } : {}),
      rank: index + 1,
    }));
}

// ─────────────────────────────────────────────────────────────
// INVENTORY HEALTH
// ─────────────────────────────────────────────────────────────
export async function getInventoryHealth(shopId, { includeCost = false, windowDays = 30, locationId } = {}) {
  const since = zonedDayStartDaysAgo(new Date(), Number(windowDays || 30));
  const [products, soldItems] = await Promise.all([
    db.product.findMany({
      where: { shopId },
      // Ten columns of the fifty a Product carries. The rest — imageUrl (a data URL on
      // catalogues that use one), description, the JSON attribute blobs, every *Paise
      // mirror — were read for every product in the shop and then dropped.
      select: {
        id: true,
        name: true,
        deletedAt: true,
        baseUnit: true,
        rateUnit: true,
        stockBaseQty: true,
        lowStockThreshold: true,
        category: true,
        costPerRateUnit: true,
        defaultPricePerRateUnit: true,
      },
      orderBy: { name: "asc" },
    }),
    db.billItem.findMany({
      where: { bill: { shopId, ...(locationId && { locationId }), ...REAL_SALE_BILL_FILTER, businessDate: { gte: since } } },
      select: { productId: true, name: true, quantityInBaseUnit: true, lineTotal: true },
    }),
  ]);

  const soldByProduct = new Map();
  for (const item of soldItems) {
    const key = item.productId ?? `name:${item.name}`;
    const row = soldByProduct.get(key) ?? { productId: item.productId, productName: item.name, quantitySoldBase: 0, revenue: 0 };
    row.quantitySoldBase += item.quantityInBaseUnit;
    row.revenue += item.lineTotal;
    soldByProduct.set(key, row);
  }

  const activeProducts = products.filter((p) => !p.deletedAt);
  const reportLocation = await resolveOperationalLocation(shopId, locationId);
  // Unbounded: this walks EVERY active product, so a per-product lookup here cost
  // the whole catalogue in queries — the same defect /inventory carried.
  const stockByProduct = await getLocationQuantitiesByProduct(db, shopId, reportLocation, activeProducts);
  const movementRows = activeProducts.map((p) => ({
    productId: p.id,
    productName: p.name,
    stockBaseQty: stockByProduct.get(p.id) ?? 0,
    baseUnit: p.baseUnit,
    lowStockThreshold: p.lowStockThreshold,
    quantitySoldBase: round2(soldByProduct.get(p.id)?.quantitySoldBase ?? 0),
    revenuePaise: toPaise(soldByProduct.get(p.id)?.revenue ?? 0),
  }));

  const result = {
    lowStock: movementRows.filter((p) => p.lowStockThreshold > 0 && p.stockBaseQty <= p.lowStockThreshold),
    deadStock: movementRows.filter((p) => p.quantitySoldBase === 0),
    fastMoving: [...movementRows].sort((a, b) => b.quantitySoldBase - a.quantitySoldBase).slice(0, 20),
    slowMoving: [...movementRows].sort((a, b) => a.quantitySoldBase - b.quantitySoldBase).slice(0, 20),
    negativeStock: movementRows.filter((p) => p.stockBaseQty < 0),
    totalProducts: products.length,
    activeProducts: activeProducts.length,
    inactiveProducts: products.filter((p) => p.deletedAt).length,
    windowDays: Number(windowDays || 30),
  };

  if (includeCost) {
    const branchStockByProduct = new Map(movementRows.map((row) => [row.productId, row.stockBaseQty]));
    // Stock is held in base units (g, ml, piece) while cost and price are per
    // rate unit (kg, l, piece). Multiplying the two directly values a 40 kg sack
    // of atta as if it were 40,000 kg — on a real kirana catalogue that
    // overstated closing stock by ~85x. Convert before valuing.
    //
    // And convert through the product's PACK when its rate unit is a pack word.
    // The starter catalogue quotes 7Up per "bottle", which the unit table does not
    // know, so this map threw on the first such product and the whole valuation
    // failed — for every shop that had loaded the starter catalogue.
    const factors = await rateUnitFactorsFor(db, shopId, activeProducts);
    const valuation = activeProducts.map((p) => {
      const rateQty = Number(branchStockByProduct.get(p.id) || 0) / factors.get(p.id);
      return {
        category: p.category || "general",
        costValue: rateQty * Number(p.costPerRateUnit || 0),
        retailValue: rateQty * Number(p.defaultPricePerRateUnit || 0),
      };
    });

    const byCategory = new Map();
    for (const row of valuation) {
      const entry = byCategory.get(row.category) ?? { category: row.category, costValue: 0, retailValue: 0, productCount: 0 };
      entry.costValue += row.costValue;
      entry.retailValue += row.retailValue;
      entry.productCount += 1;
      byCategory.set(row.category, entry);
    }

    const totalCost = sumMoney(valuation.map((row) => row.costValue));
    const totalRetail = sumMoney(valuation.map((row) => row.retailValue));
    result.totalInventoryCostPaise = toPaise(totalCost);
    result.totalInventoryRetailPaise = toPaise(totalRetail);
    result.potentialMarginPaise = toPaise(subtractMoney(totalRetail, totalCost));
    result.inventoryValuationByCategory = [...byCategory.values()]
      .map((entry) => ({
        category: entry.category,
        productCount: entry.productCount,
        costValuePaise: toPaise(entry.costValue),
        retailValuePaise: toPaise(entry.retailValue),
      }))
      .sort((a, b) => b.costValuePaise - a.costValuePaise);
    // Unit-aware now; the only remaining approximation is weighted-average cost.
    result.inventoryCostEstimate = false;
  }

  return result;
}

// ─────────────────────────────────────────────────────────────
// STAFF-WISE SALES
// Phase 12: group by server-trusted Bill.createdByUserId. Legacy/null bills
// are kept in an Unknown/Legacy bucket instead of inventing cashier data.
// ─────────────────────────────────────────────────────────────
export async function getStaffSales(shopId, { from, to, locationId } = {}) {
  const { start, end } = normalizeDateRange({ from, to });
  await enforceReportRangeLimit(shopId, { start, end }, "custom");

  // No status filter: this report buckets active and cancelled bills per staff member below,
  // so it needs both. Deleted bills are a different matter — they belong to neither bucket.
  // Not activeSalesWhere: this report counts cancelled bills too, so it filters on
  // deletedAt alone. The payment query reuses the identical clause.
  const staffBillsWhere = { shopId, ...(locationId && { locationId }), deletedAt: null, businessDate: { gte: start, lte: end } };
  const [bills, payments] = await Promise.all([
    db.bill.findMany({
      where: staffBillsWhere,
      select: { id: true, status: true, grandTotal: true, creditAmount: true, createdByUserId: true },
    }),
    // Only cash and upi are totalled per staff member.
    db.payment.findMany({
      where: { status: "confirmed", mode: { in: ["cash", "upi"] }, bill: staffBillsWhere },
      select: { billId: true, amount: true, mode: true, status: true },
    }),
  ]);
  const paymentsByBill = groupPaymentsByBill(payments);

  const userIds = [...new Set(bills.map((b) => b.createdByUserId).filter(Boolean))];
  const users = userIds.length
    ? await db.user.findMany({
        where: { shopId, id: { in: userIds } },
        select: { id: true, name: true, role: true },
      })
    : [];
  const userMap = new Map(users.map((u) => [u.id, u]));
  const groups = new Map();

  function getGroup(userId) {
    const key = userId || "legacy";
    if (!groups.has(key)) {
      const user = userId ? userMap.get(userId) : null;
      groups.set(key, {
        userId: userId ?? null,
        userName: user?.name ?? "Unknown / Legacy",
        userRole: user?.role ?? null,
        billCount: 0,
        sales: 0,
        cash: 0,
        upi: 0,
        udhar: 0,
        cancelledBills: 0,
      });
    }
    return groups.get(key);
  }

  for (const bill of bills) {
    const group = getGroup(bill.createdByUserId ?? null);
    if (bill.status === "cancelled") {
      group.cancelledBills += 1;
      continue;
    }
    if (bill.status !== "active") continue;
    group.billCount += 1;
    group.sales = addMoney(group.sales, bill.grandTotal);
    const billPayments = paymentsByBill.get(bill.id) ?? NO_PAYMENTS;
    group.cash = addMoney(group.cash, sumPaymentsByMode(billPayments, "cash"));
    group.upi = addMoney(group.upi, sumPaymentsByMode(billPayments, "upi"));
    group.udhar = addMoney(group.udhar, bill.creditAmount);
  }

  const staff = Array.from(groups.values()).map((row) => ({
    userId: row.userId,
    userName: row.userName,
    userRole: row.userRole,
    billCount: row.billCount,
    salesPaise: toPaise(row.sales),
    cashPaise: toPaise(row.cash),
    upiPaise: toPaise(row.upi),
    udharPaise: toPaise(row.udhar),
    cancelledBills: row.cancelledBills,
    averageBillValuePaise: row.billCount ? toPaise(row.sales / row.billCount) : 0,
  })).sort((a, b) => b.salesPaise - a.salesPaise);

  return {
    from: start.toISOString(),
    to: end.toISOString(),
    staff,
    legacyBucketIncluded: staff.some((row) => row.userId === null),
  };
}

// ─────────────────────────────────────────────────────────────
// PAYMENT SUMMARY — backward-compatible existing endpoint
// ─────────────────────────────────────────────────────────────
export async function getPaymentSummary(shopId, { from, to, locationId }) {
  const { start, end } = getDateRange(null, from, to, env.DAILY_CLOSING_TIMEZONE);

  const [payments, bills, oldUdharRecovered, purchases] = await Promise.all([
    db.payment.findMany({
      where: {
        bill: { shopId, ...(locationId && { locationId }), ...REAL_SALE_BILL_FILTER, businessDate: { gte: start, lte: end } },
      },
      select: { mode: true, amount: true },
    }),
    db.bill.findMany({
      where: activeSalesWhere(shopId, start, end, locationId),
      select: { creditAmount: true },
    }),
    db.udharLedger.findMany({
      where: { shopId, ...(locationId && { locationId }), type: "payment", mode: { in: ["cash", "upi", "bank"] }, businessDate: { gte: start, lte: end }, reversedAt: null },
      select: { mode: true, amount: true },
    }),
    db.purchaseHistory.findMany({
      where: { shopId, ...(locationId && { locationId }), createdAt: { gte: start, lte: end } },
      select: { id: true, purchasePaymentMode: true, purchasePaidAmount: true, purchaseDueAmount: true },
    }),
  ]);
  // The payment mode is how the shop paid while buying, so it must not claim money paid later.
  const settled = await settledPaiseByPurchase(db, shopId, purchases.map((purchase) => purchase.id));

  const summary = {
    cash: 0,
    upi: 0,
    bank: 0,
    credit: 0,
    total: 0,
    oldUdharRecovered: 0,
    cashInHand: 0,
    upiReceived: 0,
    bankReceived: 0,
    purchaseCashPaid: 0,
    purchaseUpiPaid: 0,
    purchaseBankPaid: 0,
    purchaseDue: 0,
    netCashInHand: 0,
  };
  for (const p of payments) {
    summary[p.mode] = addMoney(summary[p.mode] ?? 0, p.amount);
    summary.total = addMoney(summary.total, p.amount);
  }
  summary.credit = sumMoney(bills.map((b) => b.creditAmount));
  summary.total = addMoney(summary.total, summary.credit);
  for (const p of oldUdharRecovered) {
    summary.oldUdharRecovered = addMoney(summary.oldUdharRecovered, p.amount);
    if (p.mode === "cash") summary.cashInHand = addMoney(summary.cashInHand, p.amount);
    if (p.mode === "upi") summary.upiReceived = addMoney(summary.upiReceived, p.amount);
    if (p.mode === "bank") summary.bankReceived = addMoney(summary.bankReceived, p.amount);
  }
  for (const purchase of purchases) {
    const paid = fromPaise(Number(paidWhileBuyingPaise(purchase, settled)));
    const mode = String(purchase.purchasePaymentMode || "").toLowerCase();
    if (mode === "cash") summary.purchaseCashPaid = addMoney(summary.purchaseCashPaid, paid);
    if (mode === "upi") summary.purchaseUpiPaid = addMoney(summary.purchaseUpiPaid, paid);
    if (mode === "bank") summary.purchaseBankPaid = addMoney(summary.purchaseBankPaid, paid);
    summary.purchaseDue = addMoney(summary.purchaseDue, purchase.purchaseDueAmount || 0);
  }
  summary.cashInHand = addMoney(summary.cashInHand, summary.cash);
  summary.upiReceived = addMoney(summary.upiReceived, summary.upi);
  summary.bankReceived = addMoney(summary.bankReceived, summary.bank);
  summary.totalCollected = addMoney(summary.cashInHand, summary.upiReceived, summary.bankReceived);
  summary.netCashInHand = Math.max(0, subtractMoney(summary.cashInHand, summary.purchaseCashPaid));
  summary.netBankInHand = Math.max(0, subtractMoney(summary.bankReceived, summary.purchaseBankPaid));

  return { from: start.toISOString(), to: end.toISOString(), ...summary };
}

// ─────────────────────────────────────────────────────────────
// DAILY CLOSING SNAPSHOT SERVICE WRAPPERS
// Kept here for backward compatibility with Phase 11 imports/tests. The real
// persisted implementation lives in dailyClosingSnapshot.service.js.
// ─────────────────────────────────────────────────────────────
// Owner-only all-time parity gate between the operational report authority and the
// append-only accounting journal. This deliberately avoids date/location filters:
// cancellation and restore rows are journaled at activity time, while operational
// reports describe the bill's current state, and FinancialLedger has no locationId.
// A scoped comparison would therefore look precise while comparing different truths.
//
// Recycle-bin bills are excluded here exactly as they are everywhere else, because
// softDeleteBill posts a reversing journal entry (postBillDeletedLedger). Note that entry
// deliberately leaves udhar_debit standing — a delete does not forgive the debt — which is
// why `outstanding` below can still read every customer's balance and net to zero.
export async function getFinancialLedgerReconciliation(shopId) {
  const [activeBills, billPayments, recoveredUdhar, customers, ledgerRows] = await Promise.all([
    // Whole-shop, all-time: the widest read in the file. One column is enough.
    db.bill.findMany({
      where: { shopId, ...REAL_SALE_BILL_FILTER },
      select: { grandTotal: true },
    }),
    db.payment.findMany({
      where: {
        status: "confirmed",
        mode: { in: ["cash", "upi", "bank"] },
        bill: { shopId, ...REAL_SALE_BILL_FILTER },
      },
      // status is selected because sumPaymentsByMode re-checks it in JS.
      select: { amount: true, mode: true, status: true },
    }),
    db.udharLedger.findMany({
      where: {
        shopId,
        type: "payment",
        mode: { in: ["cash", "upi", "bank"] },
        reversedAt: null,
      },
      select: { mode: true, amount: true },
    }),
    db.customer.findMany({
      where: { shopId },
      select: { udharAmount: true },
    }),
    db.financialLedger.findMany({
      where: { shopId },
      select: { entryType: true, amountPaise: true },
    }),
  ]);

  const operational = {
    sales: sumMoney(activeBills.map((bill) => bill.grandTotal)),
    cashCollected: addMoney(
      sumPaymentsByMode(billPayments, "cash"),
      sumMoney(recoveredUdhar.filter((row) => row.mode === "cash").map((row) => row.amount))
    ),
    upiCollected: addMoney(
      sumPaymentsByMode(billPayments, "upi"),
      sumMoney(recoveredUdhar.filter((row) => row.mode === "upi").map((row) => row.amount))
    ),
    bankCollected: addMoney(
      sumPaymentsByMode(billPayments, "bank"),
      sumMoney(recoveredUdhar.filter((row) => row.mode === "bank").map((row) => row.amount))
    ),
    outstanding: sumMoney(customers.map((customer) => customer.udharAmount)),
  };
  const journalSummary = summarizeFinancialLedger(ledgerRows);
  const journal = {
    sales: journalSummary.sales,
    cashCollected: journalSummary.cashCollected,
    upiCollected: journalSummary.upiCollected,
    bankCollected: journalSummary.bankCollected,
    outstanding: journalSummary.outstanding,
  };
  const variancePaise = Object.fromEntries(
    Object.keys(operational).map((key) => [key, toPaise(journal[key]) - toPaise(operational[key])])
  );
  const readyForCutover = Object.values(variancePaise).every((variance) => variance === 0);

  return {
    authority: "operational_tables_and_locked_snapshots",
    journalRole: "append_only_reconciliation_candidate",
    comparisonScope: "shop_all_time_current_state",
    readyForCutover,
    operational,
    journal,
    variancePaise,
    rowCounts: {
      activeBills: activeBills.length,
      recoveredUdharPayments: recoveredUdhar.length,
      customers: customers.length,
      financialLedger: ledgerRows.length,
    },
    unsupportedUntilBackfill: ["historical_period_restatement", "location_scoped_journal"],
    generatedAt: new Date().toISOString(),
  };
}

export async function generateDailyClosingSnapshot(shopId, storeIdOrDate, maybeDate, options = {}) {
  const date = maybeDate ?? storeIdOrDate;
  const storeId = maybeDate ? storeIdOrDate : null;
  const mod = await import("./dailyClosingSnapshot.service.js");
  return mod.generateDailyClosingSnapshot(shopId, date, { ...options, storeId });
}

export async function getDailyClosingSnapshot(shopId, storeIdOrDate, maybeDate) {
  const date = maybeDate ?? storeIdOrDate;
  const storeId = maybeDate ? storeIdOrDate : null;
  const mod = await import("./dailyClosingSnapshot.service.js");
  return mod.getDailyClosingSnapshot(shopId, date, storeId);
}

export async function refreshDailyClosingSnapshot(shopId, storeIdOrDate, maybeDate, options = {}) {
  const date = maybeDate ?? storeIdOrDate;
  const storeId = maybeDate ? storeIdOrDate : null;
  const mod = await import("./dailyClosingSnapshot.service.js");
  return mod.refreshDailyClosingSnapshot(shopId, date, { ...options, storeId });
}

// ─────────────────────────────────────────────────────────────
// EXPORT — raw data for CSV / Excel download
// ─────────────────────────────────────────────────────────────
export async function exportBillsData(shopId, { from, to, status, locationId, limit, cursor } = {}) {
  // Bounded like the stock export: a year of trading is ~48k line rows and 17 MB
  // in a single synchronous response. The async export job remains the unbounded
  // path because it writes to storage rather than to a handset.
  const take = Math.min(Number(limit) || SYNC_EXPORT_BILL_LIMIT, SYNC_EXPORT_BILL_LIMIT);
  const where = {
    shopId,
    // Matches listBills: `status: "all"` means every status, not every row — a bill in the
    // recycle bin is off the books and must not reappear in an accountant's CSV.
    deletedAt: null,
    ...(locationId && { locationId }),
    ...(status && status !== "all" ? { status } : {}),
    ...(from || to ? { businessDate: exportDateBounds(from, to) } : {}),
  };

  const fetched = await db.bill.findMany({
    where,
    // The CSV below names every column it writes, and this is the list. A BillItem
    // carries about forty columns — pricing-rule provenance, cost mirrors, the whole
    // *Paise set — and the export was reading all of them for each of ~48k line rows
    // to write seven.
    select: {
      id: true,
      billNo: true,
      businessDate: true,
      billType: true,
      status: true,
      customerName: true,
      discount: true,
      grandTotal: true,
      paidAmount: true,
      creditAmount: true,
      grossProfit: true,
      items: {
        select: {
          name: true,
          quantity: true,
          enteredUnit: true,
          ratePerRateUnit: true,
          lineTotal: true,
          lineProfit: true,
          gstRate: true,
        },
      },
      payments: { select: { mode: true, amount: true } },
    },
    orderBy: [{ businessDate: "desc" }, { id: "desc" }],
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    take: take + 1,
  });
  const truncated = fetched.length > take;
  const bills = truncated ? fetched.slice(0, take) : fetched;

  const rows = [];
  for (const b of bills) {
    for (const item of b.items) {
      rows.push({
        billNo: b.billNo,
        date: b.businessDate.toISOString().split("T")[0],
        time: b.businessDate.toTimeString().slice(0, 5),
        billType: b.billType,
        status: b.status,
        customerName: b.customerName,
        productName: item.name,
        quantity: item.quantity,
        unit: item.enteredUnit,
        rate: item.ratePerRateUnit,
        lineTotal: item.lineTotal,
        lineProfit: item.lineProfit,
        gstRate: item.gstRate,
        discount: b.discount,
        grandTotal: b.grandTotal,
        paidAmount: b.paidAmount,
        udharAmount: b.creditAmount,
        grossProfit: b.grossProfit,
        paymentModes: b.payments.map((p) => `${p.mode}:${p.amount}`).join("|"),
      });
    }
    if (!b.items.length) {
      rows.push({
        billNo: b.billNo,
        date: b.businessDate.toISOString().split("T")[0],
        time: b.businessDate.toTimeString().slice(0, 5),
        billType: b.billType,
        status: b.status,
        customerName: b.customerName,
        productName: "",
        quantity: "",
        unit: "",
        rate: "",
        lineTotal: "",
        lineProfit: "",
        gstRate: "",
        discount: b.discount,
        grandTotal: b.grandTotal,
        paidAmount: b.paidAmount,
        udharAmount: b.creditAmount,
        grossProfit: b.grossProfit,
        paymentModes: b.payments.map((p) => `${p.mode}:${p.amount}`).join("|"),
      });
    }
  }

  return { rows, count: bills.length, truncated, limit: take, nextCursor: truncated ? bills.at(-1)?.id ?? null : null };
}

/**
 * Synchronous exports stream straight into an owner's phone, so they are
 * bounded on both axes. Without this a year of trading returns every stock
 * ledger row in one response — 50k rows and tens of megabytes on a mobile PWA.
 * `truncated` tells the caller to narrow the range or use the async export job.
 */
export const SYNC_EXPORT_ROW_LIMIT = 10000;
/** Bills are capped by document, not line: each bill expands to several rows. */
export const SYNC_EXPORT_BILL_LIMIT = 2000;
const SYNC_EXPORT_DEFAULT_WINDOW_DAYS = 90;

/**
 * A caller asking for `to=2026-07-25` means "through the end of the 25th", but
 * `new Date("2026-07-25")` is midnight at its START — so the whole day fell
 * outside the range and the export silently dropped it. Every other report goes
 * through startOfDay/endOfDay in the shop timezone; the exports were the only
 * place that skipped them.
 */
export function exportDateBounds(from, to) {
  return {
    ...(from ? { gte: startOfDay(new Date(from)) } : {}),
    ...(to ? { lte: endOfDay(new Date(to)) } : {}),
  };
}

function boundedExportWindow(from, to) {
  if (from || to) return exportDateBounds(from, to);
  // No window asked for: default to a recent window rather than all history.
  const start = new Date();
  start.setDate(start.getDate() - SYNC_EXPORT_DEFAULT_WINDOW_DAYS);
  return { gte: startOfDay(start) };
}

export async function exportStockLedgerData(shopId, { from, to, productId, locationId, limit, cursor, allHistory = false } = {}) {
  const take = Math.min(Number(limit) || SYNC_EXPORT_ROW_LIMIT, SYNC_EXPORT_ROW_LIMIT);
  const where = {
    shopId,
    ...(locationId && { locationId }),
    ...(productId ? { productId } : {}),
    ...(!allHistory || from || to ? { createdAt: boundedExportWindow(from, to) } : {}),
  };
  const rows = await db.stockLedger.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), take: take + 1 });
  const truncated = rows.length > take;
  return {
    rows: truncated ? rows.slice(0, take) : rows,
    count: truncated ? take : rows.length,
    truncated,
    limit: take,
    defaultWindowDays: from || to ? null : SYNC_EXPORT_DEFAULT_WINDOW_DAYS,
    nextCursor: truncated ? rows[take - 1]?.id ?? null : null,
  };
}

export async function exportUdharData(shopId) {
  const customers = await db.customer.findMany({
    where: { shopId, deletedAt: null },
    include: {
      udharLedger: { orderBy: { businessDate: "asc" } },
    },
  });

  return customers.map((c) => ({
    id: c.id,
    name: c.name,
    mobile: c.mobile || "",
    type: c.type,
    outstandingBalance: c.udharAmount,
    entries: c.udharLedger.map((e) => ({
      date: e.businessDate.toISOString().split("T")[0],
      type: e.type,
      amount: e.amount,
      mode: e.mode,
      billNo: e.billNo || "",
      note: e.note || "",
    })),
  }));
}

// monthInShopTz is no longer on the monthly-breakdown path — monthStartsInShopTz is —
// but it stays exported as that path's SPECIFICATION. report-month-timezone.examples.js
// asserts the two agree on every quarter-hour of a year, in several zones, which is a
// stronger guard than either could give alone.
export const __reportInternals = { toPaise, fromPaise, normalizeDateRange, enforceReportRangeLimit, monthInShopTz, monthStartsInShopTz, zonedDayStartDaysAgo };
