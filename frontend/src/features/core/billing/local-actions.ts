import { selectedUnit } from "@/features/core/products/selected-unit";
import { accountingMarketSnapshot, activeAccountingMarketSnapshot, assertAccountingMarketClaim } from "@/lib/accounting-market";
import { offlineDB, type OfflineWriteTransaction, type PendingSyncEvent } from "@/lib/offline/db";
import { getOfflineScope } from "@/lib/offline/context";
import { billCreationSchema, ownerPinRequiredActionSchema } from "@/lib/validation";
import { assertOwnerPinBeforeLocalChange } from "@/features/core/settings/owner-pin-check";
import { getActiveLocationId } from "@/features/core/stores/location-context";
import { createLocalId, emitLocalDataChanged, normaliseInstantCacheValue, readInstantCache, upsertCachedListItem, writeInstantMemoryCache } from "@/lib/offline/instant-cache";
import { buildOutboxOperation } from "@/features/core/sync/outbox";
import { makeLocalEntity, parseOrThrow, readNumber, roundMoney } from "@/lib/offline/actions/utils";
import { applyRoundOff } from "@/lib/money";
import { allocateInvoiceDiscount, computeGstBreakdown, gstLineAmounts } from "@/lib/gst";
import { normaliseLocalCustomer } from "@/features/core/customers/local-actions";
import type { Bill, BillInput, BillInputItem, BillPayment, Customer, Product, ProductSellingUnit } from "@/types/api";
import { buildAuditLogOutboxInput, buildAuditLogRow, type AuditLogRow } from "@/features/core/audit-logs/local-actions";
import { BillPaymentMode } from "@/types/api";
import { toInventoryBaseQty } from "@/features/core/inventory/calculations";
import { hasStockShortfall, productTracksStock } from "@/features/core/inventory/stock-display";
import { INVENTORY_LOT_CACHE_KEYS, loadPersistedCachedSellableBatches, projectCachedSellableBatches, type SellableBatch } from "@/features/core/inventory/inventory-lots-api";

const BILL_CACHE_KEY = "bills";
const CUSTOMER_CACHE_KEY = "customers";
const PRODUCT_CACHE_KEY = "products";
const INVENTORY_CACHE_KEY = "inventory";

type SensitiveBillAction = "large_discount" | "selling_below_minimum_price" | string;
type GstMode = NonNullable<BillInput["gstMode"]>;

function readSensitiveBillActions(input: BillInput): SensitiveBillAction[] {
  return Array.from(new Set((input.sensitiveActions ?? [])
    .map((action) => String(action).trim())
    .filter(Boolean)));
}

function deriveLocalSensitiveBillActions(input: BillInput, productsById: Map<string, Product>): SensitiveBillAction[] {
  const actions = new Set(readSensitiveBillActions(input));
  let referenceSubtotal = 0;
  let approvalDiscount = Math.max(0, readNumber(input.discount, 0));
  let belowMinimum = false;

  for (const item of input.items ?? []) {
    const quantity = Math.max(0, readNumber(item.quantity, 0));
    const enteredRate = Math.max(0, readNumber(item.baseRatePerRateUnit ?? item.ratePerRateUnit, 0));
    const lineDiscount = Math.max(0, readNumber(item.lineDiscount, 0));
    const product = item.productId ? productsById.get(item.productId) : undefined;
    const unit = selectedUnit(product, item);
    const defaultRate = Math.max(0, readNumber(unit?.defaultPrice ?? product?.defaultPricePerRateUnit, enteredRate));
    const minimumRate = Math.max(0, readNumber(unit?.minimumPrice ?? product?.minPricePerRateUnit, 0));

    referenceSubtotal += roundMoney(defaultRate * quantity);
    approvalDiscount += lineDiscount;
    if ((!item.appliedPricingRuleId || item.wasPriceOverridden === true) && defaultRate > enteredRate) {
      approvalDiscount += roundMoney((defaultRate - enteredRate) * quantity);
    }
    const effectiveRate = quantity > 0 ? roundMoney(enteredRate - lineDiscount / quantity) : enteredRate;
    if (minimumRate > 0 && effectiveRate < minimumRate - 0.005) belowMinimum = true;
  }

  referenceSubtotal = roundMoney(referenceSubtotal);
  approvalDiscount = roundMoney(approvalDiscount);
  const threshold = roundMoney(Math.max(100, referenceSubtotal * 0.1));
  if (referenceSubtotal > 0 && approvalDiscount >= threshold - 0.005) actions.add("large_discount");
  if (belowMinimum) actions.add("selling_below_minimum_price");
  if (readNumber(input.loyaltyPointsToRedeem, 0) > 0) actions.add("loyalty_redemption");
  return [...actions];
}
function validateSensitiveBillApproval(input: BillInput, actions: SensitiveBillAction[]) {
  if (actions.length === 0) return;
  const action = actions.includes("large_discount") ? "large_discount" : "price_below_minimum";
  parseOrThrow(ownerPinRequiredActionSchema, {
    action,
    ownerPin: input.ownerPin,
    reason: input.reason,
    entityId: "new_bill",
  });
}

function buildSensitiveBillAuditLogs(bill: Bill, source: BillInput, actions: SensitiveBillAction[]): AuditLogRow[] {
  return actions.map((action) => buildAuditLogRow({
    action,
    entityType: "bill",
    entityId: bill.id,
    entityLabel: bill.billNumber ?? bill.billNo,
    newValue: { bill, sensitiveAction: action },
    reason: source.reason || `${action.replaceAll("_", " ")} approved by owner`,
    ownerPinProvided: true,
    summary: `${action.replaceAll("_", " ")} approved for bill ${bill.billNumber ?? bill.billNo}`,
  }));
}

function isSyncedBillRecord(bill: Bill & Record<string, unknown>): boolean {
  if (typeof bill.isSynced === "boolean") return bill.isSynced;
  if (typeof bill.is_synced === "boolean") return bill.is_synced;
  const syncStatus = String(bill.sync_status ?? "").toLowerCase();
  const status = String(bill.status ?? "").toLowerCase();
  return !["local_only", "pending_sync", "syncing", "failed", "conflict", "draft"].includes(syncStatus || status);
}

