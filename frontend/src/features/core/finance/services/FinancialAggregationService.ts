import { knownMarginPct } from "@/features/core/finance/profit-confidence";
import { allocateAmountByWeights } from "@/lib/gst";
import { roundMoney } from "@/lib/money";
import { purchaseRowSize, purchaseSizesDiffer, type PurchaseRowSize } from "@/features/core/purchases/purchase-size";
import { mergeSupplierPaymentHistory, supplierPurchaseKeys } from "./supplier-payment-history";
import { filterRowsForCurrentScope, offlineDB } from "@/lib/offline/db";
import type { Bill, Customer, Expense, Product, Supplier } from "@/types/api";
import { reportCalendarDay } from "@/features/core/reports/report-calendar";
import { loadDrawerAdjustments } from "@/features/core/reports/cash-drawer";
import {
  calculateLedgerBalance,
  dedupeLedgerEntries,
  ledgerSignedAmount,
  normaliseLedgerType,
  type CustomerLedgerEntry,
} from "@/features/core/ledger/accounting";
import {
  dedupeBillsForDisplay,
  dedupeBillItemsForDisplay,
  dedupePaymentsForDisplay,
  isMergedBillTwin,
} from "@/features/core/sync/bill-reconciliation";
import { hardenLocalFinancialData } from "@/features/core/sync/local-data-hardening";
import { isSalesReturnBill } from "@/features/core/bills/payment-mode";

type RecordLike = Record<string, unknown>;

type LocalBill = Bill & RecordLike;
type LocalPayment = RecordLike;
type LocalBillItem = RecordLike;
type LocalInventoryMovement = RecordLike;
type LocalPurchaseBill = RecordLike;

export interface FinancialAggregationInput {
  bills?: LocalBill[];
  billItems?: LocalBillItem[];
  payments?: LocalPayment[];
  ledger?: CustomerLedgerEntry[];
  products?: Product[];
  customers?: Customer[];
  suppliers?: Supplier[];
  inventoryMovements?: LocalInventoryMovement[];
  purchaseBills?: LocalPurchaseBill[];
  expenses?: (Expense & RecordLike)[];
  date?: string;
  range?: { from: string; to: string };
  generatedAt?: string;
  /**
   * Till adjustments that do not flow through sales. Without these the expected drawer
   * only reflects money that moved through bills, so the over/short at closing is wrong
   * for any shop that keeps a float or pays anything out of the till.
   * A caller with an authoritative cash-expense total may override the cached rows.
   */
  openingCash?: number;
  cashIn?: number;
  cashOut?: number;
  cashExpenses?: number;
}

export interface RevenueBreakdownRow {
  billId: string;
  billNo: string;
  customerId: string | null;
  customerName: string;
  amount: number;
  cash: number;
  upi: number;
  bank: number;
  udhar: number;
  date: string;
  status: string;
}

export interface ProfitByProductRow {
  productId: string;
  productName: string;
  quantity: number;
  revenue: number;
  cost: number;
  profit: number;
  /** Margin on the sales whose cost is known; 0 when none of them is. */
  marginPct: number;
  /** Sales with no cost price behind them, booked wholly as profit. */
  uncostedRevenue: number;
}

export interface CollectionBreakdown {
  cashSalesToday: number;
  upiSalesToday: number;
  bankSalesToday: number;
  cashUdharRecoveryToday: number;
  upiUdharRecoveryToday: number;
  bankUdharRecoveryToday: number;
  totalCashCollectedToday: number;
  totalUpiCollectedToday: number;
  totalBankCollectedToday: number;
}

export interface SupplierDueRow {
  id: string;
  purchaseKeys?: string[];
  supplierId: string | null;
  supplierName: string;
  invoiceNumber: string;
  date: string;
  amount: number;
  paid: number;
  due: number;
  paymentMode: string;
  /** Net settlement methods for display; paymentMode retains the original tender. */
  settledPaymentMode?: string;
  status: string;
  source: "purchase_bill" | "inventory_movement";
}

interface SupplierDueCandidate extends SupplierDueRow {
  dedupeKeys: string[];
  priority: number;
  size: PurchaseRowSize;
  /** The server's id for the bill, when this row is that bill or was received against it. */
  serverBillId: string;
}

export interface CashDrawerSummary {
  openingCash: number;
  cashSales: number;
  cashUdharRecovery: number;
  supplierCashPaid: number;
  expenses: number;
  ownerWithdrawals: number;
  /** Cash put into or taken out of the till outside sales (pay-in / paid-out). */
  cashIn: number;
  cashOut: number;
  expectedClosingCash: number;
}

export interface FinancialAggregationSnapshot {
  generatedAt: string;
  date: string;
  revenueToday: number;
  profitToday: number;
  /** Margin on the sales whose cost is known; 0 when none of them is. */
  grossMarginPct: number;
  /** Sales of items with no cost price, and how many different items they were. */
  uncostedRevenueToday: number;
  uncostedProductsToday: number;
  discountToday: number;
  cashSalesToday: number;
  upiSalesToday: number;
  bankSalesToday: number;
  udharSalesToday: number;
  cashUdharRecoveryToday: number;
  upiUdharRecoveryToday: number;
  bankUdharRecoveryToday: number;
  totalCashCollectedToday: number;
  totalUpiCollectedToday: number;
  totalBankCollectedToday: number;
  totalOutstandingUdhar: number;
  totalBillsToday: number;
  totalCustomersWithUdhar: number;
  revenueBreakdown: RevenueBreakdownRow[];
  profitByProduct: ProfitByProductRow[];
  collectionBreakdown: CollectionBreakdown;
  supplierDue: number;
  supplierDueRows: SupplierDueRow[];
  supplierCashPaidToday: number;
  supplierUpiPaidToday: number;
  supplierBankPaidToday: number;
  purchaseDueToday: number;
  expensesToday: number;
  ownerWithdrawalToday: number;
  cashDrawer: CashDrawerSummary;
  outstandingCustomers: Array<{
    customerId: string;
    customerName: string;
    mobile?: string | null;
    outstanding: number;
  }>;
  hasLocalData: boolean;
  dataSourceLabel: string;
}

