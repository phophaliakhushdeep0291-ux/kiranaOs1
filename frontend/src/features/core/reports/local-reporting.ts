import { roundMoney } from "@/lib/money";
import {
  filterRowsForCurrentScope,
  offlineDB,
  type PendingSyncEvent,
} from "@/lib/offline/db";
import type { Bill, Customer, Product, Supplier } from "@/types/api";
import {
  createFinancialAggregator,
  type FinancialAggregationSnapshot,
} from "@/features/core/finance/services/FinancialAggregationService";
import { hardenLocalFinancialData } from "@/features/core/sync/local-data-hardening";
import { calculateSyncQueueCounts } from "@/features/core/sync/sync-health";
import { fromBaseQty, productDisplayUnit } from "@/features/core/products/pages/product-pricing";
import {
  findInventorySellingUnit,
  inventoryAverageUnitCost,
  inventoryDisplayQuantity,
  inventoryMovementUnit,
  inventoryPackUnitCost,
} from "@/features/core/inventory/stock-display";
import { isMergedBillTwin } from "@/features/core/sync/bill-reconciliation";
import { canonicalCategory, translateCategory } from "@/features/core/settings/business-types";
import type { Translate } from "@/features/core/settings/i18n";

/**
 * The category a report files a sale under when its product has none (or is no
 * longer in the catalogue). Kept English in the snapshot so an exported report
 * reads the same whatever language exported it; `reportCategoryLabel` puts it,
 * and every real category, into the reader's words on screen.
 */
export const UNCATEGORISED_CATEGORY = "Uncategorised";

/** A report row's category as the reader should see it. */
export function reportCategoryLabel(category: string, t: Translate): string {
  return category === UNCATEGORISED_CATEGORY ? t("reports.category.uncategorised") : translateCategory(category, t);
}

export interface DateRange {
  from: string;
  to: string;
}

/**
 * Till movements for one closing date that do not flow through sales: the float the
 * owner declares in the morning, cash added to or taken from the drawer, and expenses
 * paid in cash. Supplied by the caller because expenses are server-backed while the
 * float and movements are local.
 */
export interface DrawerAdjustments {
  rentalTenders?: { cash: number; upi: number; bank: number; other: number };
  furnitureTenders?: { cash: number; upi: number; bank: number; other: number };
  openingCash?: number;
  cashIn?: number;
  cashOut?: number;
  cashExpenses?: number;
}

export interface ReportPaymentBreakdown {
  cash: number;
  upi: number;
  bank: number;
  udhar: number;
  received: number;
  oldUdharReceived: number;
  oldUdharCashReceived: number;
  oldUdharUpiReceived: number;
  oldUdharBankReceived: number;
  purchaseCashPaid: number;
  purchaseUpiPaid: number;
  purchaseBankPaid: number;
  purchasePaid: number;
  purchaseDue: number;
  netCashInHand: number;
  netUpiInBank: number;
  netBankInBank: number;
  cashIn: number;
  upiIn: number;
  bankIn: number;
}

export interface ReportMetricWindow {
  sales: number;
  bills: number;
  cashSales: number;
  upiSales: number;
  bankSales: number;
  udharSales: number;
  paymentsReceived: number;
  discount: number;
  profitEstimate: number;
  /** Part of `sales` with no cost price, so counted wholly in `profitEstimate`. */
  uncostedRevenue: number;
  uncostedProducts: number;
}

export interface ReportTopCustomer {
  customerId: string;
  name: string;
  mobile?: string | null;
  sales: number;
  balance: number;
  bills: number;
  lastPurchase?: string | null;
}

export interface ReportTopProduct {
  productId: string;
  name: string;
  category: string;
  quantitySold: number;
  revenue: number;
  profitEstimate: number;
  marginPct: number;
  uncostedRevenue: number;
}

export interface ReportDailyPoint {
  date: string;
  label: string;
  sales: number;
  collection: number;
  profit: number;
  cash: number;
  upi: number;
  bank: number;
  udhar: number;
  stockIn: number;
  stockOut: number;
}

export interface ReportCategoryPerformance {
  name: string;
  revenue: number;
  profit: number;
}

export interface ReportStockMovementSummary {
  totalIn: number;
  totalOut: number;
  newProducts: number;
  lowStockItems: number;
}

export interface ReportLowStockItem {
  productId: string;
  name: string;
  category?: string | null;
  stock: number;
  threshold: number;
  unit?: string | null;
}

/** One pack size that has fallen below its own alert level. */
export interface ReportLowStockPack {
  productId: string;
  productName: string;
  sellingUnitId?: string;
  packName: string;
  onHandQty: number;
  threshold: number;
  reorderLevel?: number | null;
}

export interface StaffSalesRow {
  staffId: string;
  staffName: string;
  sales: number;
  bills: number;
}

export interface ReportHourlySalesRow {
  /** Local hour of day, 0–23. */
  hour: number;
  sales: number;
  bills: number;
}

