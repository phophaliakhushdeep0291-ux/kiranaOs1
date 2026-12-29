import { recordedUnit, selectedUnit } from "@/features/core/products/selected-unit";
import { accountingMarketSnapshot, activeAccountingMarketSnapshot, assertAccountingMarketClaim, type AccountingMarketFields } from "@/lib/accounting-market";
import { gstLineAmounts, type GstMode } from "@/lib/gst";
import { offlineDB, type OfflineWriteTransaction } from "@/lib/offline/db";
import { getOfflineScope } from "@/lib/offline/context";
import {
  createLocalId,
  emitLocalDataChanged,
  readInstantCache,
  upsertCachedListItem,
} from "@/lib/offline/instant-cache";
import { buildOutboxOperation } from "@/features/core/sync/outbox";
import { makeLocalEntity, readNumber, roundMoney } from "@/lib/offline/actions/utils";
import { normaliseLocalCustomer } from "@/features/core/customers/local-actions";
import { buildAuditLogOutboxInput, buildAuditLogRow } from "@/features/core/audit-logs/local-actions";
import { buildReturnLineBalances, consumeReturnLine, linkedReturnRefundTotal, remainingReturnQuantity } from "@/features/core/returns/return-math";
import { withCustomerFinancialLock } from "@/features/core/ledger/customer-financial-lock";
import { hasStockShortfall, productTracksStock } from "@/features/core/inventory/stock-display";
import { assertOwnerPinBeforeLocalChange } from "@/features/core/settings/owner-pin-check";
import { toInventoryBaseQty } from "@/features/core/inventory/calculations";
import { dedupeBillItemsForDisplay, dedupeBillsForDisplay } from "@/features/core/sync/bill-reconciliation";
import type { Bill, Customer, Product } from "@/types/api";

const BILL_CACHE_KEY = "bills";
const CUSTOMER_CACHE_KEY = "customers";

export type RefundMode = "cash" | "upi" | "bank" | "udhar";

export interface SaleReturnItemInput {
  originalBillItemId?: string;
  productId?: string;
  sellingUnitId?: string;
  sellingUnitCode?: string;
  sellingUnitLabel?: string;
  conversionToBase?: number;
  name: string;
  quantity: number;
  enteredUnit: string;
  ratePerRateUnit: number;
  gstRate?: number;
  hsn?: string;
  lineDiscount?: number;
  damaged?: boolean;
}

export interface SaleReturnInput extends AccountingMarketFields {
  items: SaleReturnItemInput[];
  refundMode: RefundMode;
  gstMode?: "inclusive" | "exclusive" | "none";
  customerId?: string;
  customerName?: string;
  customerMobile?: string;
  originalBillId?: string;
  ownerPin: string;
  reason?: string;
}

const RETURN_TRANSACTION_TABLES = [
  "bills",
  "bill_items",
  "payments",
  "customer_ledger",
  "inventory_movements",
  "products",
  "customers",
  "local_audit_logs",
  "sync_outbox",
];



/**
 * Records a sales return locally-first. A return is a Bill with billType
 * "sales_return" and NEGATIVE amounts (so every report that sums bills reverses
 * the original sale). Resellable items are restocked via an inventory movement;
 * damaged items become a damage write-off. The refund goes out as a negative
 * payment row (cash/upi) or reduces the customer's udhar ledger. The full request
 * is queued as a CREATE_SALE_RETURN outbox op; the server recomputes authoritative
 * money/stock on sync. Owner PIN is required (re-verified server-side).
 */
export async function createSaleReturnLocalFirst(input: SaleReturnInput): Promise<Bill> {
  // The refund leaves the drawer the moment this says "recorded".
  await assertOwnerPinBeforeLocalChange(input.ownerPin);
  if (input.refundMode === "udhar" && input.customerId) {
    return withCustomerFinancialLock(input.customerId, () => createSaleReturnLocalUnlocked(input));
  }
  return createSaleReturnLocalUnlocked(input);
}