function todayInputValue(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function readNumber(value: unknown, fallback = 0): number {
  const num = Number(value ?? fallback);
  return Number.isFinite(num) ? num : fallback;
}



function readString(row: unknown, keys: string[], fallback = ""): string {
  if (!isRecord(row)) return fallback;
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return fallback;
}

function isRecord(value: unknown): value is RecordLike {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type TenderTotals = { cash: number; upi: number; bank: number };

function emptyTenderTotals(): TenderTotals {
  return { cash: 0, upi: 0, bank: 0 };
}

function isDeleted(row: RecordLike): boolean {
  const status = String(row.status ?? row.purchasePaymentStatus ?? row.purchase_payment_status ?? "").toLowerCase();
  return Boolean(row.deleted_at ?? row.deletedAt ?? row.merged_into_id ?? row.mergedIntoId) || status === "deleted";
}

function getDateValue(row: RecordLike): string {
  return readString(row, [
    "createdAt",
    "created_at",
    "billDate",
    "bill_date",
    "paidAt",
    "paid_at",
    "entry_at",
    "updatedAt",
    "updated_at",
  ]);
}

function dateFromInput(value: string, endOfDay = false): Date {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, (month || 1) - 1, day || 1);
  if (endOfDay) date.setHours(23, 59, 59, 999);
  return date;
}

function transactionDate(row: RecordLike): string {
  return readString(row, ["businessDate", "business_date"]) || getDateValue(row);
}

function dateRangeFilter(
  range: { from: string; to: string },
  timestamps: WeakMap<RecordLike, number>,
): (row: RecordLike) => boolean {
  const start = dateFromInput(range.from).getTime();
  const end = dateFromInput(range.to, true).getTime();
  return (row) => {
    let time = timestamps.get(row);
    if (time === undefined) {
      const raw = transactionDate(row);
      time = raw ? new Date(raw).getTime() : NaN;
      timestamps.set(row, time);
    }
    return Number.isFinite(time) && time >= start && time <= end;
  };
}

function billIdentityKeys(bill: RecordLike): string[] {
  return [
    readString(bill, ["id"]),
    readString(bill, ["local_id", "localId"]),
    readString(bill, ["server_id", "serverId"]),
    readString(bill, ["billId", "bill_id"]),
    readString(bill, ["serverBillId", "server_bill_id"]),
    readString(bill, ["localBillId", "local_bill_id"]),
    readString(bill, ["clientBillId", "client_bill_id"]),
  ].filter(Boolean);
}

function getBillId(row: RecordLike, includeOwnId = false): string | null {
  const keys = includeOwnId
    ? [
        "billId",
        "bill_id",
        "serverBillId",
        "server_bill_id",
        "localBillId",
        "local_bill_id",
        "clientBillId",
        "client_bill_id",
        "reference_id",
        "source_id",
        "id",
      ]
    : [
        "billId",
        "bill_id",
        "serverBillId",
        "server_bill_id",
        "localBillId",
        "local_bill_id",
        "clientBillId",
        "client_bill_id",
        "reference_id",
        "source_id",
      ];
  const id = readString(row, keys);
  return id || null;
}

function getCustomerId(row: RecordLike): string | null {
  const id = readString(row, ["customerId", "customer_id"]);
  return id || null;
}

/**
 * Every id by which a payment row can be recognised — including the LEDGER entry
 * it belongs to.
 *
 * A udhar collection exists server-side as an UdharLedger row only; there is no
 * Payment row for it. That row's `sourceId` is the ledger entry's own client id
 * (`sourceType: "udhar_payment"`), not the payment's. So once the server echo
 * replaced the device's local ledger row, the paymentId link the local row had
 * was gone, the collecting device's still-present payment row no longer matched
 * anything, and the loose-payment fallback counted the same rupee a second time —
 * a ₹455 ledger was reported as ₹510 of cash recovered.
 *
 * recordPaymentLocalFirst writes the ledger id onto the payment precisely so the
 * two can still be tied together, whichever way round the reference points.
 */
function paymentIdentityKeys(payment: RecordLike): string[] {
  return [
    readString(payment, ["id"]),
    readString(payment, ["server_id", "serverId"]),
    readString(payment, ["local_id", "localId"]),
    readString(payment, ["paymentId", "payment_id"]),
    readString(payment, ["clientPaymentId", "client_payment_id", "localPaymentId", "local_payment_id"]),
    readString(payment, ["idempotencyKey", "idempotency_key"]),
    readString(payment, ["ledgerEntryId", "ledger_entry_id"]),
    readString(payment, ["localLedgerEntryId", "local_ledger_entry_id"]),
    readString(payment, ["clientLedgerId", "client_ledger_id"]),
  ].filter(Boolean);
}

function ledgerPaymentReferenceKeys(entry: RecordLike): string[] {
  return [
    readString(entry, ["id"]),
    readString(entry, ["server_id", "serverId"]),
    readString(entry, ["idempotencyKey", "idempotency_key"]),
    readString(entry, ["paymentId", "payment_id"]),
    readString(entry, ["source_id", "sourceId"]),
    readString(entry, ["localPaymentId", "local_payment_id"]),
    readString(entry, ["clientPaymentId", "client_payment_id"]),
    // The entry's own client id: what the server puts in `sourceId`, and what the
    // payment row carries as `clientLedgerId`.
    readString(entry, ["clientLedgerId", "client_ledger_id"]),
    readString(entry, ["local_id", "localId"]),
  ].filter(Boolean);
}

function buildPaymentByIdentity(payments: LocalPayment[]): Map<string, LocalPayment> {
  const lookup = new Map<string, LocalPayment>();
  for (const payment of payments) {
    for (const key of paymentIdentityKeys(payment)) {
      if (!lookup.has(key)) lookup.set(key, payment);
    }
  }
  return lookup;
}

function getProductId(row: RecordLike): string | null {
  const id = readString(row, ["productId", "product_id"]);
  return id || null;
}

function isCancelledBill(bill: RecordLike): boolean {
  return String(bill.status ?? "").toLowerCase().includes("cancel");
}

// A bill the SERVER permanently rejected must stop earning revenue locally. Only "conflict"
// is excluded: pending/failed rows are still in flight and must keep counting, or offline-first
// billing would under-report every sale until the network returns.
function isRejectedBySync(bill: RecordLike): boolean {
  return String(bill.sync_status ?? bill.syncStatus ?? "").toLowerCase() === "conflict";
}

function isSaleBill(bill: RecordLike): boolean {
  // Estimates (kacha bills) count as sales — they move stock, tender, and udhar just like a
  // pakka bill and only differ by their EST- number series.
  return !isMergedBillTwin(bill) && !isCancelledBill(bill) && !isRejectedBySync(bill);
}

function billTotal(bill: RecordLike): number {
  return roundMoney(
    readNumber(
      bill.grandTotal ??
        bill.grand_total ??
        bill.totalAmount ??
        bill.total_amount ??
        bill.netAmount ??
        bill.net_amount ??
        bill.actualAmount ??
        bill.actual_amount,
      0,
    ),
  );
}

function billPaid(bill: RecordLike): number {
  return roundMoney(readNumber(bill.paidAmount ?? bill.paid_amount ?? bill.buyerPaidAmount ?? bill.buyer_paid_amount, 0));
}

/**
 * What this bill added to — or took off — what the customer owes.
 *
 * The clamp is right for a sale: a sale whose credit column has gone negative is
 * corrupt, and letting it reduce the day's udhar would hide the corruption
 * inside a smaller number. It is wrong for a refund, where the negative IS the
 * fact. A return that reduced a customer's debt carries `creditAmount: -20` and
 * no payment rows at all, so clamping it left the udhar slice showing the sale
 * in full while TOTAL SALES beside it had already dropped by the refund.
 */
function billCredit(bill: RecordLike): number {
  const signed = isSalesReturnBill(bill);
  const clamp = (value: number) => (signed ? value : Math.max(0, value));
  const explicit = readNumber(bill.creditAmount ?? bill.credit_amount ?? bill.dueAmount ?? bill.due_amount, NaN);
  if (Number.isFinite(explicit)) return roundMoney(clamp(explicit));
  return roundMoney(clamp(billTotal(bill) - billPaid(bill)));
}

function billDiscount(bill: RecordLike): number {
  return roundMoney(readNumber(bill.discount ?? bill.discountAmount ?? bill.discount_amount, 0));
}

function productPrice(product?: Product): number {
  return readNumber(
    product?.sellingPrice ??
      product?.defaultPricePerRateUnit ??
      product?.retailPrice ??
      product?.retailPricePerRateUnit,
    0,
  );
}

function productCost(product?: Product): number {
  return readNumber(product?.costPrice ?? product?.costPerRateUnit ?? product?.averageCostPrice, 0);
}

function itemUnitCost(item: RecordLike, product?: Product): number {
  return readNumber(
    item.costPerRateUnit ??
      item.cost_per_rate_unit ??
      item.costPrice ??
      item.cost_price,
    productCost(product),
  );
}

function paymentAmount(payment: RecordLike): number {
  return roundMoney(readNumber(payment.amount ?? payment.paidAmount ?? payment.paid_amount, 0));
}

function paymentMode(payment: RecordLike): string {
  const mode = String(payment.mode ?? payment.paymentMode ?? payment.payment_mode ?? "cash").toLowerCase();
  if (mode === "card" || mode === "bank_transfer") return "bank";
  return mode;
}

function isActivePayment(payment: RecordLike): boolean {
  const status = String(payment.status ?? payment.sync_status ?? "").toLowerCase();
  return !isDeleted(payment) && !payment.reversed_at && !payment.reversedAt && status !== "reversed" && status !== "cancelled";
}

function isActiveLedgerEntry(entry: CustomerLedgerEntry): boolean {
  return !isDeleted(entry) && !entry.reversed_at && !entry.reversedAt;
}

function normalizeEmbeddedPayments(bill: RecordLike): LocalPayment[] {
  const raw = Array.isArray(bill.payments) ? bill.payments : [];
  const billId = getBillId(bill, true) ?? undefined;
  const customerId = getCustomerId(bill) ?? undefined;
  return raw.filter(isRecord).map((payment) => ({
    ...payment,
    billId: payment.billId ?? payment.bill_id ?? billId,
    bill_id: payment.bill_id ?? payment.billId ?? billId,
    customerId: payment.customerId ?? payment.customer_id ?? customerId,
    customer_id: payment.customer_id ?? payment.customerId ?? customerId,
    paidAt: payment.paidAt ?? payment.paid_at ?? payment.createdAt ?? payment.created_at ?? bill.businessDate ?? bill.business_date ?? bill.createdAt ?? bill.created_at,
    paid_at: payment.paid_at ?? payment.paidAt ?? payment.created_at ?? payment.createdAt ?? bill.business_date ?? bill.businessDate ?? bill.created_at ?? bill.createdAt,
  }));
}

function sumPaymentTender(payments: LocalPayment[]): TenderTotals {
  return dedupePaymentsForDisplay(payments)
    .filter((payment) => isActivePayment(payment))
    .reduce<TenderTotals>(
      (sum, payment) => {
        const mode = paymentMode(payment);
        if (mode === "cash") sum.cash = roundMoney(sum.cash + paymentAmount(payment));
        if (mode === "upi") sum.upi = roundMoney(sum.upi + paymentAmount(payment));
        if (mode === "bank") sum.bank = roundMoney(sum.bank + paymentAmount(payment));
        return sum;
      },
      emptyTenderTotals(),
    );
}

function billEmbeddedTender(bill: RecordLike): TenderTotals {
  const embeddedPayments = normalizeEmbeddedPayments(bill);
  if (embeddedPayments.length > 0) return sumPaymentTender(embeddedPayments);
  return {
    cash: roundMoney(readNumber(bill.cashAmount ?? bill.cash_amount, 0)),
    upi: roundMoney(readNumber(bill.upiAmount ?? bill.upi_amount, 0)),
    bank: roundMoney(readNumber(bill.bankAmount ?? bill.bank_amount, 0)),
  };
}

interface BillPaymentLookup {
  byBillId: Map<string, LocalPayment[]>;
  positions: Map<LocalPayment, number>;
  tenders: WeakMap<RecordLike, TenderTotals>;
}

function buildBillPaymentLookup(payments: LocalPayment[]): BillPaymentLookup {
  const byBillId = new Map<string, LocalPayment[]>();
  const positions = new Map<LocalPayment, number>();
  payments.forEach((payment, position) => {
    positions.set(payment, position);
    const billId = getBillId(payment);
    if (!billId) return;
    const rows = byBillId.get(billId) ?? [];
    rows.push(payment);
    byBillId.set(billId, rows);
  });
  return { byBillId, positions, tenders: new WeakMap() };
}

function billLinkedTender(bill: RecordLike, lookup: BillPaymentLookup): TenderTotals {
  const ids = new Set(billIdentityKeys(bill));
  if (ids.size === 0) return emptyTenderTotals();
  // Keep the original payment order across local/server bill aliases so duplicate
  // selection and paise rounding use the same input as the former full scan.
  const payments = [...ids].flatMap((id) => lookup.byBillId.get(id) ?? []);
  payments.sort((a, b) => lookup.positions.get(a)! - lookup.positions.get(b)!);
  return sumPaymentTender(payments);
}

function tenderForBill(bill: RecordLike, payments: BillPaymentLookup): TenderTotals {
  const cached = payments.tenders.get(bill);
  if (cached) return cached;
  const embedded = billEmbeddedTender(bill);
  // Non-zero, not positive. A refund's tender is negative, so a `> 0` test read
  // "this bill states no tender" and fell through to the linked payment rows —
  // which a return written offline, or by an older client, does not have. The
  // refund then vanished from the tender split while still reducing the day's
  // sales.
  const tender = embedded.cash !== 0 || embedded.upi !== 0 || embedded.bank !== 0
    ? embedded
    : billLinkedTender(bill, payments);
  payments.tenders.set(bill, tender);
  return tender;
}

function saleBillIdsFor(bills: LocalBill[]) {
  const saleBillIds = new Set<string>();
  for (const bill of bills) {
    for (const id of billIdentityKeys(bill)) saleBillIds.add(id);
  }
  return saleBillIds;
}

function addRecoveryTender(total: TenderTotals, mode: string, amount: number) {
  if (mode === "cash") total.cash = roundMoney(total.cash + amount);
  if (mode === "upi") total.upi = roundMoney(total.upi + amount);
  if (mode === "bank") total.bank = roundMoney(total.bank + amount);
}

function subtractTenderAllowance(
  candidate: TenderTotals,
  allowance: TenderTotals,
): TenderTotals {
  const subtractLikelySaleEcho = (total: number, saleAllowance: number) => {
    if (saleAllowance > 0 && total + 0.004 >= saleAllowance) return roundMoney(Math.max(0, total - saleAllowance));
    return roundMoney(total);
  };

  return {
    cash: subtractLikelySaleEcho(candidate.cash, allowance.cash),
    upi: subtractLikelySaleEcho(candidate.upi, allowance.upi),
    bank: subtractLikelySaleEcho(candidate.bank, allowance.bank),
  };
}

function buildTodayTenderAllowance(todayBills: LocalBill[], payments: BillPaymentLookup): TenderTotals {
  return todayBills.reduce<TenderTotals>(
    (sum, bill) => {
      const tender = tenderForBill(bill, payments);
      sum.cash = roundMoney(sum.cash + tender.cash);
      sum.upi = roundMoney(sum.upi + tender.upi);
      sum.bank = roundMoney(sum.bank + tender.bank);
      return sum;
    },
    emptyTenderTotals(),
  );
}

function ledgerPaymentMode(entry: CustomerLedgerEntry, paymentsByIdentity: Map<string, LocalPayment>): string {
  const direct = readString(entry, ["mode", "paymentMode", "payment_mode"]);
  if (direct) return paymentMode({ mode: direct });
  for (const key of ledgerPaymentReferenceKeys(entry)) {
    const payment = paymentsByIdentity.get(key);
    if (payment) return paymentMode(payment);
  }
  return "cash";
}

function calculateOldUdharRecovery(
  payments: LocalPayment[],
  ledger: CustomerLedgerEntry[],
  rangeBills: LocalBill[],
  inRange: (row: RecordLike) => boolean,
  billPayments: BillPaymentLookup,
  saleBillIds: Set<string>,
  paymentsByIdentity: Map<string, LocalPayment>,
): TenderTotals {
  const rangeSaleBillIds = saleBillIdsFor(rangeBills);
  const rangeTenderAllowance = buildTodayTenderAllowance(rangeBills, billPayments);
  const total = ledger
    .filter(
      (entry) =>
        isActiveLedgerEntry(entry) &&
        inRange(entry) &&
        normaliseLedgerType(entry.type, entry.source_type) === "PAYMENT",
    )
    .filter((entry) => {
      const billId = getBillId(entry);
      return !billId || !saleBillIds.has(billId) || !rangeSaleBillIds.has(billId);
    })
    .reduce<TenderTotals>(
      (sum, entry) => {
        addRecoveryTender(sum, ledgerPaymentMode(entry, paymentsByIdentity), Math.abs(ledgerSignedAmount(entry)));
        return sum;
      },
      emptyTenderTotals(),
    );

  const oldBillPaymentFallback = emptyTenderTotals();
  const unlinkedPaymentFallback = emptyTenderTotals();
  for (const payment of dedupePaymentsForDisplay(
    payments.filter((row) => isActivePayment(row) && inRange(row)),
  )) {
    const billId = getBillId(payment);
    const isKnownOldSaleBillPayment = Boolean(billId && saleBillIds.has(billId) && !rangeSaleBillIds.has(billId));
    if (billId && rangeSaleBillIds.has(billId)) continue;
    if (isKnownOldSaleBillPayment) {
      addRecoveryTender(oldBillPaymentFallback, paymentMode(payment), paymentAmount(payment));
      continue;
    }
    if (billId || !getCustomerId(payment)) continue;
    addRecoveryTender(unlinkedPaymentFallback, paymentMode(payment), paymentAmount(payment));
  }

  const unlinkedOldUdharFallback = subtractTenderAllowance(unlinkedPaymentFallback, rangeTenderAllowance);
  return {
    cash: roundMoney(total.cash + oldBillPaymentFallback.cash + unlinkedOldUdharFallback.cash),
    upi: roundMoney(total.upi + oldBillPaymentFallback.upi + unlinkedOldUdharFallback.upi),
    bank: roundMoney(total.bank + oldBillPaymentFallback.bank + unlinkedOldUdharFallback.bank),
  };
}

function calculateOutstandingCustomers(ledger: CustomerLedgerEntry[], customers: Customer[]) {
  const customerById = new Map(customers.map((customer) => [customer.id, customer]));
  const grouped = new Map<string, CustomerLedgerEntry[]>();
  for (const entry of ledger.filter((row) => !isDeleted(row))) {
    const customerId = getCustomerId(entry);
    if (!customerId) continue;
    const list = grouped.get(customerId) ?? [];
    list.push(entry);
    grouped.set(customerId, list);
  }

  const rows: FinancialAggregationSnapshot["outstandingCustomers"] = [];
  if (grouped.size > 0) {
    for (const [customerId, entries] of grouped.entries()) {
      const outstanding = roundMoney(Math.max(0, calculateLedgerBalance(entries)));
      if (outstanding <= 0) continue;
      const customer = customerById.get(customerId);
      rows.push({
        customerId,
        customerName: customer?.name ?? "Customer",
        mobile: customer?.mobile ?? null,
        outstanding,
      });
    }
  } else {
    for (const customer of customers.filter((row) => !isDeleted(row as unknown as RecordLike))) {
      const outstanding = roundMoney(Math.max(0, readNumber(customer.udharAmount ?? customer.totalUdhar, 0)));
      if (outstanding <= 0) continue;
      rows.push({
        customerId: customer.id,
        customerName: customer.name,
        mobile: customer.mobile ?? null,
        outstanding,
      });
    }
  }

  return rows.sort((a, b) => b.outstanding - a.outstanding);
}

function buildRevenueBreakdown(
  bills: LocalBill[],
  payments: BillPaymentLookup,
  customers: Customer[],
): RevenueBreakdownRow[] {
  const customerById = new Map(customers.map((customer) => [customer.id, customer]));
  return bills.map((bill) => {
    const tender = tenderForBill(bill, payments);
    const customerId = getCustomerId(bill);
    const customer = customerId ? customerById.get(customerId) : undefined;
    const amount = billTotal(bill);
    return {
      billId: getBillId(bill, true) ?? readString(bill, ["id"], "unknown"),
      billNo: readString(bill, ["billNo", "billNumber", "bill_no", "number"], "Bill"),
      customerId,
      customerName:
        customer?.name ??
        readString(bill, ["customerName", "customer_name"], customerId ? "Customer" : "Walk-in customer"),
      amount,
      cash: tender.cash,
      upi: tender.upi,
      bank: tender.bank,
      udhar: billCredit(bill),
      date: transactionDate(bill),
      status: readString(bill, ["status"], "saved"),
    };
  });
}

interface ProfitLookup {
  productById: Map<string, Product>;
  itemsByBillId: Map<string, LocalBillItem[]>;
}

function buildProfitLookup(
  billItems: LocalBillItem[],
  products: Product[],
): ProfitLookup {
  const productById = new Map(products.map((product) => [product.id, product]));
  const itemsByBillId = new Map<string, LocalBillItem[]>();
  for (const item of billItems.filter((row) => !isDeleted(row))) {
    const billId = getBillId(item);
    if (!billId) continue;
    const list = itemsByBillId.get(billId) ?? [];
    list.push(item);
    itemsByBillId.set(billId, list);
  }
  return { productById, itemsByBillId };
}

function calculateProfitByProduct(
  todayBills: LocalBill[],
  { productById, itemsByBillId }: ProfitLookup,
): ProfitByProductRow[] {
  const rows = new Map<string, ProfitByProductRow>();

  for (const bill of todayBills) {
    const rawItems: LocalBillItem[] = [];
    const seenRows = new Set<LocalBillItem>();
    for (const billId of billIdentityKeys(bill)) {
      for (const item of itemsByBillId.get(billId) ?? []) {
        if (seenRows.has(item)) continue;
        seenRows.add(item);
        rawItems.push(item);
      }
    }
    const expectedItemTotal = readNumber(bill.subtotal ?? bill.subtotalAmount ?? bill.subtotal_amount, billTotal(bill) + billDiscount(bill));
    // A synced bill includes a complete item snapshot. Mixing its server children
    // with optimistic child rows can count the same sale or return twice.
    const embeddedItems = Array.isArray(bill.items) ? bill.items.filter(isRecord).filter((item) => !isDeleted(item)) : [];
    const uniqueItems = embeddedItems.length > 0
      ? embeddedItems
      : dedupeBillItemsForDisplay(rawItems, expectedItemTotal) as LocalBillItem[];

    // Item totals precede invoice discounts. Allocate concessions in paise so
    // the product drilldown reconciles with the bill's profit, including write-offs.
    const weights = uniqueItems.map((item) => Math.abs(readNumber(
      item.line_total ?? item.lineTotal ?? item.total,
      readNumber(item.quantity ?? item.qty, 0) * readNumber(item.ratePerRateUnit ?? item.rate_per_rate_unit ?? item.rate ?? item.price, productPrice(productById.get(getProductId(item) ?? ""))),
    )));
    const discount = billDiscount(bill);
    const waived = readNumber(bill.waivedAmount ?? bill.waived_amount, 0);
    const discounts = allocateAmountByWeights(weights, Math.abs(discount));
    const writeOffs = allocateAmountByWeights(weights, Math.abs(waived));
    for (const [index, item] of uniqueItems.entries()) {
      const productId = getProductId(item) ?? `custom:${readString(item, ["name", "productName", "product_name"], "item")}`;
      const product = productById.get(productId);
      const rawQuantity = readNumber(item.quantity ?? item.qty, 0);
      const isReturn = billTotal(bill) < 0;
      const quantity = isReturn ? -Math.abs(rawQuantity) : rawQuantity;
      const rate = readNumber(
        item.ratePerRateUnit ?? item.rate_per_rate_unit ?? item.rate ?? item.price,
        productPrice(product),
      );
      const rawRevenue = readNumber(item.line_total ?? item.lineTotal ?? item.total, quantity * rate);
      const revenue = roundMoney((isReturn ? -Math.abs(rawRevenue) : rawRevenue) - Math.sign(discount) * discounts[index]);
      // Synced lines retain the original converted unit cost; using today's
      // product price or multiplying grams by a per-kg cost changes old profits.
      const rawCost = readNumber(item.lineCost ?? item.line_cost, quantity * itemUnitCost(item, product));
      const cost = roundMoney(isReturn ? -Math.abs(rawCost) : rawCost);
      const profit = roundMoney(revenue - cost - Math.sign(waived) * writeOffs[index]);
      const existing = rows.get(productId) ?? {
        productId,
        productName: product?.name ?? readString(item, ["name", "productName", "product_name"], "Custom item"),
        quantity: 0,
        revenue: 0,
        cost: 0,
        profit: 0,
        marginPct: 0,
        uncostedRevenue: 0,
      };
      existing.quantity = Math.round((existing.quantity + quantity) * 1000) / 1000;
      existing.revenue = roundMoney(existing.revenue + revenue);
      existing.cost = roundMoney(existing.cost + cost);
      existing.profit = roundMoney(existing.profit + profit);
      // Only a sale can be missing its cost. A return is stored with the cost of
      // the sale it reverses, and a free item earned nothing to misreport.
      if (rawCost === 0 && revenue > 0) existing.uncostedRevenue = roundMoney(existing.uncostedRevenue + revenue);
      existing.marginPct = Math.round(knownMarginPct({ sales: existing.revenue, profit: existing.profit, uncostedRevenue: existing.uncostedRevenue }) ?? 0);
      rows.set(productId, existing);
    }
  }

  return [...rows.values()].sort((a, b) => b.revenue - a.revenue || b.profit - a.profit);
}

function billStoredProfit(bill: RecordLike): number | null {
  const raw = bill.grossProfit ?? bill.gross_profit;
  if (raw === undefined || raw === null || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? roundMoney(value) : null;
}

function calculateTotalBillProfit(
  todayBills: LocalBill[],
  lookup: ProfitLookup,
): number {
  return roundMoney(
    todayBills.reduce((sum, bill) => {
      const stored = billStoredProfit(bill);
      if (stored !== null) return sum + stored;
      const items = calculateProfitByProduct([bill], lookup);
      const itemProfit = items.reduce((itemSum, row) => itemSum + row.profit, 0);
      return sum + (items.length ? itemProfit : -billDiscount(bill) - readNumber(bill.waivedAmount ?? bill.waived_amount, 0));
    }, 0),
  );
}

function isPurchaseMovement(row: LocalInventoryMovement): boolean {
  return !isDeleted(row) && String(row.action ?? row.type ?? "").toLowerCase() === "purchase";
}

function purchaseAmount(row: RecordLike): number {
  return roundMoney(
    readNumber(
      row.billAmount ??
        row.bill_amount ??
        row.purchaseBillAmount ??
        row.purchase_bill_amount ??
        row.grandTotal ??
        row.grand_total ??
        row.totalAmount ??
        row.total_amount ??
        row.amount,
      0,
    ),
  );
}

function purchasePaid(row: RecordLike): number {
  const explicit = readNumber(row.purchasePaidAmount ?? row.purchase_paid_amount ?? row.paidAmount ?? row.paid_amount, NaN);
  if (Number.isFinite(explicit)) return roundMoney(Math.max(0, explicit));
  const status = String(row.purchasePaymentStatus ?? row.purchase_payment_status ?? row.paymentStatus ?? row.payment_status ?? "paid").toLowerCase();
  if (status === "due" || status === "unpaid" || status === "pending") return 0;
  return purchaseAmount(row);
}

function purchaseDue(row: RecordLike): number {
  const explicit = readNumber(row.purchaseDueAmount ?? row.purchase_due_amount ?? row.dueAmount ?? row.due_amount, NaN);
  if (Number.isFinite(explicit)) return roundMoney(Math.max(0, explicit));
  return roundMoney(Math.max(0, purchaseAmount(row) - purchasePaid(row)));
}

function purchasePaymentMode(row: RecordLike): string {
  const mode = String(row.purchasePaymentMode ?? row.purchase_payment_mode ?? row.paymentMode ?? row.payment_mode ?? "cash").toLowerCase();
  if (mode === "card" || mode === "bank_transfer") return "bank";
  return mode;
}

function normalizePurchaseKey(value: string | null | undefined): string {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function purchaseInvoiceNumber(row: RecordLike): string {
  return readString(
    row,
    [
      "invoiceNumber",
      "invoice_number",
      "purchaseBillNo",
      "purchase_bill_no",
      "supplierBillNo",
      "supplier_bill_no",
      "billNo",
      "bill_no",
    ],
    "-",
  );
}

function purchaseDateDedupeBucket(row: RecordLike, invoiceNumber: string): string {
  const rawDate = getDateValue(row);
  if (!rawDate) return "no-date";
  const time = new Date(rawDate).getTime();
  if (!Number.isFinite(time)) return rawDate.slice(0, 16);
  if (invoiceNumber && invoiceNumber !== "-") return new Date(time).toISOString().slice(0, 10);
  return String(Math.floor(time / (15 * 60 * 1000)));
}

function purchaseBusinessKey(row: RecordLike): string {
  const invoiceNumber = purchaseInvoiceNumber(row);
  const supplierKey = normalizePurchaseKey(
    readString(row, ["supplierId", "supplier_id"]) ||
      readString(row, ["supplierName", "supplier_name"], "supplier"),
  );
  const productKey = normalizePurchaseKey(readString(row, ["productId", "product_id"], "product"));
  const amount = purchaseAmount(row).toFixed(2);
  const paid = purchasePaid(row).toFixed(2);
  const due = purchaseDue(row).toFixed(2);
  const invoiceKey = normalizePurchaseKey(invoiceNumber || "-");
  return [
    "purchase-business",
    supplierKey,
    productKey,
    invoiceKey,
    amount,
    paid,
    due,
    purchaseDateDedupeBucket(row, invoiceNumber),
  ].join("|");
}

function purchaseStableKey(row: RecordLike): string {
  const invoiceNumber = purchaseInvoiceNumber(row);
  const supplierKey = normalizePurchaseKey(
    readString(row, ["supplierId", "supplier_id"]) ||
      readString(row, ["supplierName", "supplier_name"], "supplier"),
  );
  const productKey = normalizePurchaseKey(readString(row, ["productId", "product_id"], "product"));
  const amount = purchaseAmount(row).toFixed(2);
  const invoiceKey = normalizePurchaseKey(invoiceNumber || "-");
  return [
    "purchase-stable",
    supplierKey,
    productKey,
    invoiceKey,
    amount,
    purchaseDateDedupeBucket(row, invoiceNumber),
  ].join("|");
}

const PURCHASE_ID_PREFIX = "purchase-id:";

function purchaseIdentityKeys(row: RecordLike): string[] {
  const purchaseIds = [
    readString(row, ["purchaseHistoryId", "purchase_history_id"]),
    readString(row, ["purchaseBillId", "purchase_bill_id"]),
    readString(row, ["localPurchaseHistoryId", "local_purchase_history_id"]),
    readString(row, ["localPurchaseBillId", "local_purchase_bill_id"]),
    // One purchase writes TWO local rows — the bill, and the stock movement that
    // received the goods — and the movement names its bill through `sourceId`,
    // not through any of the ids above. Without it neither the identity keys nor
    // the business keys can pair them: the bill carries `supplierId` and no
    // `productId`, the movement the exact reverse, so every fallback key differs
    // too. Both rows survived the dedupe and the owner's day-close screen read
    // "Supplier due (unpaid) ₹960" for a single ₹480 bill.
    purchaseSourceBillId(row),
  ].filter(Boolean);
  return purchaseIds.map((id) => `${PURCHASE_ID_PREFIX}${id}`);
}

/**
 * The purchase bill a stock movement was received against, when that is what
 * `sourceId` points at. Guarded on `sourceType` so a movement of some other kind
 * can never contribute a purchase identity it does not have.
 */
function purchaseSourceBillId(row: RecordLike): string {
  const sourceType = readString(row, ["sourceType", "source_type"]).toLowerCase();
  if (!sourceType.includes("purchase")) return "";
  return readString(row, ["sourceId", "source_id"]);
}

function purchaseRowPriority(row: RecordLike, source: SupplierDueRow["source"]): number {
  let priority = source === "purchase_bill" ? 100 : 50;
  const status = String(row.sync_status ?? row.status ?? "").toLowerCase();
  if (status === "synced") priority += 10;
  if (status === "pending_sync" || status === "syncing") priority -= 5;
  if (readString(row, ["server_id", "serverId"])) priority += 5;
  return priority;
}

function buildSupplierDueCandidate(
  row: RecordLike,
  index: number,
  source: SupplierDueRow["source"],
  supplierById: Map<string, Supplier>,
): SupplierDueCandidate {
  const supplierId = readString(row, ["supplierId", "supplier_id"]) || null;
  const supplier = supplierId ? supplierById.get(supplierId) : undefined;
  const amount = purchaseAmount(row);
  const paid = purchasePaid(row);
  const due = purchaseDue(row);
  const statusKeys = source === "purchase_bill"
    ? ["status", "purchasePaymentStatus", "purchase_payment_status"]
    : ["purchasePaymentStatus", "purchase_payment_status", "status"];
  return {
    id: readString(row, ["id", "local_id", "server_id"], source === "purchase_bill" ? `purchase_${index}` : `movement_${index}`),
    purchaseKeys: [...supplierPurchaseKeys(row), ...(source === "purchase_bill" ? ["id", "local_id", "server_id", "localId", "serverId"].map((key) => String(row[key] ?? "")).filter(Boolean) : [])],
    supplierId,
    supplierName: supplier?.name ?? readString(row, ["supplierName", "supplier_name"], "Supplier"),
    invoiceNumber: purchaseInvoiceNumber(row),
    date: getDateValue(row),
    amount,
    paid,
    due,
    paymentMode: purchasePaymentMode(row),
    status: readString(row, statusKeys, due > 0 ? "due" : "paid"),
    source,
    dedupeKeys: [...purchaseIdentityKeys(row), ...(source === "purchase_bill" ? ["id", "local_id", "server_id", "localId", "serverId"].map((key) => row[key] ? `${PURCHASE_ID_PREFIX}${row[key]}` : "").filter(Boolean) : []), purchaseStableKey(row), purchaseBusinessKey(row)],
    priority: purchaseRowPriority(row, source),
    size: purchaseRowSize(row),
    serverBillId: source === "purchase_bill" ? readString(row, ["server_id", "serverId"]) : "",
  };
}

/**
 * Whether two look-alike rows are known to be separate purchases.
 *
 * A clothing invoice for ten S and ten M of one shirt is two purchases that agree on
 * supplier, product, invoice, day and amount. Merging them would halve what the shop
 * owes, so a resemblance is only believed when nothing says otherwise: a different
 * size, or two bills the server has under different ids.
 */
function areSeparatePurchases(left: SupplierDueCandidate, right: SupplierDueCandidate): boolean {
  if (purchaseSizesDiffer(left.size, right.size)) return true;
  return Boolean(left.serverBillId && right.serverBillId && left.serverBillId !== right.serverBillId);
}

function dedupeSupplierDueCandidates(candidates: SupplierDueCandidate[]): SupplierDueRow[] {
  const byKey = new Map<string, SupplierDueCandidate[]>();
  const picked: SupplierDueCandidate[] = [];
  const index = (candidate: SupplierDueCandidate, keys: string[]) => keys.forEach((key) => {
    const rows = byKey.get(key);
    if (!rows) byKey.set(key, [candidate]);
    else if (!rows.includes(candidate)) rows.push(candidate);
  });
  const sorted = [...candidates].sort((a, b) => b.priority - a.priority || b.date.localeCompare(a.date));
  for (const candidate of sorted) {
    const isIdentity = (key: string) => key.startsWith(PURCHASE_ID_PREFIX);
    const existing = candidate.dedupeKeys.filter(isIdentity).map((key) => byKey.get(key)?.[0]).find(Boolean)
      ?? candidate.dedupeKeys.filter((key) => !isIdentity(key)).flatMap((key) => byKey.get(key) ?? []).find((row) => !areSeparatePurchases(row, candidate));
    if (existing) {
      existing.purchaseKeys = [...new Set([...(existing.purchaseKeys ?? []), ...(candidate.purchaseKeys ?? [])])];
      existing.dedupeKeys = [...new Set([...existing.dedupeKeys, ...candidate.dedupeKeys])];
      // A bill does not say its size; the movement that received it does.
      existing.size = { code: existing.size.code || candidate.size.code, id: existing.size.id || candidate.size.id };
      existing.serverBillId ||= candidate.serverBillId;
      index(existing, candidate.dedupeKeys);
      continue;
    }
    index(candidate, candidate.dedupeKeys);
    picked.push(candidate);
  }
  return picked
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(({ dedupeKeys, priority, size, serverBillId, ...row }) => row);
}

function buildSupplierDueRows(
  purchaseBills: LocalPurchaseBill[],
  movements: LocalInventoryMovement[],
  suppliers: Supplier[],
): SupplierDueRow[] {
  const supplierById = new Map(suppliers.map((supplier) => [supplier.id, supplier]));
  const explicitRows = purchaseBills
    .filter((row) => !isDeleted(row))
    .map((row, index) => buildSupplierDueCandidate(row, index, "purchase_bill", supplierById));

  const movementRows = movements
    .filter(isPurchaseMovement)
    .map((row, index) => buildSupplierDueCandidate(row, index, "inventory_movement", supplierById));

  return dedupeSupplierDueCandidates([...explicitRows, ...movementRows]);
}

export type FinancialAggregationWindow = Pick<FinancialAggregationInput,
  "date" | "range" | "generatedAt" | "openingCash" | "cashIn" | "cashOut" | "cashExpenses">;

/**
 * Prepare one immutable local-data snapshot for several report windows.
 * Keep this calculator within a single refresh; a later edit or shop change must
 * load rows and construct a new calculator, rather than reuse these lookups.
 */
export function createFinancialAggregator(input: FinancialAggregationInput) {
  const bills = dedupeBillsForDisplay(input.bills ?? [], { includeUserDeleted: true });
  const billItems = (input.billItems ?? []).filter((row) => !isDeleted(row));
  const payments = mergeSupplierPaymentHistory(input.payments ?? [], input.purchaseBills ?? []).filter((row) => !isDeleted(row));
  const ledger = dedupeLedgerEntries((input.ledger ?? []).filter((row) => !isDeleted(row)));
  const products = (input.products ?? []).filter((row) => !isDeleted(row as unknown as RecordLike));
  const customers = (input.customers ?? []).filter((row) => !isDeleted(row as unknown as RecordLike));
  const suppliers = input.suppliers ?? [];
  const inventoryMovements = input.inventoryMovements ?? [];
  const purchaseBills = input.purchaseBills ?? [];
  const billPayments = buildBillPaymentLookup(payments);
  const profitLookup = buildProfitLookup(billItems, products);
  const saleBills = bills.filter(isSaleBill);
  const saleBillIds = saleBillIdsFor(saleBills);
  const paymentsByIdentity = buildPaymentByIdentity(payments);
  // A server payment can be created days after its bill or ledger entry.
  // Match across the whole snapshot before filtering by the report window.
  // Keep the old-bill fallback for legacy records without a business date.
  const datedBillIds = saleBillIdsFor(saleBills.filter((bill) => readString(bill, ["businessDate", "business_date"])));
  const linkedPaymentIds = new Set<string>();
  for (const entry of ledger) {
    if (!isActiveLedgerEntry(entry) || normaliseLedgerType(entry.type, entry.source_type) !== "PAYMENT") continue;
    for (const key of ledgerPaymentReferenceKeys(entry)) linkedPaymentIds.add(key);
  }
  const recoveryPayments = payments.filter((payment) => {
    const billId = getBillId(payment);
    if (billId && datedBillIds.has(billId)) return false;
    return !paymentIdentityKeys(payment).some((key) => linkedPaymentIds.has(key));
  });
  const outstanding = calculateOutstandingCustomers(ledger, customers);
  const supplierDueBase = buildSupplierDueRows(purchaseBills, inventoryMovements, suppliers);
  const timestamps = new WeakMap<RecordLike, number>();

  return (window: FinancialAggregationWindow = {}): FinancialAggregationSnapshot => {
    const options = { ...input, ...window };
    const date = options.date ?? todayInputValue();
    const range = options.range ?? { from: date, to: date };
    const inRange = dateRangeFilter(range, timestamps);
    const todayBills = saleBills.filter(inRange);
    const revenueBreakdown = buildRevenueBreakdown(todayBills, billPayments, customers);
    const revenueToday = roundMoney(revenueBreakdown.reduce((sum, row) => sum + row.amount, 0));
    const discountToday = roundMoney(todayBills.reduce((sum, bill) => sum + billDiscount(bill), 0));
    const cashSalesToday = roundMoney(revenueBreakdown.reduce((sum, row) => sum + row.cash, 0));
    const upiSalesToday = roundMoney(revenueBreakdown.reduce((sum, row) => sum + row.upi, 0));
    const bankSalesToday = roundMoney(revenueBreakdown.reduce((sum, row) => sum + row.bank, 0));
    const udharSalesToday = roundMoney(revenueBreakdown.reduce((sum, row) => sum + row.udhar, 0));
    const profitByProduct = calculateProfitByProduct(todayBills, profitLookup);
    const profitToday = calculateTotalBillProfit(todayBills, profitLookup);
    const uncostedRows = profitByProduct.filter((row) => row.uncostedRevenue > 0);
    const uncostedRevenueToday = roundMoney(uncostedRows.reduce((sum, row) => sum + row.uncostedRevenue, 0));
    const oldUdhar = calculateOldUdharRecovery(recoveryPayments, ledger, todayBills, inRange, billPayments, saleBillIds, paymentsByIdentity);
    const totalCashCollectedToday = roundMoney(cashSalesToday + oldUdhar.cash);
    const totalUpiCollectedToday = roundMoney(upiSalesToday + oldUdhar.upi);
    const totalBankCollectedToday = roundMoney(bankSalesToday + oldUdhar.bank);
    // Returned snapshots may be edited by a consumer. Never expose the prepared
    // rows themselves and let a previous window change the next one's balances.
    const outstandingCustomers = outstanding.map((row) => ({ ...row }));
    const supplierDueRows = supplierDueBase.map((row) => ({ ...row, purchaseKeys: row.purchaseKeys?.slice() }));
    const todaySupplierRows = supplierDueRows.filter((row) => row.date && inRange({ created_at: row.date }));
    const supplierPayments = payments.filter((row) => row.kind === "supplier_payment"
      && !["reversed", "cancelled", "voided"].includes(String(row.status ?? "").toLowerCase()));
    for (const purchase of supplierDueRows) {
      const keys = new Set([purchase.id, ...(purchase.purchaseKeys ?? [])]);
      const totals = new Map<string, number>();
      let settled = 0;
      for (const payment of supplierPayments) {
        if (!supplierPurchaseKeys(payment).some((key) => keys.has(key))) continue;
        const amount = readNumber(payment.amount, 0);
        const mode = paymentMode(payment);
        settled += amount;
        totals.set(mode, (totals.get(mode) ?? 0) + amount);
      }
      const initialPaid = Math.max(0, roundMoney(purchase.paid - settled));
      totals.set(purchase.paymentMode, (totals.get(purchase.paymentMode) ?? 0) + initialPaid);
      const modes = [...totals].filter(([, total]) => roundMoney(total) > 0).map(([mode]) => mode);
      purchase.settledPaymentMode = modes.length > 1 ? "mixed" : modes[0] ?? "unpaid";
    }
    const supplierPaidToday = { cash: 0, upi: 0, bank: 0 };
    for (const row of supplierPayments) {
      const occurredAt = readString(row, ["paid_at", "paidAt", "created_at", "createdAt"]);
      const mode = paymentMode(row);
      if (mode in supplierPaidToday && occurredAt && inRange({ created_at: occurredAt })) {
        supplierPaidToday[mode as keyof typeof supplierPaidToday] += readNumber(row.amount, 0);
      }
    }
    for (const purchase of todaySupplierRows) {
      const keys = new Set([purchase.id, ...(purchase.purchaseKeys ?? [])]);
      const separatePaid = supplierPayments.filter((payment) => supplierPurchaseKeys(payment).some((key) => keys.has(key)))
        .reduce((sum, payment) => sum + readNumber(payment.amount, 0), 0);
      const initialPaid = Math.max(0, roundMoney(purchase.paid - separatePaid));
      if (purchase.paymentMode in supplierPaidToday) supplierPaidToday[purchase.paymentMode as keyof typeof supplierPaidToday] += initialPaid;
    }
    const supplierCashPaidToday = roundMoney(supplierPaidToday.cash);
    const supplierUpiPaidToday = roundMoney(supplierPaidToday.upi);
    const supplierBankPaidToday = roundMoney(supplierPaidToday.bank);
    const purchaseDueToday = roundMoney(todaySupplierRows.reduce((sum, row) => sum + row.due, 0));
    const supplierDue = roundMoney(supplierDueRows.reduce((sum, row) => sum + row.due, 0));
    // These were hardcoded to 0, so the expected drawer ignored the morning float and any
    // cash paid out during the day — it reported a short for every shop that pays rent from
    // the till, and a permanent over for every shop that keeps change in it.
    const openingCashToday = roundMoney(Math.max(0, Number(options.openingCash) || 0));
    const cashInToday = roundMoney(Math.max(0, Number(options.cashIn) || 0));
    const cashOutToday = roundMoney(Math.max(0, Number(options.cashOut) || 0));
    const expenses = (input.expenses ?? []).filter((row) => {
      const day = reportCalendarDay(row.spentAt);
      return !isDeleted(row) && day !== null && day >= range.from && day <= range.to;
    });
    const expenseAmount = (row: Expense) => Math.max(0, readNumber(row.amount));
    const cachedCashExpenses = expenses
      .filter((row) => row.status === "paid" && row.paymentMode === "cash")
      .reduce((sum, row) => sum + expenseAmount(row), 0);
    const cashExpensesToday = roundMoney(Math.max(0, Number(options.cashExpenses ?? cachedCashExpenses) || 0));
    const expensesToday = input.expenses === undefined
      ? cashExpensesToday
      : roundMoney(expenses.reduce((sum, row) => sum + expenseAmount(row), 0));
    const ownerWithdrawalToday = 0;
    const cashDrawer: CashDrawerSummary = {
      openingCash: openingCashToday,
      cashSales: cashSalesToday,
      cashUdharRecovery: oldUdhar.cash,
      supplierCashPaid: supplierCashPaidToday,
      expenses: cashExpensesToday,
      ownerWithdrawals: ownerWithdrawalToday,
      cashIn: cashInToday,
      cashOut: cashOutToday,
      expectedClosingCash: roundMoney(
        openingCashToday
        + totalCashCollectedToday
        + cashInToday
        - supplierCashPaidToday
        - cashExpensesToday
        - cashOutToday
        - ownerWithdrawalToday,
      ),
    };

    return {
      generatedAt: options.generatedAt ?? new Date().toISOString(),
      date,
      revenueToday,
      profitToday: roundMoney(profitToday),
      grossMarginPct: Math.round(knownMarginPct({ sales: revenueToday, profit: profitToday, uncostedRevenue: uncostedRevenueToday }) ?? 0),
      uncostedRevenueToday,
      uncostedProductsToday: uncostedRows.length,
      discountToday,
      cashSalesToday,
      upiSalesToday,
      bankSalesToday,
      udharSalesToday,
      cashUdharRecoveryToday: oldUdhar.cash,
      upiUdharRecoveryToday: oldUdhar.upi,
      bankUdharRecoveryToday: oldUdhar.bank,
      totalCashCollectedToday,
      totalUpiCollectedToday,
      totalBankCollectedToday,
      totalOutstandingUdhar: roundMoney(outstandingCustomers.reduce((sum, row) => sum + row.outstanding, 0)),
      totalBillsToday: todayBills.length,
      totalCustomersWithUdhar: outstandingCustomers.length,
      revenueBreakdown,
      profitByProduct,
      collectionBreakdown: {
        cashSalesToday,
        upiSalesToday,
        bankSalesToday,
        cashUdharRecoveryToday: oldUdhar.cash,
        upiUdharRecoveryToday: oldUdhar.upi,
        bankUdharRecoveryToday: oldUdhar.bank,
        totalCashCollectedToday,
        totalUpiCollectedToday,
        totalBankCollectedToday,
      },
      supplierDue,
      supplierDueRows,
      supplierCashPaidToday,
      supplierUpiPaidToday,
      supplierBankPaidToday,
      purchaseDueToday,
      expensesToday,
      ownerWithdrawalToday,
      cashDrawer,
      outstandingCustomers,
      hasLocalData:
        bills.length > 0 ||
        payments.length > 0 ||
        ledger.length > 0 ||
        products.length > 0 ||
        customers.length > 0 ||
        expenses.length > 0 ||
        supplierDueRows.length > 0,
      dataSourceLabel: "FinancialAggregationService",
    };
  };
}

export function aggregateFinancialRows(input: FinancialAggregationInput): FinancialAggregationSnapshot {
  return createFinancialAggregator(input)();
}

async function loadScopedRows<T>(tableName: string): Promise<T[]> {
  return offlineDB
    .getAll<T>(tableName)
    .then((rows) => filterRowsForCurrentScope(rows));
}

export async function buildFinancialAggregationSnapshot(date = todayInputValue()): Promise<FinancialAggregationSnapshot> {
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
    expenses,
    drawer,
  ] = await Promise.all([
    loadScopedRows<LocalBill>("bills"),
    loadScopedRows<LocalBillItem>("bill_items"),
    loadScopedRows<LocalPayment>("payments"),
    loadScopedRows<CustomerLedgerEntry>("customer_ledger"),
    loadScopedRows<Product>("products"),
    loadScopedRows<Customer>("customers"),
    loadScopedRows<Supplier>("suppliers"),
    loadScopedRows<LocalInventoryMovement>("inventory_movements"),
    loadScopedRows<LocalPurchaseBill>("purchase_bills"),
    loadScopedRows<Expense & RecordLike>("expenses"),
    loadDrawerAdjustments(date),
  ]);

  return aggregateFinancialRows({
    bills,
    billItems,
    payments,
    ledger,
    products,
    customers,
    suppliers,
    inventoryMovements,
    purchaseBills,
    expenses,
    ...drawer,
    date,
  });
}

export const FinancialAggregationService = {
  aggregate: aggregateFinancialRows,
  buildSnapshot: buildFinancialAggregationSnapshot,
};