export interface ReportDiscountedBill {
  billId: string;
  billNo: string;
  at: string;
  amount: number;
  reason: string | null;
}

export interface ReportDiscountSummary {
  /** All rupees given away in the range (bill-level + line-level). */
  total: number;
  /** Bill-level discount minus the coupon and loyalty portions inside it. */
  manual: number;
  coupon: number;
  loyalty: number;
  /** Per-line discounts (sum of item lineDiscount). */
  line: number;
  discountedBillCount: number;
  /** Most recent bills carrying a bill-level discount, with the typed reason. */
  recent: ReportDiscountedBill[];
}

export interface LocalReportSnapshot {
  generatedAt: string;
  range: DateRange;
  today: ReportMetricWindow;
  sevenDay: ReportMetricWindow;
  thirtyDay: ReportMetricWindow;
  selected: ReportMetricWindow;
  previousSelected: ReportMetricWindow;
  paymentBreakdown: ReportPaymentBreakdown;
  pendingUdhar: number;
  topCustomers: ReportTopCustomer[];
  topProducts: ReportTopProduct[];
  dailyTrend: ReportDailyPoint[];
  categoryPerformance: ReportCategoryPerformance[];
  stockMovement: ReportStockMovementSummary;
  lowStock: ReportLowStockItem[];
  lowStockPacks: ReportLowStockPack[];
  staffSales: StaffSalesRow[];
  discounts: ReportDiscountSummary;
  hourlySales: ReportHourlySalesRow[];
  pendingSyncCount: number;
  failedSyncCount: number;
  conflictCount: number;
  hasUnsyncedOperations: boolean;
  hasLocalData: boolean;
  dataSourceLabel: string;
}

export interface DailyClosingReport {
  rentalTenders?: DrawerAdjustments["rentalTenders"];
  furnitureTenders?: DrawerAdjustments["furnitureTenders"];
  date: string;
  totalSales: number;
  profitEstimate: number;
  /** Sales of items with no cost price; absent on a closing saved before this was tracked. */
  uncostedRevenue?: number;
  uncostedProducts?: number;
  billCount: number;
  cashSales: number;
  upiSales: number;
  bankSales: number;
  cashReceived: number;
  upiReceived: number;
  bankReceived: number;
  udharGiven: number;
  oldUdharPaymentReceived: number;
  oldUdharCashReceived: number;
  oldUdharUpiReceived: number;
  oldUdharBankReceived: number;
  purchaseCashPaid: number;
  purchaseUpiPaid: number;
  purchaseBankPaid: number;
  purchasePaid: number;
  purchaseDue: number;
  expectedCashInDrawer: number;
  expectedUpiInBank: number;
  expectedBankInBank: number;
  topSoldProducts: ReportTopProduct[];
  lowStockItems: ReportLowStockItem[];
  pendingSyncCount: number;
  failedSyncCount: number;
  conflictCount: number;
  isLocalEstimate: boolean;
  generatedAt: string;
}

type RecordLike = Record<string, unknown>;
type LocalBill = Bill & RecordLike;
type LocalBillItem = RecordLike;
type LocalPayment = RecordLike;
type LocalInventoryMovement = RecordLike;
type LocalPurchaseBill = RecordLike;

interface LocalFinanceRows {
  bills: LocalBill[];
  billItems: LocalBillItem[];
  payments: LocalPayment[];
  ledger: RecordLike[];
  products: Product[];
  customers: Customer[];
  suppliers: Supplier[];
  inventoryMovements: LocalInventoryMovement[];
  purchaseBills: LocalPurchaseBill[];
  outbox: PendingSyncEvent[];
  conflicts: RecordLike[];
}

function readNumber(value: unknown, fallback = 0): number {
  const num = Number(value ?? fallback);
  return Number.isFinite(num) ? num : fallback;
}

function readFirstNonZeroNumber(...values: unknown[]): number {
  for (const value of values) {
    if (value === "" || value === null || value === undefined) continue;
    const num = Number(value);
    if (Number.isFinite(num) && num !== 0) return num;
  }
  return 0;
}



function readString(row: RecordLike, keys: string[], fallback = ""): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return fallback;
}

function startOfLocalDay(date = new Date()): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function toDateInputValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function dateFromInput(value: string, endOfDay = false): Date {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, (month || 1) - 1, day || 1);
  if (endOfDay) date.setHours(23, 59, 59, 999);
  return date;
}

function rowDate(row: RecordLike): string {
  return readString(row, ["businessDate", "business_date", "createdAt", "created_at", "billDate", "bill_date", "updatedAt", "updated_at"]);
}

function isWithinRange(row: RecordLike, range: DateRange): boolean {
  const raw = rowDate(row);
  if (!raw) return false;
  const time = new Date(raw).getTime();
  if (!Number.isFinite(time)) return false;
  return time >= dateFromInput(range.from).getTime() && time <= dateFromInput(range.to, true).getTime();
}

function isDeleted(row: RecordLike): boolean {
  return Boolean(row.deleted_at ?? row.deletedAt ?? row.merged_into_id ?? row.mergedIntoId);
}