async function createSaleReturnLocalUnlocked(input: SaleReturnInput): Promise<Bill> {
  const prepared = await prepareSaleReturn(input);
  await offlineDB.transaction(RETURN_TRANSACTION_TABLES, prepared.write);
  prepared.publish();
  return prepared.bill;
}

export async function prepareSaleReturn(input: SaleReturnInput, exchangeId?: string) {
  // Persisted quantities win over an older in-memory snapshot after navigation.
  // Only the returned lines' products are read, not the whole catalogue.
  const productsById = new Map([
    ...readInstantCache<Product[]>("products", []),
    ...await offlineDB.getMany<Product>("products", (input.items ?? []).map((item) => item.productId)),
  ].map((product) => [product.id, product]));
  const findCachedProduct = (id: string | undefined) => id ? productsById.get(id) : undefined;
  const items = (input.items ?? [])
    .filter((item) => readNumber(item.quantity, 0) > 0)
    // enteredUnit is mandatory server-side (toBaseQty). A quick/standalone return may omit it,
    // so always resolve a real unit from the product before it reaches the sync payload.
    .map((item) => {
      const product = findCachedProduct(item.productId);
      if (!input.originalBillId) selectedUnit(product, item);
      const enteredUnit = (typeof item.enteredUnit === "string" && item.enteredUnit.trim())
        || product?.rateUnit || product?.displayUnit || "piece";
      return { ...item, enteredUnit };
    });
  if (items.length === 0) throw new Error("Add at least one item to return");

  const refundMode: RefundMode = ["cash", "upi", "bank", "udhar"].includes(input.refundMode) ? input.refundMode : "cash";
  if (!/^\d{4}$/.test(String(input.ownerPin ?? ""))) {
    const err = new Error("Owner PIN (4 digits) is required to process a return");
    (err as Error & { code?: string }).code = "OWNER_PIN_REQUIRED";
    throw err;
  }
  if (refundMode === "udhar" && !input.customerId) {
    throw new Error("Select a customer to refund a return to udhar");
  }

  const [storedBills, storedBillItems] = input.originalBillId
    ? await Promise.all([
        offlineDB.getAll<Bill & Record<string, unknown>>("bills").catch(() => []),
        offlineDB.getAll<Record<string, unknown>>("bill_items").catch(() => []),
      ])
    : [[], []];
  const reconciledBills = dedupeBillsForDisplay(storedBills, { includeUserDeleted: true });
  const originalBill = input.originalBillId
    ? reconciledBills.find((row) => row.id === input.originalBillId || row.local_id === input.originalBillId || row.server_id === input.originalBillId)
    : undefined;
  const shopMarket = activeAccountingMarketSnapshot();
  const marketSnapshot = originalBill ? accountingMarketSnapshot(originalBill) : shopMarket;
  assertAccountingMarketClaim(marketSnapshot, shopMarket);
  assertAccountingMarketClaim(input, marketSnapshot);
  const gstMode = originalBill?.billType === "estimate" ? "none" : originalBill?.gstMode ?? input.gstMode ?? "inclusive";
  const recordIds = (record: Record<string, unknown>) => new Set([
    record.id, record.local_id, record.localId, record.server_id, record.serverId,
    record.localBillId, record.local_bill_id, record.clientBillId, record.client_bill_id,
  ].map((value) => String(value ?? "")).filter(Boolean));
  const originalIds = originalBill ? recordIds(originalBill) : new Set<string>();
  const originalRows = originalBill
    ? dedupeBillItemsForDisplay(storedBillItems.filter((row) => originalIds.has(String(row.billId ?? row.bill_id ?? row.localBillId ?? row.local_bill_id ?? ""))), Math.abs(readNumber(originalBill?.subtotal, 0)))
    : [];
  const activePreviousReturns = originalBill
    ? reconciledBills.filter((row) => {
        const returnOf = String(row.returnOfBillId ?? row.return_of_bill_id ?? "");
        return originalIds.has(returnOf)
          && String(row.billType ?? row.bill_type ?? "") === "sales_return"
          && String(row.status ?? "").toLowerCase() !== "cancelled";
      })
    : [];
  const returnBalances = originalBill && originalRows.length > 0
    ? buildReturnLineBalances({
        lines: originalRows.map((row) => {
          const quantity = Math.abs(readNumber(row.quantity, 0));
          const product = findCachedProduct(String(row.productId ?? row.product_id ?? "") || undefined);
          return {
            id: String(row.id),
            quantity,
            lineTotal: Math.abs(readNumber(row.lineTotal ?? row.line_total ?? row.line_subtotal, 0)),
            lineDiscount: Math.abs(readNumber(row.lineDiscount ?? row.line_discount, 0)),
            lineCost: Math.abs(readNumber(row.lineCost ?? row.line_cost, quantity * readNumber(product?.costPerRateUnit, 0))),
            gstRate: readNumber(row.gstRate ?? row.gst_rate ?? product?.gstRate, 0),
          };
        }),
        discount: Math.abs(readNumber(originalBill.discount, 0)),
        gst: Math.abs(readNumber(originalBill.gst, 0)),
        gstMode,
        previousReturns: activePreviousReturns.map((returnBill) => {
          const returnIds = recordIds(returnBill);
          return {
            gst: Math.abs(readNumber(returnBill.gst, 0)),
            gstMode: (returnBill.gstMode ?? returnBill.gst_mode ?? gstMode) as "inclusive" | "exclusive" | "none",
            items: dedupeBillItemsForDisplay(storedBillItems
              .filter((row) => returnIds.has(String(row.billId ?? row.bill_id ?? row.localBillId ?? row.local_bill_id ?? ""))), Math.abs(readNumber(returnBill.subtotal, 0)))
              .map((row) => ({
                originalBillItemId: String(row.originalBillItemId ?? row.original_bill_item_id ?? "") || null,
                quantity: Math.abs(readNumber(row.quantity, 0)),
                lineTotal: Math.abs(readNumber(row.lineTotal ?? row.line_total, 0)),
                lineDiscount: Math.abs(readNumber(row.lineDiscount ?? row.line_discount, 0)),
                lineCost: Math.abs(readNumber(row.lineCost ?? row.line_cost, 0)),
                gstRate: readNumber(row.gstRate ?? row.gst_rate, 0),
              })),
          };
        }),
      })
    : new Map();
  // "Cash-like" = an immediate tender refund (money goes back out now) vs. reducing udhar.
  const isCashLike = refundMode === "cash" || refundMode === "upi" || refundMode === "bank";
  const now = new Date().toISOString();
  const scope = getOfflineScope();
  const billId = exchangeId ? `bill_${exchangeId}` : createLocalId("bill");
  const idempotencyKey = `sale-return:${scope.tenant_id}:${scope.store_id}:${scope.device_id}:${billId}`;

  // ── Compute amounts (NEGATIVE — reverses the sale). Server recomputes authoritatively. ──
  let subtotal = 0;
  let totalGst = 0;
  let itemProfit = 0;
  const billItems = items.map((item) => {
    const product = findCachedProduct(item.productId);
    const qty = readNumber(item.quantity, 0);
    const rate = readNumber(item.ratePerRateUnit, 0);
    const gstRate = readNumber(item.gstRate ?? product?.gstRate, 0);
    const cost = readNumber((product as { costPerRateUnit?: number } | undefined)?.costPerRateUnit, 0);
    const linkedBalance = item.originalBillItemId ? returnBalances.get(item.originalBillItemId) : undefined;
    const linkedAmounts = linkedBalance ? consumeReturnLine(linkedBalance, qty) : null;
    const grossLineTotal = linkedAmounts?.gross ?? roundMoney(qty * rate);
    const lineDiscount = linkedAmounts?.lineDiscount
      ?? Math.min(Math.max(readNumber(item.lineDiscount, 0), 0), grossLineTotal);
    const lineTotal = linkedAmounts?.subtotal ?? roundMoney(grossLineTotal - lineDiscount);
    const lineCost = linkedAmounts?.cost ?? roundMoney(qty * cost);
    const lineGst = linkedAmounts?.gst ?? gstLineAmounts(lineTotal, gstRate, gstMode as GstMode).gst;
    const lineProfit = roundMoney(lineTotal - lineCost);
    subtotal = roundMoney(subtotal + lineTotal);
    totalGst = roundMoney(totalGst + lineGst);
    itemProfit = roundMoney(itemProfit + lineProfit);
    return makeLocalEntity({
      id: createLocalId("bill_item"),
      billId,
      bill_id: billId,
      productId: item.productId ?? null,
      product_id: item.productId ?? null,
      originalBillItemId: item.originalBillItemId ?? null,
      original_bill_item_id: item.originalBillItemId ?? null,
      sellingUnitId: item.sellingUnitId,
      sellingUnitCode: item.sellingUnitCode,
      sellingUnitLabel: item.sellingUnitLabel,
      conversionToBase: item.conversionToBase,
      name: item.name,
      quantity: -Math.abs(qty),
      enteredUnit: item.enteredUnit,
      entered_unit: item.enteredUnit,
      ratePerRateUnit: rate,
      rate_per_rate_unit: rate,
      gstRate,
      gst_rate: gstRate,
      hsn: item.hsn ?? product?.hsn ?? null,
      lineDiscount: -lineDiscount,
      line_discount: -lineDiscount,
      lineTotal: -lineTotal,
      line_total: -lineTotal,
      lineCost: -lineCost,
      line_cost: -lineCost,
      lineProfit: -lineProfit,
      line_profit: -lineProfit,
      lineGst: -lineGst,
      line_gst: -lineGst,
      damaged: item.damaged === true,
      createdAt: now,
    }, "bill_item", "pending_sync");
  });

  const itemTotal = gstMode === "exclusive" ? roundMoney(subtotal + totalGst) : subtotal;
  const remainingInvoiceTotal = originalBill && Number.isFinite(Number(originalBill.grandTotal))
    ? roundMoney(Math.abs(Number(originalBill.grandTotal)) - activePreviousReturns.reduce((sum, row) => roundMoney(sum + Math.abs(readNumber(row.grandTotal, 0))), 0))
    : undefined;
  const grandTotalMagnitude = linkedReturnRefundTotal(itemTotal, remainingInvoiceTotal,
    returnBalances.size > 0 && [...returnBalances.values()].every((balance) => remainingReturnQuantity(balance) === 0));
  const refundAmount = roundMoney(grandTotalMagnitude);

  // Resolve customer (for udhar refund) from cache; reduce local balance immediately.
  const storedCustomers = await offlineDB.getAll<Customer & Record<string, unknown>>("customers");
  const cachedCustomers = storedCustomers.map(normaliseLocalCustomer) as Array<Customer & Record<string, unknown>>;
  const existingCustomer = input.customerId
    ? cachedCustomers.find((c) => c.id === input.customerId || c.local_id === input.customerId || c.server_id === input.customerId)
    : undefined;

  if (refundMode === "udhar") {
    if (!existingCustomer) throw new Error("Customer is not available on this device. Refresh the customer list before returning to udhar.");
    const outstanding = roundMoney(Math.max(0, readNumber(existingCustomer.udharAmount ?? existingCustomer.totalUdhar, 0)));
    if (refundAmount > outstanding) {
      throw new Error(`Return ₹${refundAmount} exceeds the outstanding udhar ₹${outstanding}. Reduce the return amount or choose another refund method.`);
    }
  }

  const negativeBill = makeLocalEntity({
    ...marketSnapshot,
    id: billId,
    billNo: `RET-${billId.slice(-6).toUpperCase()}`,
    billNumber: `RET-${billId.slice(-6).toUpperCase()}`,
    billType: "sales_return",
    status: "pending_sync",
    isSynced: false,
    is_synced: false,
    clientBillId: billId,
    client_bill_id: billId,
    localBillId: billId,
    local_bill_id: billId,
    idempotencyKey,
    idempotency_key: idempotencyKey,
    returnOfBillId: input.originalBillId ?? null,
    customerId: input.customerId ?? existingCustomer?.id ?? null,
    customerName: input.customerName ?? existingCustomer?.name ?? "Walk-in",
    customerMobile: input.customerMobile ?? (existingCustomer?.mobile as string | undefined) ?? null,
    buyerGstin: originalBill?.buyerGstin ?? existingCustomer?.gstNumber ?? null,
    buyerStateCode: originalBill?.buyerStateCode ?? existingCustomer?.stateCode ?? null,
    buyerAddress: originalBill?.buyerAddress ?? existingCustomer?.address ?? null,
    subtotal: -subtotal,
    discount: 0,
    gst: -totalGst,
    gstMode,
    grandTotal: -grandTotalMagnitude,
    totalAmount: -grandTotalMagnitude,
    netAmount: -grandTotalMagnitude,
    grossProfit: -itemProfit,
    paidAmount: isCashLike ? -refundAmount : 0,
    buyerPaidAmount: isCashLike ? -refundAmount : 0,
    creditAmount: refundMode === "udhar" ? -refundAmount : 0,
    paymentMode: refundMode,
    refundMode,
    businessDate: now,
    business_date: now,
    createdAt: now,
  }, "bill", "pending_sync");

  // Refund payment row (cash/upi) — negative so cash collected nets down.
  const paymentRows = isCashLike
    ? [makeLocalEntity({
        ...marketSnapshot,
        id: createLocalId("payment"),
        billId,
        bill_id: billId,
        localBillId: billId,
        customerId: negativeBill.customerId,
        mode: refundMode,
        amount: -refundAmount,
        paidAt: now,
        paid_at: now,
        createdAt: now,
        status: "active",
      }, "payment", "pending_sync")]
    : [];

  // A movement alone does not change the product quantity used by billing.
  // Commit both projections with the refund so the next offline sale sees stock.
  const updatedProducts = new Map<string, Product & Record<string, unknown>>();
  const movements = items
    .filter((item) => item.productId && productTracksStock(findCachedProduct(item.productId)))
    .map((item) => {
      const qty = Math.abs(readNumber(item.quantity, 0));
      const damaged = item.damaged === true;
      const originalItem = originalRows.find((row) => row.id === item.originalBillItemId);
      const product = updatedProducts.get(item.productId!) ?? findCachedProduct(item.productId);
      const sellingUnitId = String(originalItem?.sellingUnitId ?? originalItem?.selling_unit_id ?? item.sellingUnitId ?? "");
      const sellingUnitCode = String(originalItem?.sellingUnitCode ?? originalItem?.selling_unit_code ?? item.sellingUnitCode ?? "");
      const sellingUnit = recordedUnit(product, { sellingUnitId, sellingUnitCode });
      const conversion = Number(originalItem?.conversionToBase ?? originalItem?.conversion_to_base ?? item.conversionToBase ?? sellingUnit?.conversionToBase);
      const baseUnit = product?.baseUnit ?? product?.stockUnit ?? product?.unit ?? product?.displayUnit ?? item.enteredUnit;
      const baseQty = conversion > 0 ? roundMoney(qty * conversion) : Math.abs(toInventoryBaseQty(qty, item.enteredUnit, baseUnit));
      const before = readNumber(product?.stockBaseQty ?? product?.stockQuantity, 0);
      const after = roundMoney(before + (damaged ? 0 : baseQty));
      if (product && !damaged) {
        const sellingUnits = product.packagingMode === "per_pack" && sellingUnit
            ? product.sellingUnits?.map((unit) => unit === sellingUnit ? { ...unit, onHandQty: roundMoney(readNumber(unit.onHandQty, 0) + qty) } : unit)
            : product.sellingUnits;
        const stockNeedsReview = hasStockShortfall({ ...product, stockBaseQty: after, sellingUnits });
        updatedProducts.set(product.id, {
          ...product,
          stockBaseQty: after,
          stockQuantity: after,
          sellingUnits,
          updatedAt: now,
          updated_at: now,
          // Same rule as billing and cancellation: once a return lifts stock out
          // of negative, the review flag the oversell raised no longer applies.
          stockNeedsReview,
          negativeStockWarning: stockNeedsReview ? (product as Product & { negativeStockWarning?: string }).negativeStockWarning : undefined,
        });
      }
      return makeLocalEntity({
        id: createLocalId(damaged ? "stock_damage" : "stock_return"),
        productId: item.productId,
        product_id: item.productId,
        type: damaged ? "damage" : "return",
        action: damaged ? "damage" : "return",
        quantityDelta: damaged ? 0 : baseQty,
        quantity_delta: damaged ? 0 : baseQty,
        stockBefore: before,
        stockAfter: after,
        unit: baseUnit,
        reference_type: "bill",
        reference_id: billId,
        billId,
        note: `Sale return ${negativeBill.billNo}${damaged ? " (damaged)" : ""}`,
        createdAt: now,
      }, "inventory_movement", "pending_sync");
    });

  // Udhar refund: reduce the customer's outstanding balance locally + ledger entry.
  let updatedCustomer: (Customer & Record<string, unknown>) | undefined;
  let udharLedgerEntry: (Record<string, unknown> & { id: string }) | undefined;
  if (refundMode === "udhar" && existingCustomer) {
    const previousBalance = readNumber(existingCustomer.udharAmount ?? existingCustomer.totalUdhar, 0);
    const nextBalance = roundMoney(Math.max(0, previousBalance - refundAmount));
    updatedCustomer = normaliseLocalCustomer({
      ...existingCustomer,
      udharAmount: nextBalance,
      totalUdhar: nextBalance,
      updatedAt: now,
    }) as Customer & Record<string, unknown>;
    updatedCustomer.udhar_amount = nextBalance;
    updatedCustomer.total_udhar = nextBalance;
    updatedCustomer.udharAmountPaise = Math.round(nextBalance * 100);
    updatedCustomer.updated_at = now;
    // This is a ledger projection, not an independent customer-profile edit.
    // The return owns the queued write; preserve real profile edits while
    // allowing the server balance to merge after the return is acknowledged.
    updatedCustomer.sync_status = String(existingCustomer.sync_status ?? "synced");
    updatedCustomer.balance_derived_from_local_ledger = true;
    const ledgerId = `ledger_${billId}_return`;
    udharLedgerEntry = makeLocalEntity({
      ...marketSnapshot,
      id: ledgerId,
      customerId: existingCustomer.id,
      customer_id: existingCustomer.id,
      type: "PAYMENT",
      source_type: "bill",
      source_id: billId,
      billId,
      bill_id: billId,
      amount: refundAmount,
      balance_after: nextBalance,
      mode: "return",
      paymentMode: "return",
      note: `Sale return refund: ${negativeBill.billNo}`,
      businessDate: now,
      business_date: now,
      entry_at: now,
      createdAt: now,
      created_at: now,
    }, "ledger_entry", "pending_sync") as unknown as Record<string, unknown> & { id: string };
  }

  const auditLog = buildAuditLogRow({
    action: "sale_return",
    entityType: "bill",
    entityId: billId,
    entityLabel: negativeBill.billNo,
    newValue: negativeBill,
    ownerPinProvided: true,
    reason: input.reason ?? `Sale return (${refundMode})`,
    summary: `Sale return ${negativeBill.billNo} for ₹${refundAmount.toLocaleString("en-IN")} (${refundMode})`,
  });

  const outbox = buildOutboxOperation({
    entity_type: "bill",
    entity_id: billId,
    operation_type: "CREATE_SALE_RETURN",
    client_created_at: now,
    idempotency_key: idempotencyKey,
    payload: {
      ...marketSnapshot,
      localBillId: billId,
      clientBillId: billId,
      idempotencyKey,
      // NOTE: do NOT put the device id in the payload — "device_…" matches a local-id
      // prefix and collectUnmappedLocalIds would treat it as an unresolved dependency
      // and block the push. The device id rides on the outbox event's device_id field.
      returnOfBillId: input.originalBillId ?? null,
      originalBillId: input.originalBillId ?? null,
      refundMode,
      gstMode,
      customerId: input.customerId ?? null,
      customerName: negativeBill.customerName,
      customerMobile: negativeBill.customerMobile,
      ownerPin: input.ownerPin,
      reason: input.reason ?? null,
      items: items.map((item) => ({
        originalBillItemId: item.originalBillItemId ?? null,
        productId: item.productId ?? null,
        localProductId: item.productId ?? null,
        sellingUnitId: item.sellingUnitId,
        sellingUnitCode: item.sellingUnitCode,
        sellingUnitLabel: item.sellingUnitLabel,
        conversionToBase: item.conversionToBase,
        name: item.name,
        quantity: Math.abs(readNumber(item.quantity, 0)),
        enteredUnit: item.enteredUnit,
        ratePerRateUnit: readNumber(item.ratePerRateUnit, 0),
        gstRate: readNumber(item.gstRate ?? findCachedProduct(item.productId)?.gstRate, 0),
        hsn: item.hsn ?? findCachedProduct(item.productId)?.hsn ?? null,
        lineDiscount: readNumber(item.lineDiscount, 0),
        damaged: item.damaged === true,
      })),
    },
  });

  const auditOutbox = buildOutboxOperation(buildAuditLogOutboxInput(auditLog));

  async function write(tx: OfflineWriteTransaction) {
    await tx.put("bills", negativeBill);
    await tx.putMany("bill_items", billItems);
    if (paymentRows.length) await tx.putMany("payments", paymentRows);
    if (movements.length) await tx.putMany("inventory_movements", movements);
    if (updatedProducts.size) await tx.putMany("products", [...updatedProducts.values()]);
    if (updatedCustomer) await tx.put("customers", updatedCustomer);
    if (udharLedgerEntry) await tx.put("customer_ledger", udharLedgerEntry);
    await tx.put("local_audit_logs", auditLog);
    await tx.enqueueOutboxOperation(auditOutbox);
    if (!exchangeId) await tx.enqueueOutboxOperation(outbox);
  }

  function publish() {
    upsertCachedListItem<Bill>(BILL_CACHE_KEY, negativeBill as unknown as Bill, 500);
    for (const product of updatedProducts.values()) {
      upsertCachedListItem<Product>("products", product, 1000);
      upsertCachedListItem<Product>("inventory", product, 1000);
    }
    if (updatedCustomer) upsertCachedListItem<Customer>(CUSTOMER_CACHE_KEY, updatedCustomer, 1000);
    if (udharLedgerEntry) upsertCachedListItem("customer_ledger", udharLedgerEntry, 1500);
    emitLocalDataChanged({ type: "bill", id: billId, action: "created" });
    if (udharLedgerEntry) emitLocalDataChanged({ type: "ledger", id: udharLedgerEntry.id, customerId: input.customerId, action: "appended" });
  }

  return { bill: negativeBill as unknown as Bill, products: updatedProducts, outbox, write, publish };
}