function withBillAliases<T extends Bill>(bill: T): T {
  const synced = isSyncedBillRecord(bill as Bill & Record<string, unknown>);
  return {
    ...bill,
    billNumber: bill.billNumber ?? bill.billNo,
    totalAmount: bill.totalAmount ?? bill.grandTotal ?? 0,
    netAmount: bill.netAmount ?? bill.grandTotal ?? 0,
    isSynced: synced,
    is_synced: synced,
  };
}

function getCreditAmount(payments: BillPayment[]) {
  return payments.filter((payment) => payment.mode === BillPaymentMode.credit).reduce((sum, payment) => sum + readNumber(payment.amount, 0), 0);
}

interface CreditCustomerPreparation {
  billData: BillInput;
  customerToPut?: Customer & Record<string, unknown>;
  customerCacheItem?: Customer;
  customerCreateOutbox?: ReturnType<typeof buildOutboxOperation>;
  previousCustomerBalance: number;
}

function matchesCustomer(customer: Customer & Record<string, unknown>, id: string) {
  return customer.id === id || customer.local_id === id || customer.server_id === id;
}

/**
 * The stored customer a credit bill names, looked up by its three indexed
 * identities instead of reading (and pairwise-comparing) every customer.
 * The durable balance can have changed in another tab since the cache painted,
 * so a stored row always wins, and a cached row only counts when no stored row
 * shares its id.
 */
async function findCreditCustomer(customerId: string): Promise<(Customer & Record<string, unknown>) | undefined> {
  type Row = Customer & Record<string, unknown>;
  const [byId, byLocalId, byServerId] = await Promise.all([
    offlineDB.getMany<Row>("customers", [customerId]),
    offlineDB.getWhere<Row>("customers", "local_id", [customerId]),
    offlineDB.getWhere<Row>("customers", "server_id", [customerId]),
  ]);
  // getAll returned rows in id order and the first match won; keep that choice.
  const stored = [...byId, ...byLocalId, ...byServerId].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  if (stored) return stored;
  const cached = (readInstantCache<Customer[]>(CUSTOMER_CACHE_KEY, []).map(normaliseLocalCustomer) as Row[])
    .filter((customer) => matchesCustomer(customer, customerId));
  if (cached.length === 0) return undefined;
  const storedIds = new Set((await offlineDB.getMany<Row>("customers", cached.map((row) => row.id))).map((row) => row.id));
  return cached.find((row) => !storedIds.has(row.id));
}

async function prepareCustomerForCreditBill(data: BillInput, creditAmount: number): Promise<CreditCustomerPreparation> {
  if (creditAmount <= 0) return { billData: data, previousCustomerBalance: 0 };
  const now = new Date().toISOString();

  if (data.customerId) {
    const existing = await findCreditCustomer(data.customerId);
    if (existing) {
      const previousCustomerBalance = readNumber(existing.udharAmount ?? existing.totalUdhar, 0);
      const nextUdhar = roundMoney(previousCustomerBalance + creditAmount);
      const updatedCustomer = normaliseLocalCustomer({ ...existing, type: "udhar", udharAmount: nextUdhar, totalUdhar: nextUdhar, updatedAt: now });
      const updated = { ...updatedCustomer, updated_at: now } as Customer & Record<string, unknown>;
      const serverCustomerId = typeof existing.server_id === "string" ? existing.server_id : existing.id;
      const localCustomerId = typeof existing.local_id === "string" ? existing.local_id : existing.id;
      return {
        billData: {
          ...data,
          customerId: serverCustomerId,
          localCustomerId,
          customerName: data.customerName ?? existing.name,
          customerMobile: data.customerMobile ?? existing.mobile ?? undefined,
        } as unknown as BillInput,
        // This is an optimistic projection of the append-only ledger entry below,
        // not an independent customer edit. Marking the customer pending created a
        // false customer conflict when the server returned the same derived balance.
        customerToPut: {
          ...updated,
          sync_status: String(existing.sync_status ?? "synced"),
          balance_derived_from_local_ledger: true,
        },
        customerCacheItem: updated,
        previousCustomerBalance,
      };
    }
    return { billData: data, previousCustomerBalance: 0 };
  }

  if (!data.customerName || data.customerName === "Walk-in") return { billData: data, previousCustomerBalance: 0 };

  const customerId = createLocalId("customer");
  const customer = makeLocalEntity(normaliseLocalCustomer({
    id: customerId,
    name: data.customerName.trim(),
    mobile: data.customerMobile?.trim() || null,
    type: "udhar",
    udharAmount: creditAmount,
    totalUdhar: creditAmount,
    createdAt: now,
    updatedAt: now,
  }), "customer", "pending_sync") as unknown as Customer & Record<string, unknown>;

  // The customer is created with ZERO opening balance on the server: the bill's own
  // credit ledger entry (sent with CREATE_BILL) is the single source of this debt.
  // Seeding udharAmount here too would make the backend post an "opening balance"
  // ledger row AND the bill credit, double-counting the udhar (server diverging to
  // 2x the real balance). The local customer row still carries the balance for
  // instant UI; the server derives it from the bill ledger.
  const customerCreateOutbox = buildOutboxOperation({
    entity_type: "customer",
    entity_id: customer.id,
    operation_type: "CREATE_CUSTOMER",
    payload: {
      localCustomerId: customer.id,
      customer: {
        name: customer.name,
        mobile: customer.mobile,
        type: "udhar",
        udharAmount: 0,
        totalUdhar: 0,
        udhar_amount: 0,
        total_udhar: 0,
      },
    },
  });

  return {
    billData: { ...data, customerId, localCustomerId: customerId, customerName: customer.name, customerMobile: customer.mobile ?? data.customerMobile } as unknown as BillInput,
    customerToPut: customer,
    customerCacheItem: customer,
    customerCreateOutbox,
    previousCustomerBalance: 0,
  };
}

/** Line net after its own flat discount — the amount GST and totals apply to. */
function billItemNet(item: BillInputItem) {
  const gross = roundMoney(readNumber(item.quantity, 0) * readNumber(item.ratePerRateUnit, 0));
  return roundMoney(gross - Math.min(Math.max(readNumber(item.lineDiscount, 0), 0), gross));
}