// A bill the SERVER permanently rejected must not keep earning revenue in local reports.
// Only "conflict" is excluded: pending/failed rows are still in flight and must keep counting,
// otherwise offline-first billing would under-report until the network returns.
function isRejectedBySync(row: RecordLike): boolean {
  return String(row.sync_status ?? row.syncStatus ?? "").toLowerCase() === "conflict";
}

function isSaleBill(row: LocalBill): boolean {
  // Estimates (kacha bills) count as sales — same money and stock effects as a pakka bill,
  // only the EST- number series differs.
  const status = String(row.status ?? "").toLowerCase();
  return !isMergedBillTwin(row) && !isRejectedBySync(row) && !status.includes("cancel");
}

function billTotal(row: LocalBill): number {
  return roundMoney(readNumber(row.grandTotal ?? row.grand_total ?? row.totalAmount ?? row.total_amount ?? row.netAmount ?? row.net_amount, 0));
}

/**
 * Discounts given in the range. Bill-level `discount` is all-in on server
 * bills (coupon + loyalty portions live inside it), so "manual" is derived by
 * subtracting those; line discounts are summed from the embedded items.
 */
/**
 * Sales bucketed by local hour of day — "when is the counter busy".
 *
 * Refunds net out, so these hours add up to the period's Total Sales. They land
 * in the hour the refund was RECORDED, not the hour of the sale it reverses:
 * Total Sales counts a return in the range the return itself falls in, so
 * bucketing it by the original sale's hour would stop the two agreeing the
 * moment somebody returns today what they bought last week.
 *
 * `bills` stays a count of sales. It answers "how many customers did I serve in
 * this hour", which a refund arriving later does not change — so an hour can
 * hold a negative amount against no bills, and that is the honest reading.
 */
export function calculateHourlySales(bills: LocalBill[], range: DateRange): ReportHourlySalesRow[] {
  const buckets = Array.from({ length: 24 }, (_, hour) => ({ hour, sales: 0, bills: 0 }));
  for (const bill of bills) {
    if (!isSaleBill(bill) || !isWithinRange(bill as RecordLike, range)) continue;
    const raw = rowDate(bill as RecordLike);
    const time = new Date(raw).getTime();
    if (!Number.isFinite(time)) continue;
    const hour = new Date(time).getHours();
    buckets[hour].sales = roundMoney(buckets[hour].sales + billTotal(bill));
    if (!String(bill.billType ?? bill.bill_type ?? "").toLowerCase().includes("return")) {
      buckets[hour].bills += 1;
    }
  }
  return buckets;
}

export function calculateDiscountSummary(bills: LocalBill[], range: DateRange): ReportDiscountSummary {
  const saleBills = bills.filter((bill) =>
    isSaleBill(bill) &&
    isWithinRange(bill as RecordLike, range) &&
    !String(bill.billType ?? bill.bill_type ?? "").toLowerCase().includes("return"));

  let billLevel = 0;
  let coupon = 0;
  let loyalty = 0;
  let line = 0;
  const discounted: ReportDiscountedBill[] = [];

  for (const bill of saleBills) {
    const record = bill as RecordLike;
    const billDiscount = roundMoney(Math.max(0, readNumber(record.discount, 0)));
    const offerDiscount = roundMoney(Math.max(0, readNumber(record.offerDiscount ?? record.offer_discount, 0)));
    const loyaltyDiscount = roundMoney(Math.max(0, readNumber(record.loyaltyDiscount ?? record.loyalty_discount, 0)));
    const items = Array.isArray(record.items) ? record.items as RecordLike[] : [];
    const lineDiscount = roundMoney(items.reduce(
      (sum, item) => sum + Math.max(0, readNumber(item.lineDiscount ?? item.line_discount, 0)),
      0,
    ));
    billLevel = roundMoney(billLevel + billDiscount);
    coupon = roundMoney(coupon + Math.min(offerDiscount, billDiscount));
    loyalty = roundMoney(loyalty + Math.min(loyaltyDiscount, Math.max(0, billDiscount - offerDiscount)));
    line = roundMoney(line + lineDiscount);
    if (billDiscount > 0 || lineDiscount > 0) {
      const reason = readString(record, ["discountReason", "discount_reason"]);
      discounted.push({
        billId: String(record.id ?? ""),
        billNo: readString(record, ["billNumber", "billNo", "bill_no"]) || String(record.id ?? "Bill"),
        at: rowDate(record),
        amount: roundMoney(billDiscount + lineDiscount),
        reason: reason || null,
      });
    }
  }

  return {
    total: roundMoney(billLevel + line),
    manual: roundMoney(Math.max(0, billLevel - coupon - loyalty)),
    coupon,
    loyalty,
    line,
    discountedBillCount: discounted.length,
    recent: discounted.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8),
  };
}

function toMetricWindow(snapshot: FinancialAggregationSnapshot): ReportMetricWindow {
  return {
    sales: snapshot.revenueToday,
    bills: snapshot.totalBillsToday,
    cashSales: snapshot.cashSalesToday,
    upiSales: snapshot.upiSalesToday,
    bankSales: snapshot.bankSalesToday,
    udharSales: snapshot.udharSalesToday,
    paymentsReceived: roundMoney(snapshot.cashSalesToday + snapshot.upiSalesToday + snapshot.bankSalesToday),
    discount: snapshot.discountToday,
    profitEstimate: snapshot.profitToday,
    uncostedRevenue: snapshot.uncostedRevenueToday,
    uncostedProducts: snapshot.uncostedProductsToday,
  };
}

function toPaymentBreakdown(snapshot: FinancialAggregationSnapshot): ReportPaymentBreakdown {
  return {
    cash: snapshot.cashSalesToday,
    upi: snapshot.upiSalesToday,
    bank: snapshot.bankSalesToday,
    udhar: snapshot.udharSalesToday,
    received: roundMoney(snapshot.cashSalesToday + snapshot.upiSalesToday + snapshot.bankSalesToday),
    oldUdharReceived: roundMoney(snapshot.cashUdharRecoveryToday + snapshot.upiUdharRecoveryToday + snapshot.bankUdharRecoveryToday),
    oldUdharCashReceived: snapshot.cashUdharRecoveryToday,
    oldUdharUpiReceived: snapshot.upiUdharRecoveryToday,
    oldUdharBankReceived: snapshot.bankUdharRecoveryToday,
    purchaseCashPaid: snapshot.supplierCashPaidToday,
    purchaseUpiPaid: snapshot.supplierUpiPaidToday,
    purchaseBankPaid: snapshot.supplierBankPaidToday,
    purchasePaid: roundMoney(snapshot.supplierCashPaidToday + snapshot.supplierUpiPaidToday + snapshot.supplierBankPaidToday),
    purchaseDue: snapshot.purchaseDueToday,
    cashIn: snapshot.totalCashCollectedToday,
    upiIn: snapshot.totalUpiCollectedToday,
    bankIn: snapshot.totalBankCollectedToday,
    netCashInHand: snapshot.cashDrawer.expectedClosingCash,
    netUpiInBank: roundMoney(snapshot.totalUpiCollectedToday - snapshot.supplierUpiPaidToday),
    netBankInBank: roundMoney(snapshot.totalBankCollectedToday - snapshot.supplierBankPaidToday),
  };
}

function topCustomersFromSnapshot(snapshot: FinancialAggregationSnapshot): ReportTopCustomer[] {
  const outstandingById = new Map(snapshot.outstandingCustomers.map((row) => [row.customerId, row.outstanding]));
  const rows = new Map<string, ReportTopCustomer>();
  for (const bill of snapshot.revenueBreakdown) {
    const customerId = bill.customerId ?? "walk-in";
    const existing = rows.get(customerId) ?? {
      customerId,
      name: bill.customerName,
      mobile: null,
      sales: 0,
      balance: outstandingById.get(customerId) ?? 0,
      bills: 0,
      lastPurchase: bill.date,
    };
    existing.sales = roundMoney(existing.sales + bill.amount);
    existing.bills += 1;
    if (!existing.lastPurchase || bill.date > existing.lastPurchase) existing.lastPurchase = bill.date;
    rows.set(customerId, existing);
  }
  for (const customer of snapshot.outstandingCustomers) {
    if (rows.has(customer.customerId)) continue;
    rows.set(customer.customerId, {
      customerId: customer.customerId,
      name: customer.customerName,
      mobile: customer.mobile,
      sales: 0,
      balance: customer.outstanding,
      bills: 0,
      lastPurchase: null,
    });
  }
  return [...rows.values()].sort((a, b) => b.sales - a.sales || b.balance - a.balance).slice(0, 10);
}

function topProductsFromSnapshot(snapshot: FinancialAggregationSnapshot, products: Product[]): ReportTopProduct[] {
  const productById = new Map(products.map((product) => [product.id, product]));
  return snapshot.profitByProduct.slice(0, 10).map((row) => ({
    productId: row.productId,
    name: row.productName,
    category: canonicalCategory(productById.get(row.productId)?.category) || UNCATEGORISED_CATEGORY,
    quantitySold: row.quantity,
    revenue: row.revenue,
    profitEstimate: row.profit,
    marginPct: row.marginPct,
    uncostedRevenue: row.uncostedRevenue,
  }));
}

function categoryPerformanceFromSnapshot(
  snapshot: FinancialAggregationSnapshot,
  products: Product[],
): ReportCategoryPerformance[] {
  const categoryByProduct = new Map(products.map((product) => [product.id, canonicalCategory(product.category) || UNCATEGORISED_CATEGORY]));
  const categories = new Map<string, ReportCategoryPerformance>();
  for (const row of snapshot.profitByProduct) {
    const name = categoryByProduct.get(row.productId) || UNCATEGORISED_CATEGORY;
    const current = categories.get(name) ?? { name, revenue: 0, profit: 0 };
    current.revenue = roundMoney(current.revenue + row.revenue);
    current.profit = roundMoney(current.profit + row.profit);
    categories.set(name, current);
  }
  return [...categories.values()]
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 6);
}