function buildBillItems(billId: string, items: BillInputItem[], gstMode: GstMode = "inclusive", billDiscount = 0) {
  const now = new Date().toISOString();
  const lineSubtotals = items.map(billItemNet);
  const discountedLines = allocateInvoiceDiscount(lineSubtotals, billDiscount).discountedLineTotals;
  return items.map((item, index) => {
    const gross = roundMoney(item.quantity * item.ratePerRateUnit);
    const subtotal = lineSubtotals[index];
    const taxableLineValue = discountedLines[index];
    const lineDiscount = roundMoney(gross - subtotal);
    const rate = readNumber(item.gstRate, 0);
    // Inclusive (default): tax is extracted from the entered price, line total
    // stays the entered amount. Exclusive: tax is added on top.
    const { gst } = gstLineAmounts(taxableLineValue, rate, gstMode);
    return makeLocalEntity({
      id: createLocalId("bill_item"),
      billId,
      bill_id: billId,
      productId: item.productId ?? null,
      product_id: item.productId ?? null,
      // Carried on the offline row so a batch chosen at the counter still reaches
      // the server when the bill syncs later; without it the queued bill would
      // silently fall back to FEFO and could bill against a different MRP than
      // the one the operator saw.
      inventoryLotId: item.inventoryLotId ?? null,
      inventory_lot_id: item.inventoryLotId ?? null,
      sellingUnitId: item.sellingUnitId ?? null,
      selling_unit_id: item.sellingUnitId ?? null,
      sellingUnitCode: item.sellingUnitCode ?? null,
      selling_unit_code: item.sellingUnitCode ?? null,
      sellingUnitLabel: item.sellingUnitLabel ?? item.enteredUnit,
      selling_unit_label: item.sellingUnitLabel ?? item.enteredUnit,
      conversionToBase: item.conversionToBase ?? null,
      conversion_to_base: item.conversionToBase ?? null,
      name: item.name,
      quantity: item.quantity,
      enteredUnit: item.enteredUnit,
      entered_unit: item.enteredUnit,
      ratePerRateUnit: item.ratePerRateUnit,
      rate_per_rate_unit: item.ratePerRateUnit,
      baseRatePerRateUnit: item.baseRatePerRateUnit ?? item.ratePerRateUnit,
      base_rate_per_rate_unit: item.baseRatePerRateUnit ?? item.ratePerRateUnit,
      // What the guest asked for on top of the dish. Their money is already inside
      // ratePerRateUnit above; this is the record of WHAT was charged for, which
      // the receipt and the kitchen ticket read. Empty rather than null so every
      // consumer can map over it without a guard.
      addons: item.addons ?? [],
      lineDiscount,
      line_discount: lineDiscount,
      note: item.note ?? null,
      originalUnitPrice: item.originalUnitPrice ?? item.ratePerRateUnit,
      original_unit_price: item.originalUnitPrice ?? item.ratePerRateUnit,
      appliedPricingRuleId: item.appliedPricingRuleId ?? null,
      applied_pricing_rule_id: item.appliedPricingRuleId ?? null,
      appliedPricingRuleType: item.appliedPricingRuleType ?? null,
      applied_pricing_rule_type: item.appliedPricingRuleType ?? null,
      pricingExplanation: item.pricingExplanation ?? null,
      pricing_explanation: item.pricingExplanation ?? null,
      pricingConfidence: item.pricingConfidence ?? null,
      pricing_confidence: item.pricingConfidence ?? null,
      pricingCalculationVersion: item.pricingCalculationVersion ?? null,
      pricing_calculation_version: item.pricingCalculationVersion ?? null,
      wasPriceOverridden: item.wasPriceOverridden === true,
      was_price_overridden: item.wasPriceOverridden === true,
      priceOverrideReason: item.priceOverrideReason ?? null,
      price_override_reason: item.priceOverrideReason ?? null,
      gstRate: item.gstRate ?? 0,
      gst_rate: item.gstRate ?? 0,
      hsn: item.hsn ?? null,
      line_subtotal: subtotal,
      line_gst: gst,
      // Match the server BillItem contract: line_total is the entered line net
      // before any invoice-level discount and excludes exclusive GST. Keeping a
      // different local shape made receipts/totals visibly change after sync.
      line_total: subtotal,
      createdAt: now,
    }, "bill_item", "pending_sync");
  });
}

function buildPayments(billId: string, customerId: string | undefined, payments: BillPayment[]) {
  const now = new Date().toISOString();
  return payments
    .filter((payment) => payment.mode !== BillPaymentMode.credit && readNumber(payment.amount, 0) > 0)
    .map((payment) => {
      const paymentId = createLocalId("payment");
      const idempotencyKey = `bill-payment:${billId}:${paymentId}`;
      return makeLocalEntity({
      id: paymentId,
      localPaymentId: paymentId,
      local_payment_id: paymentId,
      clientPaymentId: paymentId,
      client_payment_id: paymentId,
      idempotencyKey,
      idempotency_key: idempotencyKey,
      billId,
      bill_id: billId,
      localBillId: billId,
      local_bill_id: billId,
      clientBillId: billId,
      client_bill_id: billId,
      customerId: customerId ?? null,
      customer_id: customerId ?? null,
      localCustomerId: customerId ?? null,
      local_customer_id: customerId ?? null,
      mode: payment.mode,
      amount: roundMoney(payment.amount),
      paidAt: now,
      paid_at: now,
      createdAt: now,
    }, "payment", "pending_sync");
    });
}

function productStockQty(product: Product) {
  return readNumber(product.stockBaseQty ?? product.stockQuantity, 0);
}

function productBaseUnit(product: Product | undefined, fallbackUnit: string) {
  return product?.baseUnit ?? product?.stockUnit ?? product?.unit ?? product?.displayUnit ?? fallbackUnit;
}

function billItemBaseQuantity(item: BillInputItem, product?: Product) {
  if (Number(item.conversionToBase) > 0) {
    return Math.abs(roundMoney(item.quantity * Number(item.conversionToBase)));
  }
  return Math.abs(toInventoryBaseQty(item.quantity, item.enteredUnit, productBaseUnit(product, item.enteredUnit)));
}