function previousRange(range: DateRange): DateRange {
  const start = dateFromInput(range.from);
  const end = dateFromInput(range.to);
  const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1);
  const previousTo = addDays(start, -1);
  const previousFrom = addDays(previousTo, -(days - 1));
  return { from: toDateInputValue(previousFrom), to: toDateInputValue(previousTo) };
}

function chartDays(range: DateRange): string[] {
  const start = dateFromInput(range.from);
  const end = dateFromInput(range.to);
  const result: string[] = [];
  for (let date = start; date <= end; date = addDays(date, 1)) {
    result.push(toDateInputValue(date));
  }
  return result.slice(-31);
}

function movementValue(
  movement: LocalInventoryMovement,
  productsById: Map<string, Product>,
): { inbound: number; outbound: number } {
  const action = readString(movement, ["action", "type", "movementType", "movement_type"]).toLowerCase();
  const change = readFirstNonZeroNumber(
    movement.changeBaseQty,
    movement.change_base_qty,
    movement.quantityChange,
    movement.quantity_change,
    movement.quantity,
  );
  const productId = readString(movement, ["productId", "product_id"]);
  const product = productsById.get(productId);
  // Quantity sign is authoritative. Action names are only a legacy fallback for
  // rows that did not persist a usable quantity; e.g. "purchase_return" contains
  // "purchase" but is still stock-out.
  const outbound = change < 0 || (change === 0 && /sale|out|damage|return_to_supplier|purchase_return|expired/.test(action));
  const inbound = change > 0 || (change === 0 && /purchase|stock_in|add|receive|return_from_customer/.test(action));
  const purchaseValue = readFirstNonZeroNumber(
    movement.totalCost,
    movement.total_cost,
    movement.purchaseBillAmount,
    movement.purchase_bill_amount,
    movement.billAmount,
    movement.bill_amount,
  );
  const lossValue = readFirstNonZeroNumber(
    movement.damageLossValue,
    movement.damage_loss_value,
    movement.valueImpact,
    movement.value_impact,
  );
  const movementUnitId = readString(movement, ["sellingUnitId", "selling_unit_id"]);
  const recordedUnit = readString(movement, [
    "sellingUnitCode", "selling_unit_code", "enteredUnit", "entered_unit", "displayUnit", "display_unit", "unit",
  ]);
  const sellingUnit = product
    ? product.sellingUnits?.find((unit) => unit.id === movementUnitId)
      ?? findInventorySellingUnit(product, recordedUnit || inventoryMovementUnit(product))
    : undefined;
  const movementUnit = sellingUnit?.unitCode ?? (recordedUnit || (product ? inventoryMovementUnit(product) : undefined));
  const recordedSellingUnitQty = readFirstNonZeroNumber(movement.sellingUnitQty, movement.selling_unit_qty);
  const quantityInRateUnit = recordedSellingUnitQty !== 0
    ? Math.abs(recordedSellingUnitQty)
    : product && sellingUnit && sellingUnit.conversionToBase > 0
      ? inventoryDisplayQuantity(
        { ...product, stockBaseQty: Math.abs(change) },
        sellingUnit.unitCode,
      )
      : product
        ? fromBaseQty(Math.abs(change), product.rateUnit ?? product.displayUnit ?? productDisplayUnit(product))
        : Math.abs(change);
  const unitCost = product
    ? sellingUnit
      ? inventoryPackUnitCost(product, sellingUnit)
      : inventoryAverageUnitCost(product, movementUnit)
    : 0;
  const derivedValue = roundMoney(quantityInRateUnit * unitCost);
  const returnToSupplier = /purchase_return|return_to_supplier/.test(action);
  const explicitValue = outbound ? lossValue || (returnToSupplier ? purchaseValue : 0) : purchaseValue;
  const value = roundMoney(Math.abs(explicitValue || derivedValue));
  return {
    inbound: inbound && !outbound ? value : 0,
    outbound: outbound ? value : 0,
  };
}

function buildDailyTrend(rows: LocalFinanceRows, range: DateRange, aggregate: ReturnType<typeof createReportAggregator>): ReportDailyPoint[] {
  const productsById = new Map(rows.products.map((product) => [product.id, product]));
  const days = chartDays(range);
  const chartDates = new Set(days);
  const stockByDate = new Map<string, { inbound: number; outbound: number }>();
  for (const movement of rows.inventoryMovements) {
    if (isDeleted(movement) || isRejectedBySync(movement)) continue;
    const recordedAt = new Date(rowDate(movement));
    if (!Number.isFinite(recordedAt.getTime())) continue;
    const date = toDateInputValue(recordedAt);
    if (!chartDates.has(date)) continue;
    const value = movementValue(movement, productsById);
    const total = stockByDate.get(date) ?? { inbound: 0, outbound: 0 };
    total.inbound = roundMoney(total.inbound + value.inbound);
    total.outbound = roundMoney(total.outbound + value.outbound);
    stockByDate.set(date, total);
  }
  return days.map((date) => {
    const dayRange = { from: date, to: date };
    const snapshot = aggregate(dayRange);
    const stock = stockByDate.get(date) ?? { inbound: 0, outbound: 0 };
    const parsed = dateFromInput(date);
    return {
      date,
      label: parsed.toLocaleDateString("en-IN", { day: "numeric", month: "short" }),
      sales: snapshot.revenueToday,
      collection: roundMoney(snapshot.totalCashCollectedToday + snapshot.totalUpiCollectedToday + snapshot.totalBankCollectedToday),
      profit: snapshot.profitToday,
      cash: snapshot.totalCashCollectedToday,
      upi: snapshot.totalUpiCollectedToday,
      bank: snapshot.totalBankCollectedToday,
      udhar: snapshot.udharSalesToday,
      stockIn: stock.inbound,
      stockOut: stock.outbound,
    };
  });
}

function calculateLowStock(products: Product[]): ReportLowStockItem[] {
  return products
    .filter((product) => !isDeleted(product as unknown as RecordLike) && (product.stockTrackingEnabled ?? product.trackStock ?? true))
    .map((product) => {
      const unit = product.stockUnit ?? productDisplayUnit(product);
      // Legacy snapshots without baseUnit store g/ml; current records can use
      // kg/litre or a named pack. Honour the product's actual conversion, just
      // as the inventory screen does, for both stock and its alert threshold.
      const displayQuantity = (quantity: number) => product.baseUnit || product.sellingUnits?.length
        ? inventoryDisplayQuantity({ ...product, stockBaseQty: quantity }, unit)
        : fromBaseQty(quantity, unit);
      const stock = product.stockBaseQty != null
        ? displayQuantity(product.stockBaseQty)
        : readNumber(product.stockQuantity, 0);
      const threshold = displayQuantity(readNumber(product.lowStockThreshold ?? product.lowStockAlert, 0));
      return { product, stock, threshold, unit };
    })
    .filter(({ product, stock, threshold }) => {
      // Compare unrounded stored values: 0.014 kg must not be flagged against
      // a 0.011 kg threshold just because both display as 0.01 kg.
      const rawThreshold = readNumber(product.lowStockThreshold ?? product.lowStockAlert, 0);
      return product.stockBaseQty != null
        ? rawThreshold > 0 && product.stockBaseQty <= rawThreshold
        : threshold > 0 && stock <= threshold;
    })
    .sort((a, b) => a.stock - b.stock)
    .slice(0, 20)
    .map(({ product, stock, threshold, unit }) => ({
      productId: product.id,
      name: product.name,
      category: product.category,
      stock,
      threshold,
      unit,
    }));
}

// Which SIZE needs reordering, not just which product. A product can look
// comfortably stocked in total while one pack size has run out — 48 loose packets
// and one box left is not "Maggi is fine", and calculateLowStock above cannot say
// so because the pooled total has already added the sizes together.
//
// Counts are in each pack's own units (boxes, packets), so no base-unit conversion
// applies — converting them would be the 1000x bug all over again.
function calculateLowStockPacks(products: Product[]): ReportLowStockPack[] {
  return products
    .filter(
      (product) =>
        !isDeleted(product as unknown as RecordLike) &&
        product.packagingMode === "per_pack" &&
        Array.isArray(product.sellingUnits),
    )
    .flatMap((product) =>
      (product.sellingUnits ?? [])
        .filter((unit) => (unit.isActive ?? true) && readNumber(unit.lowStockThreshold, 0) > 0)
        .map((unit) => ({
          productId: product.id,
          productName: product.name,
          sellingUnitId: unit.id,
          packName: unit.name,
          onHandQty: readNumber(unit.onHandQty, 0),
          threshold: readNumber(unit.lowStockThreshold, 0),
          reorderLevel: unit.reorderLevel ?? null,
        })),
    )
    // A threshold of 0 means "do not track this size", not "alert at zero", so it is
    // filtered above rather than here.
    .filter((row) => row.onHandQty <= row.threshold)
    .sort((a, b) => a.onHandQty - b.onHandQty)
    .slice(0, 20);
}

function calculateStaffSales(bills: LocalBill[], range: DateRange): StaffSalesRow[] {
  const rows = new Map<string, StaffSalesRow>();
  for (const bill of bills.filter((row) => isSaleBill(row) && isWithinRange(row, range))) {
    const staffId = readString(bill, ["staffId", "staff_id", "createdBy", "created_by"], "owner");
    const staffName = readString(bill, ["staffName", "staff_name"], staffId === "owner" ? "Owner / main counter" : staffId);
    const existing = rows.get(staffId) ?? { staffId, staffName, sales: 0, bills: 0 };
    existing.sales = roundMoney(existing.sales + billTotal(bill));
    existing.bills += 1;
    rows.set(staffId, existing);
  }
  return [...rows.values()].sort((a, b) => b.sales - a.sales).slice(0, 10);
}