async function loadBillProducts(items: BillInputItem[]) {
  const ids = Array.from(new Set(items.map((item) => item.productId).filter((id): id is string => Boolean(id))));
  if (ids.length === 0) return new Map<string, Product>();

  const cached = readInstantCache<Product[]>(PRODUCT_CACHE_KEY, []);
  // Only the bill's own products: every sale used to read the whole catalogue.
  const dbRows = await offlineDB.getMany<Product>("products", ids);
  const byId = new Map<string, Product>();
  for (const product of [...dbRows, ...cached]) {
    if (ids.includes(product.id) && !byId.has(product.id)) byId.set(product.id, product);
  }
  return byId;
}

function buildStockProjection(items: BillInputItem[], productsById: Map<string, Product>) {
  const runningStock = new Map<string, number>();
  const runningPackStock = new Map<ProductSellingUnit, number>();
  const touchedProducts = new Map<string, Product>();

  for (const item of items) {
    if (!item.productId) continue;
    const product = productsById.get(item.productId);
    if (!product) continue;
    // Cooked dishes and services are deliberately not stock. The server already
    // honours this flag; the offline projection must do the same or it invents
    // negative plate counts until the next cloud reconciliation.
    if (!productTracksStock(product)) continue;
    const previous = runningStock.has(product.id) ? runningStock.get(product.id)! : productStockQty(product);
    const next = roundMoney(previous - billItemBaseQuantity(item, product));
    runningStock.set(product.id, next);
    touchedProducts.set(product.id, product);

    if (product.packagingMode === "per_pack") {
      const unit = selectedUnit(product, item);
      if (unit) {
        const beforePack = runningPackStock.get(unit) ?? readNumber(unit.onHandQty, 0);
        runningPackStock.set(unit, roundMoney(beforePack - Math.abs(readNumber(item.quantity, 0))));
      }
    }
  }

  const now = new Date().toISOString();
  return Array.from(touchedProducts.values()).map((product) => {
    const nextStock = runningStock.get(product.id) ?? productStockQty(product);
    const sellingUnits = product.packagingMode === "per_pack"
      ? product.sellingUnits?.map((unit) => {
          const nextPackStock = runningPackStock.get(unit);
          return nextPackStock === undefined ? unit : { ...unit, onHandQty: nextPackStock };
        })
      : product.sellingUnits;
    const stockNeedsReview = hasStockShortfall({ ...product, stockBaseQty: nextStock, sellingUnits });
    return {
      ...product,
      sellingUnits,
      stockBaseQty: nextStock,
      stockQuantity: nextStock,
      stockTrackingEnabled: product.stockTrackingEnabled ?? true,
      trackStock: product.stockTrackingEnabled ?? true,
      updatedAt: now,
      updated_at: now,
      negativeStockWarning: stockNeedsReview ? "Stock went negative from billing. Add stock when inventory is updated." : undefined,
      stockNeedsReview,
    } as Product & Record<string, unknown>;
  });
}

function buildSaleMovements(billId: string, items: BillInputItem[], productsById: Map<string, Product>) {
  const now = new Date().toISOString();
  const runningStock = new Map<string, number>();
  return items
    .filter((item) => {
      if (!item.productId) return false;
      const product = productsById.get(item.productId);
      return !product || productTracksStock(product);
    })
    .map((item) => {
      const product = item.productId ? productsById.get(item.productId) : undefined;
      const delta = -billItemBaseQuantity(item, product);
      const previous = item.productId && runningStock.has(item.productId)
        ? runningStock.get(item.productId)!
        : product ? productStockQty(product) : 0;
      const next = roundMoney(previous + delta);
      if (item.productId) runningStock.set(item.productId, next);
      const unit = productBaseUnit(product, item.enteredUnit);
      const warning = next < 0 ? `Stock negative after bill: ${next} ${unit}. Add stock when inventory is updated.` : undefined;
      return makeLocalEntity({
        id: createLocalId("stock_sale"),
        productId: item.productId,
        product_id: item.productId,
        productName: product?.name ?? item.name,
        product_name: product?.name ?? item.name,
        type: "sale",
        action: "sale",
        quantityDelta: delta,
        quantity_delta: delta,
        stockBefore: previous,
        stock_before: previous,
        stockAfter: next,
        stock_after: next,
        negativeStockWarning: warning,
        negative_stock_warning: warning,
        unit,
        enteredUnit: item.enteredUnit,
        entered_unit: item.enteredUnit,
        reference_type: "bill",
        reference_id: billId,
        billId,
        note: warning ? `Bill ${billId}. ${warning}` : `Bill ${billId}`,
        createdAt: now,
      }, "inventory_movement", "pending_sync");
    });
}

function calculateBillAmounts(data: BillInput) {
  // Mirrors the BillingPage GST engine and the backend: inclusive mode (kirana
  // MRP default) keeps the payable equal to the entered prices and extracts the
  // tax; exclusive mode adds tax on top of the entered prices.
  const rawGstMode = String((data as { gstMode?: string }).gstMode ?? "inclusive");
  const gstMode: GstMode = rawGstMode === "exclusive" || rawGstMode === "none" ? rawGstMode : "inclusive";
  const subtotal = roundMoney(data.items.reduce((sum, item) => sum + billItemNet(item), 0));
  const discount = roundMoney(readNumber(data.discount, 0));
  const breakdown = computeGstBreakdown(
    data.items.map((item) => ({
      price: readNumber(item.ratePerRateUnit, 0),
      quantity: readNumber(item.quantity, 0),
      gstRate: readNumber(item.gstRate, 0),
      lineDiscount: readNumber(item.lineDiscount, 0),
    })),
    gstMode,
    {},
    discount,
  );
  const gst = breakdown.gst;
  const payableBase = roundMoney(breakdown.discountedLineTotal + breakdown.gstToAdd);
  const rawTotal = payableBase;
  // Nearest-rupee round-off rides on the bill (shop's Taxes → "Round off" setting).
  // Applying it here keeps the stored total, the paid-vs-total guards, and the drawer
  // all on the rounded figure the counter actually collected.
  const { payable: total, roundOff } = applyRoundOff(rawTotal, (data as { roundOff?: boolean }).roundOff === true);
  return { subtotal, gst, discount, total, gstMode, payableBase, roundOff };
}

function hasCustomerReference(data: BillInput) {
  const name = data.customerName?.trim();
  return Boolean(data.customerId?.trim() || name && name !== "Walk-in");
}