async function loadScopedRows<T>(tableName: string): Promise<T[]> {
  // Missing rows and an unreadable table are different. Never publish a partial
  // financial report as zero sales or "Local confirmed data".
  return offlineDB.getAll<T>(tableName).then((rows) => filterRowsForCurrentScope(rows));
}

async function loadLocalFinanceRows(): Promise<LocalFinanceRows> {
  await hardenLocalFinancialData().catch(() => undefined);
  const [
    bills,
    billItems,
    payments,
    ledger,
    products,
    customers,
    suppliers,
    inventoryMovements,
    purchaseBills,
    outbox,
    conflicts,
  ] = await Promise.all([
    loadScopedRows<LocalBill>("bills"),
    loadScopedRows<LocalBillItem>("bill_items"),
    loadScopedRows<LocalPayment>("payments"),
    loadScopedRows<RecordLike>("customer_ledger"),
    loadScopedRows<Product>("products"),
    loadScopedRows<Customer>("customers"),
    loadScopedRows<Supplier>("suppliers"),
    loadScopedRows<LocalInventoryMovement>("inventory_movements"),
    loadScopedRows<LocalPurchaseBill>("purchase_bills"),
    loadScopedRows<PendingSyncEvent>("sync_outbox"),
    loadScopedRows<RecordLike>("sync_conflicts"),
  ]);

  // Historical safety check: const payments = dedupePaymentsForDisplay(filterRowsForCurrentScope(paymentsRaw))
  return { bills, billItems, payments, ledger, products, customers, suppliers, inventoryMovements, purchaseBills, outbox, conflicts };
}

function createReportAggregator(rows: LocalFinanceRows) {
  const aggregate = createFinancialAggregator({
    bills: rows.bills,
    billItems: rows.billItems,
    payments: rows.payments,
    ledger: rows.ledger as never,
    products: rows.products,
    customers: rows.customers,
    suppliers: rows.suppliers,
    inventoryMovements: rows.inventoryMovements,
    purchaseBills: rows.purchaseBills,
  });
  return (range: DateRange, drawer?: DrawerAdjustments): FinancialAggregationSnapshot => aggregate({
    date: range.to,
    range,
    // Till adjustments only make sense for a single day's drawer, so they are passed
    // for the closing snapshot and left off the multi-day trend ranges.
    openingCash: drawer?.openingCash,
    cashIn: drawer?.cashIn,
    cashOut: drawer?.cashOut,
    cashExpenses: drawer?.cashExpenses,
  });
}

export async function buildLocalReportSnapshot(range: DateRange, drawer?: DrawerAdjustments): Promise<LocalReportSnapshot> {
  const rows = await loadLocalFinanceRows();
  const aggregate = createReportAggregator(rows);
  const today = toDateInputValue(new Date());
  const todayRange = { from: today, to: today };
  const sevenDayRange = { from: toDateInputValue(addDays(startOfLocalDay(), -6)), to: today };
  const thirtyDayRange = { from: toDateInputValue(addDays(startOfLocalDay(), -29)), to: today };
  const selectedSnapshot = aggregate(range, drawer);
  const previousSelectedSnapshot = aggregate(previousRange(range));
  const todaySnapshot = aggregate(todayRange);
  const sevenDaySnapshot = aggregate(sevenDayRange);
  const thirtyDaySnapshot = aggregate(thirtyDayRange);
  const counters = calculateSyncQueueCounts(rows.outbox, rows.conflicts);
  const lowStock = calculateLowStock(rows.products);
  const lowStockPacks = calculateLowStockPacks(rows.products);
  const dailyTrend = buildDailyTrend(rows, range, aggregate);
  const hasLocalData = Boolean(
    rows.bills.length ||
      rows.payments.length ||
      rows.ledger.length ||
      rows.products.length ||
      rows.inventoryMovements.length ||
      rows.purchaseBills.length,
  );

  return {
    generatedAt: new Date().toISOString(),
    range,
    today: toMetricWindow(todaySnapshot),
    sevenDay: toMetricWindow(sevenDaySnapshot),
    thirtyDay: toMetricWindow(thirtyDaySnapshot),
    selected: toMetricWindow(selectedSnapshot),
    previousSelected: toMetricWindow(previousSelectedSnapshot),
    paymentBreakdown: toPaymentBreakdown(selectedSnapshot),
    pendingUdhar: selectedSnapshot.totalOutstandingUdhar,
    topCustomers: topCustomersFromSnapshot(selectedSnapshot),
    topProducts: topProductsFromSnapshot(selectedSnapshot, rows.products),
    dailyTrend,
    categoryPerformance: categoryPerformanceFromSnapshot(selectedSnapshot, rows.products),
    stockMovement: {
      totalIn: roundMoney(dailyTrend.reduce((sum, point) => sum + point.stockIn, 0)),
      totalOut: roundMoney(dailyTrend.reduce((sum, point) => sum + point.stockOut, 0)),
      newProducts: rows.products.filter((product) => !isDeleted(product as unknown as RecordLike) && isWithinRange(product as unknown as RecordLike, range)).length,
      lowStockItems: lowStock.length,
    },
    lowStock,
    lowStockPacks,
    staffSales: calculateStaffSales(rows.bills, range),
    discounts: calculateDiscountSummary(rows.bills, range),
    hourlySales: calculateHourlySales(rows.bills, range),
    pendingSyncCount: counters.pending,
    failedSyncCount: counters.failed,
    conflictCount: counters.conflict,
    hasUnsyncedOperations: counters.totalBlocking > 0,
    hasLocalData,
    dataSourceLabel: counters.totalBlocking > 0 ? "Local estimate" : "Local confirmed data",
  };
}