function validateBillCreationBusinessRules(data: BillInput) {
  const { total, discount, subtotal } = calculateBillAmounts(data);
  const cashPaid = data.payments.filter((payment) => payment.mode === BillPaymentMode.cash).reduce((sum, payment) => sum + readNumber(payment.amount, 0), 0);
  const upiPaid = data.payments.filter((payment) => payment.mode === BillPaymentMode.upi).reduce((sum, payment) => sum + readNumber(payment.amount, 0), 0);
  const bankPaid = data.payments.filter((payment) => payment.mode === BillPaymentMode.bank).reduce((sum, payment) => sum + readNumber(payment.amount, 0), 0);
  const tenderPaid = roundMoney(cashPaid + upiPaid + bankPaid);
  const buyerPaidAmount = roundMoney(readNumber(data.buyerPaidAmount, tenderPaid));
  const hasSplitTender = [cashPaid, upiPaid, bankPaid].filter((amount) => amount > 0).length > 1;
  const creditAmount = getCreditAmount(data.payments);

  if (discount > subtotal) {
    throw new Error("Discount cannot exceed bill total");
  }

  if ((data.billType === "udhar_entry" || creditAmount > 0) && !hasCustomerReference(data)) {
    throw new Error("Customer is required for udhar or credit bills");
  }

  if (hasSplitTender && tenderPaid > total) {
    throw new Error("Split cash and UPI payments cannot exceed bill total; bank payments are included in this limit");
  }

  if (Math.max(buyerPaidAmount, tenderPaid) > total && !data.allowAdvancePayment) {
    throw new Error("Total paid amount cannot exceed bill total unless advance payment is enabled");
  }
}

function buildLedgerEntry(billId: string, customerId: string, amount: number, bill: Bill, balanceAfter: number) {
  const now = new Date().toISOString();
  const ledgerId = `ledger_${billId}_credit`;
  return makeLocalEntity({
    ...accountingMarketSnapshot(bill),
    id: ledgerId,
    local_id: ledgerId,
    clientLedgerId: ledgerId,
    client_ledger_id: ledgerId,
    localLedgerId: ledgerId,
    local_ledger_id: ledgerId,
    localLedgerEntryId: ledgerId,
    local_ledger_entry_id: ledgerId,
    ledgerUniqueId: `bill-credit:${billId}`,
    ledger_unique_id: `bill-credit:${billId}`,
    customerId,
    customer_id: customerId,
    type: "BILL",
    source_type: "bill",
    source_id: billId,
    sourceId: billId,
    billId,
    bill_id: billId,
    localBillId: billId,
    local_bill_id: billId,
    amount,
    balance_after: balanceAfter,
    isSynced: false,
    is_synced: false,
    note: `Udhar from ${bill.billNumber ?? bill.billNo}`,
    entry_at: now,
    createdAt: now,
    created_at: now,
  }, "ledger_entry", "pending_sync") as unknown as Record<string, unknown> & { id: string };
}

function nextCachedList<T extends { id: string }>(key: string, item: T, maxItems: number) {
  const current = readInstantCache<T[]>(key, []);
  const next = [item, ...current.filter((row) => row.id !== item.id)].slice(0, maxItems);
  return normaliseInstantCacheValue(next);
}

export const BILL_CREATION_TRANSACTION_TABLES = [
  "bills",
  "bill_items",
  "payments",
  "customer_ledger",
  "inventory_movements",
  "products",
  "local_audit_logs",
  "sync_outbox",
  "settings",
  "customers",
];

const BILL_CREATION_CACHE_DAYS = 30;
const BILL_CREATION_CACHE_EXPIRES_MS = BILL_CREATION_CACHE_DAYS * 24 * 60 * 60 * 1000;

function localBillNoForType(billType: BillInput["billType"], billId: string) {
  const year = new Date().getFullYear();
  const suffix = billId.slice(-6).toUpperCase();
  return billType === "estimate" ? `EST-${year}-LOCAL-${suffix}` : `PENDING-${suffix}`;
}

export async function createBillLocalFirst(input: BillInput): Promise<Bill> {
  const write = await prepareBillWrite(input);
  const committed = await offlineDB.transaction(BILL_CREATION_TRANSACTION_TABLES, write);
  // Display failures after the financial commit must not invite a second sale.
  try { await committed.publish(); } catch { /* Already committed. */ }
  return committed.bill;
}

interface ExchangeRefund {
  bill: Bill;
  outbox: PendingSyncEvent;
  products: Map<string, Product>;
}