export async function buildDailyClosingReport(date: string, drawer?: DrawerAdjustments): Promise<DailyClosingReport> {
  // Closing needs one trading day. Building the overview here also calculated
  // four unused comparison windows, trends, staff sales and discount charts.
  const rows = await loadLocalFinanceRows();
  const financials = createReportAggregator(rows)({ from: date, to: date }, drawer);
  const counters = calculateSyncQueueCounts(rows.outbox, rows.conflicts);
  const snapshot = {
    selected: toMetricWindow(financials),
    paymentBreakdown: toPaymentBreakdown(financials),
    topProducts: topProductsFromSnapshot(financials, rows.products),
    lowStock: calculateLowStock(rows.products),
    pendingSyncCount: counters.pending,
    failedSyncCount: counters.failed,
    conflictCount: counters.conflict,
    hasUnsyncedOperations: counters.totalBlocking > 0,
    generatedAt: financials.generatedAt,
  };
  return {
    date,
    rentalTenders: drawer?.rentalTenders,
    furnitureTenders: drawer?.furnitureTenders,
    totalSales: snapshot.selected.sales,
    profitEstimate: snapshot.selected.profitEstimate,
    uncostedRevenue: snapshot.selected.uncostedRevenue,
    uncostedProducts: snapshot.selected.uncostedProducts,
    billCount: snapshot.selected.bills,
    cashSales: snapshot.paymentBreakdown.cash,
    upiSales: snapshot.paymentBreakdown.upi,
    bankSales: snapshot.paymentBreakdown.bank,
    cashReceived: roundMoney(snapshot.paymentBreakdown.cashIn + (drawer?.rentalTenders?.cash ?? 0) + (drawer?.furnitureTenders?.cash ?? 0)),
    upiReceived: roundMoney(snapshot.paymentBreakdown.upiIn + (drawer?.rentalTenders?.upi ?? 0) + (drawer?.furnitureTenders?.upi ?? 0)),
    bankReceived: roundMoney(snapshot.paymentBreakdown.bankIn + (drawer?.rentalTenders?.bank ?? 0) + (drawer?.furnitureTenders?.bank ?? 0)),
    udharGiven: snapshot.paymentBreakdown.udhar,
    oldUdharPaymentReceived: snapshot.paymentBreakdown.oldUdharReceived,
    oldUdharCashReceived: snapshot.paymentBreakdown.oldUdharCashReceived,
    oldUdharUpiReceived: snapshot.paymentBreakdown.oldUdharUpiReceived,
    oldUdharBankReceived: snapshot.paymentBreakdown.oldUdharBankReceived,
    purchaseCashPaid: snapshot.paymentBreakdown.purchaseCashPaid,
    purchaseUpiPaid: snapshot.paymentBreakdown.purchaseUpiPaid,
    purchaseBankPaid: snapshot.paymentBreakdown.purchaseBankPaid,
    purchasePaid: snapshot.paymentBreakdown.purchasePaid,
    purchaseDue: snapshot.paymentBreakdown.purchaseDue,
    expectedCashInDrawer: roundMoney(snapshot.paymentBreakdown.netCashInHand + (drawer?.rentalTenders?.cash ?? 0) + (drawer?.furnitureTenders?.cash ?? 0)),
    expectedUpiInBank: roundMoney(snapshot.paymentBreakdown.netUpiInBank + (drawer?.rentalTenders?.upi ?? 0) + (drawer?.furnitureTenders?.upi ?? 0)),
    expectedBankInBank: roundMoney(snapshot.paymentBreakdown.netBankInBank + (drawer?.rentalTenders?.bank ?? 0) + (drawer?.furnitureTenders?.bank ?? 0)),
    topSoldProducts: snapshot.topProducts.slice(0, 8),
    lowStockItems: snapshot.lowStock.slice(0, 8),
    pendingSyncCount: snapshot.pendingSyncCount,
    failedSyncCount: snapshot.failedSyncCount,
    conflictCount: snapshot.conflictCount,
    isLocalEstimate: snapshot.hasUnsyncedOperations,
    generatedAt: snapshot.generatedAt,
  };
}