export async function prepareBillWrite(input: BillInput) {
  if ((input.items ?? []).some((item) => item.guestOrderId || item.guestOrderLineId)) {
    throw new Error("QR orders must be validated and settled online before the table is closed.");
  }
  // Estimates (kacha bills) are full sales in everything but their EST- number series: they
  // move stock, record tender, and can carry udhar exactly like a pakka bill.
  const marketSnapshot = activeAccountingMarketSnapshot();
  assertAccountingMarketClaim(input, marketSnapshot);
  const inputForCreation: BillInput = { ...input, ...marketSnapshot, locationId: input.locationId ?? getActiveLocationId() ?? undefined };
  const validated = parseOrThrow(billCreationSchema, inputForCreation) as BillInput;
  validateBillCreationBusinessRules(validated);
  const billLocationId = validated.locationId ?? getActiveLocationId() ?? "primary";
  const productsForApproval = await loadBillProducts(validated.items);
  const sensitiveActions = deriveLocalSensitiveBillActions(inputForCreation, productsForApproval);
  const batchTrackedProductIds = [...new Set(validated.items
    .map((item) => item.productId)
    .filter((id): id is string => Boolean(id && productsForApproval.get(id)?.batchTrackingEnabled)))];
  validated.sensitiveActions = sensitiveActions;
  validated.ownerPin = inputForCreation.ownerPin;
  validated.reason = inputForCreation.reason;
  inputForCreation.sensitiveActions = sensitiveActions;
  validateSensitiveBillApproval(inputForCreation, sensitiveActions);

  // Hard guard: a bill that references a demo product/customer would 404 on the server
  // ("Product not found: demo_product_…") and stick in CONFLICT forever. The UI also filters
  // demo products out of billing — this is the belt-and-braces backstop.
  const hasDemoRef =
    (typeof validated.customerId === "string" && validated.customerId.startsWith("demo_")) ||
    (validated.items ?? []).some((item) => typeof item.productId === "string" && item.productId.startsWith("demo_"));
  if (hasDemoRef) {
    const err = new Error("Sample products are for preview only. Add your own product before billing, or tap “Clear & start fresh”.");
    (err as Error & { code?: string }).code = "DEMO_PRODUCT_NOT_SELLABLE";
    throw err;
  }
  if (sensitiveActions.length > 0) await assertOwnerPinBeforeLocalChange(inputForCreation.ownerPin ?? "");

  // The open bill owns its identity, not each click of Save. Check and commit
  // under the same IndexedDB write transaction, including across browser tabs.
  const clientBillId = input.clientBillId?.trim();
  const checkoutFingerprint = JSON.stringify({ ...validated, countryCode: undefined, currencyCode: undefined, accountingTimeZone: undefined, taxRegime: undefined, ownerPin: undefined, reason: undefined, sensitiveActions: undefined });
  return async (tx: OfflineWriteTransaction, exchange?: ExchangeRefund) => {
    if (clientBillId) {
      // Through the v7 indexes: this check used to read the device's entire bill
      // history, which is never pruned, inside the write transaction of every Save.
      type Row = Bill & Record<string, unknown>;
      const [byCamel, bySnake] = await Promise.all([
        offlineDB.getWhere<Row>("bills", "clientBillId", [clientBillId]),
        offlineDB.getWhere<Row>("bills", "client_bill_id", [clientBillId]),
      ]);
      const direct = [...new Map([...byCamel, ...bySnake].map((bill) => [bill.id, bill])).values()]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const survivors = new Map((await offlineDB.getMany<Row>("bills", direct.map((bill) => bill.merged_into_id as string | undefined)))
        .map((row) => [row.id, row]));
      const matches = direct.map((bill) => survivors.get(bill.merged_into_id as string) ?? bill);
      const existing = matches.find((bill) => isSyncedBillRecord(bill) && !bill.merged_into_id) ?? matches[0];
      if (existing) {
        if (exchange) throw new Error("Replacement already recorded. Check the saved receipt.");
        assertAccountingMarketClaim(marketSnapshot, accountingMarketSnapshot(existing));
        if (existing.status === "cancelled" || existing.deletedAt || (existing.deleted_at && !existing.merged_into_id)) {
          throw new Error("This receipt was cancelled or removed. Start a new bill instead of reusing it.");
        }
        if (existing.checkoutFingerprint && existing.checkoutFingerprint !== checkoutFingerprint) {
          throw new Error("This bill was already saved with different details. Open the saved receipt, or start a new bill.");
        }
        return { bill: withBillAliases(existing), publish: (): void => undefined };
      }
    }
    const cachedSellableBatches = new Map<string, SellableBatch[] | undefined>(await Promise.all(
      batchTrackedProductIds.map(async (productId) => [
        productId,
        await loadPersistedCachedSellableBatches(productId, billLocationId),
      ] as const),
    ));
    return persistLocalBill(tx, validated, inputForCreation, sensitiveActions, clientBillId, checkoutFingerprint, cachedSellableBatches, exchange);
  };
}

async function persistLocalBill(
  tx: OfflineWriteTransaction,
  validated: BillInput,
  inputForCreation: BillInput,
  sensitiveActions: SensitiveBillAction[],
  requestedClientBillId: string | undefined,
  checkoutFingerprint: string,
  cachedSellableBatches: Map<string, SellableBatch[] | undefined>,
  exchange?: ExchangeRefund,
): Promise<{ bill: Bill; publish: () => void | Promise<void> }> {
  const productsById = await loadBillProducts(validated.items);
  // Returning one size and selling another can touch the same product.
  // Start the sale from the refund's staged quantities, before cache publication.
  exchange?.products.forEach((product, id) => productsById.set(id, product));
  const billId = createLocalId("bill");
  const clientBillId = requestedClientBillId ?? billId;
  const scope = getOfflineScope();
  const idempotencyKey = `create-bill:${scope.tenant_id}:${scope.store_id}:${scope.device_id}:${clientBillId}`;
  const creditAmount = getCreditAmount(validated.payments);
  const customerPreparation = await prepareCustomerForCreditBill({ ...validated, payments: [...validated.payments] }, creditAmount);
  const billData = customerPreparation.billData;
  const now = exchange?.outbox.client_created_at ?? new Date().toISOString();
  const calculatedAmounts = calculateBillAmounts(billData);
  const total = roundMoney(readNumber(billData.actualAmount, calculatedAmounts.total));
  const paid = roundMoney(readNumber(billData.buyerPaidAmount, billData.payments
    .filter((payment) => payment.mode !== BillPaymentMode.credit)
    .reduce((sum, payment) => sum + readNumber(payment.amount, 0), 0)));
  const billItems = buildBillItems(billId, billData.items, calculatedAmounts.gstMode, calculatedAmounts.discount);
  const billPayments = buildPayments(billId, billData.customerId, billData.payments).map((payment) => ({ ...payment, ...accountingMarketSnapshot(billData) }));
  const saleMovements = buildSaleMovements(billId, billData.items, productsById);
  const updatedProducts = buildStockProjection(billData.items, productsById);
  // Carry the durable clientPaymentId into the sync payload so the server stores + echoes it.
  // That lets sync reconciliation match a payment to its own server echo by identity instead of
  // a fuzzy amount/time guess (which could collapse two distinct same-amount tenders).
  const tenderSources = billData.payments.filter((payment) => payment.mode !== BillPaymentMode.credit);
  const tenderPayments = billPayments.map((payment, index) => ({
    ...accountingMarketSnapshot(payment),
    mode: payment.mode,
    amount: payment.amount,
    clientPaymentId: payment.id,
    client_payment_id: payment.id,
    idempotencyKey: payment.idempotencyKey,
    idempotency_key: payment.idempotency_key,
    ...(tenderSources[index]?.retailPaymentIntentId ? { retailPaymentIntentId: tenderSources[index].retailPaymentIntentId } : {}),
  }));
  const creditPayments = billData.payments.filter((payment) => payment.mode === BillPaymentMode.credit);
  const dueAmount = roundMoney(Math.max(0, total - paid));
  const localBillNo = localBillNoForType(billData.billType, billId);
  const bill = makeLocalEntity(withBillAliases({
    ...accountingMarketSnapshot(billData),
    id: billId,
    billNo: localBillNo,
    billNumber: localBillNo,
    billType: billData.billType,
    locationId: billData.locationId ?? null,
    status: "pending_sync",
    isSynced: false,
    is_synced: false,
    clientBillId,
    client_bill_id: clientBillId,
    checkoutFingerprint,
    localBillId: billId,
    local_bill_id: billId,
    idempotencyKey,
    idempotency_key: idempotencyKey,
    customerId: billData.customerId ?? null,
    customerName: billData.customerName ?? "Walk-in",
    customerMobile: billData.customerMobile ?? null,
    buyerGstin: billData.buyerGstin ?? null,
    buyerStateCode: billData.buyerStateCode ?? null,
    buyerAddress: billData.buyerAddress ?? null,
    // Keep the same accounting fields before and after sync. Subtotal is the
    // sum after line discounts but before invoice discount/GST; payableBase is
    // the final pre-round-off amount and must not be stored in its place.
    subtotal: calculatedAmounts.subtotal,
    discount: calculatedAmounts.discount,
    discountReason: billData.discountReason ?? null,
    gst: calculatedAmounts.gst,
    gstMode: calculatedAmounts.gstMode,
    grandTotal: total,
    totalAmount: total,
    netAmount: total,
    paidAmount: paid,
    buyerPaidAmount: paid,
    creditAmount,
    businessDate: now,
    business_date: now,
    createdAt: now,
    items: billData.items,
    payments: billData.payments,
  }), "bill", "pending_sync");

  const ledgerEntry = creditAmount > 0 && billData.customerId
    ? buildLedgerEntry(billId, billData.customerId, creditAmount, bill, roundMoney(customerPreparation.previousCustomerBalance + creditAmount))
    : null;

  const billCreatedAuditLog = buildAuditLogRow({
    action: "bill_created",
    entityType: "bill",
    entityId: billId,
    entityLabel: bill.billNumber ?? bill.billNo,
    newValue: bill,
    ownerPinProvided: sensitiveActions.length > 0,
    reason: sensitiveActions.length > 0 ? inputForCreation.reason : undefined,
    summary: `Bill ${bill.billNumber ?? bill.billNo} created for ₹${total.toLocaleString("en-IN")}`,
  });
  const auditLogs = [billCreatedAuditLog, ...buildSensitiveBillAuditLogs(bill, inputForCreation, sensitiveActions)];

  const creditLedgerPayload = ledgerEntry
    ? {
        localLedgerEntryId: ledgerEntry.id,
        local_ledger_entry_id: ledgerEntry.id,
        localLedgerId: ledgerEntry.id,
        local_ledger_id: ledgerEntry.id,
        ledgerEntryId: ledgerEntry.id,
        ledger_entry_id: ledgerEntry.id,
        customerId: billData.customerId,
        customer_id: billData.customerId,
        localCustomerId: billData.customerId,
        local_customer_id: billData.customerId,
        billId,
        bill_id: billId,
        localBillId: billId,
        local_bill_id: billId,
        type: "BILL",
        sourceType: "bill",
        source_type: "bill",
        sourceId: billId,
        source_id: billId,
        amount: creditAmount,
        balanceAfter: ledgerEntry.balance_after,
        balance_after: ledgerEntry.balance_after,
        note: ledgerEntry.note,
        entryAt: ledgerEntry.entry_at,
        entry_at: ledgerEntry.entry_at,
      }
    : null;

  const billOutbox = buildOutboxOperation({
    entity_type: "bill",
    entity_id: billId,
    operation_type: "CREATE_BILL",
    client_created_at: now,
    idempotency_key: idempotencyKey,
    payload: {
      ...billData,
      ownerPin: sensitiveActions.length > 0 ? inputForCreation.ownerPin : undefined,
      reason: sensitiveActions.length > 0 ? inputForCreation.reason : undefined,
      sensitiveActions,
      ownerPinProvided: sensitiveActions.length > 0,
      allowNegativeStock: true,
      allowStockShortfall: true,
      // Send only real tender payments as backend payment rows. Credit/udhar is
      // represented separately as debt; otherwise some backends treat udhar as
      // collected cash and mark the bill fully paid after sync.
      payments: tenderPayments,
      tenderPayments,
      tender_payments: tenderPayments,
      paymentBreakdown: tenderPayments,
      payment_breakdown: tenderPayments,
      creditPayments,
      credit_payments: creditPayments,
      customerSnapshot: billData.customerId ? {
        localCustomerId: billData.customerId,
        customerId: billData.customerId,
        name: billData.customerName ?? "Walk-in",
        mobile: billData.customerMobile ?? null,
      } : null,
      customer_snapshot: billData.customerId ? {
        local_customer_id: billData.customerId,
        customer_id: billData.customerId,
        name: billData.customerName ?? "Walk-in",
        mobile: billData.customerMobile ?? null,
      } : null,
      paidAmount: paid,
      paid_amount: paid,
      buyerPaidAmount: paid,
      buyer_paid_amount: paid,
      creditAmount,
      credit_amount: creditAmount,
      dueAmount,
      due_amount: dueAmount,
      paymentStatus: creditAmount > 0 ? (paid > 0 ? "partial" : "credit") : "paid",
      payment_status: creditAmount > 0 ? (paid > 0 ? "partial" : "credit") : "paid",
      udharAmount: creditAmount,
      udhar_amount: creditAmount,
      outstandingAmount: dueAmount,
      outstanding_amount: dueAmount,
      transactionAt: now,
      transaction_at: now,
      businessDate: now,
      business_date: now,
      customerUdharAfter: creditLedgerPayload?.balanceAfter ?? null,
      customer_udhar_after: creditLedgerPayload?.balance_after ?? null,
      ledgerEntries: creditLedgerPayload ? [creditLedgerPayload] : [],
      customerLedgerEntries: creditLedgerPayload ? [creditLedgerPayload] : [],
      udharLedgerEntries: creditLedgerPayload ? [creditLedgerPayload] : [],
      local_ledger_entries: creditLedgerPayload ? [creditLedgerPayload] : [],
      creditLedgerHandledInPayload: creditAmount > 0,
      credit_ledger_handled_in_payload: creditAmount > 0,
      localBillId: billId,
      local_bill_id: billId,
      clientBillId,
      client_bill_id: clientBillId,
      idempotencyKey,
      idempotency_key: idempotencyKey,
      local_items: billItems.map((item) => ({
        local_item_id: item.id,
        product_id: item.product_id ?? item.productId ?? null,
        name: item.name,
      })),
      local_payments: billPayments.map((payment) => ({
        id: payment.id,
        local_payment_id: payment.id,
        localPaymentId: payment.id,
        client_payment_id: payment.id,
        clientPaymentId: payment.id,
        idempotency_key: payment.idempotency_key,
        idempotencyKey: payment.idempotencyKey,
        bill_id: billId,
        billId,
        local_bill_id: billId,
        localBillId: billId,
        customer_id: payment.customer_id ?? payment.customerId ?? null,
        customerId: payment.customerId ?? payment.customer_id ?? null,
        mode: payment.mode,
        amount: payment.amount,
        paid_at: payment.paid_at ?? payment.paidAt,
        paidAt: payment.paidAt ?? payment.paid_at,
      })),
    },
  });

  const auditOutboxes = auditLogs.map((row) => buildOutboxOperation(buildAuditLogOutboxInput(row)));
  const nextBillsCache = nextCachedList<Bill>(BILL_CACHE_KEY, bill, 500);
  if (exchange) {
    nextBillsCache.splice(1, 0, exchange.bill);
    nextBillsCache.splice(500);
  }
  const nextCustomersCache = customerPreparation.customerCacheItem
    ? nextCachedList<Customer>(CUSTOMER_CACHE_KEY, customerPreparation.customerCacheItem, 1000)
    : null;
  const nextLedgerCache = ledgerEntry
    ? nextCachedList<Record<string, unknown> & { id: string }>("customer_ledger", ledgerEntry, 1500)
    : null;
  const projectedSellableBatches = new Map<string, SellableBatch[]>();
  for (const item of billData.items) {
    if (!item.productId || !cachedSellableBatches.has(item.productId)) continue;
    const current = projectedSellableBatches.has(item.productId)
      ? projectedSellableBatches.get(item.productId)
      : cachedSellableBatches.get(item.productId);
    const projected = projectCachedSellableBatches(current, {
      productId: item.productId,
      movementType: "sale",
      quantityBaseQty: billItemBaseQuantity(item, productsById.get(item.productId)),
      locationId: billData.locationId,
      inventoryLotId: item.inventoryLotId,
    });
    if (projected !== undefined) projectedSellableBatches.set(item.productId, projected);
  }
  const cacheExpiresAt = Date.now() + BILL_CREATION_CACHE_EXPIRES_MS;

  if (customerPreparation.customerToPut) await tx.put("customers", customerPreparation.customerToPut);
  await tx.put("bills", bill);
  await tx.putMany("bill_items", billItems);
  await tx.putMany("payments", billPayments);
  await tx.putMany("inventory_movements", saleMovements);
  await tx.putMany("products", updatedProducts);
  if (ledgerEntry) await tx.put("customer_ledger", ledgerEntry);
  await tx.putMany("local_audit_logs", auditLogs);
  if (customerPreparation.customerCreateOutbox) await tx.enqueueOutboxOperation(customerPreparation.customerCreateOutbox);
  for (const auditOutbox of auditOutboxes) await tx.enqueueOutboxOperation(auditOutbox);
  if (exchange) {
    // One queue entry, including both receipt identities. Older servers cannot
    // mistake this event for a standalone return.
    await tx.enqueueOutboxOperation(buildOutboxOperation({
      entity_type: "bill",
      entity_id: exchange.bill.id,
      operation_type: "CREATE_EXCHANGE",
      client_created_at: now,
      idempotency_key: exchange.outbox.idempotency_key,
      payload: {
        ...exchange.outbox.payload,
        locationId: billData.locationId,
        refundAmount: Math.abs(Number(exchange.bill.grandTotal)),
        replacement: {
          localBillId: billId, clientBillId, idempotencyKey,
          items: billData.items, payments: tenderPayments,
        },
      },
    }));
  } else {
    await tx.enqueueOutboxOperation(billOutbox);
  }
  await tx.setSetting(`cache:${BILL_CACHE_KEY}`, nextBillsCache, cacheExpiresAt);
  if (nextCustomersCache) await tx.setSetting(`cache:${CUSTOMER_CACHE_KEY}`, nextCustomersCache, cacheExpiresAt);
  if (nextLedgerCache) await tx.setSetting("cache:customer_ledger", nextLedgerCache, cacheExpiresAt);
  for (const [productId, batches] of projectedSellableBatches) {
    const key = INVENTORY_LOT_CACHE_KEYS.sellable(productId, billData.locationId ?? "primary");
    await tx.setSetting(`cache:${key}`, batches, cacheExpiresAt);
  }
  return {
    bill,
    publish: () => {
      writeInstantMemoryCache(BILL_CACHE_KEY, nextBillsCache, BILL_CREATION_CACHE_DAYS);
      if (nextCustomersCache) writeInstantMemoryCache(CUSTOMER_CACHE_KEY, nextCustomersCache, BILL_CREATION_CACHE_DAYS);
      if (nextLedgerCache) writeInstantMemoryCache("customer_ledger", nextLedgerCache, BILL_CREATION_CACHE_DAYS);
      updatedProducts.forEach((product) => {
        upsertCachedListItem<Product>(PRODUCT_CACHE_KEY, product, 1000);
        upsertCachedListItem<Product & Record<string, unknown>>(INVENTORY_CACHE_KEY, product, 1000);
      });
      for (const [productId, batches] of projectedSellableBatches) {
        const key = INVENTORY_LOT_CACHE_KEYS.sellable(productId, billData.locationId ?? "primary");
        writeInstantMemoryCache(key, batches, BILL_CREATION_CACHE_DAYS);
        emitLocalDataChanged({ type: "inventory_lot", productId, action: "cache-updated" });
      }
      emitLocalDataChanged({ type: "bill", id: billId, action: "created" });
      updatedProducts.forEach((product) => emitLocalDataChanged({ type: "product", id: product.id, action: "stock-updated" }));
      if (ledgerEntry) emitLocalDataChanged({ type: "ledger", id: ledgerEntry.id, customerId: billData.customerId, action: "appended" });
    },
  };
}
