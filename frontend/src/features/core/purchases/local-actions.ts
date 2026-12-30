import { roundMoney } from "@/lib/money";
import { mergeSupplierPaymentHistory, supplierPurchaseKeys } from "@/features/core/finance/services/supplier-payment-history";
import { filterRowsForCurrentScope, offlineDB } from "@/lib/offline/db";
import { emitLocalDataChanged } from "@/lib/offline/instant-cache";
import type { SupplierDueRow } from "@/features/core/finance/services/FinancialAggregationService";
import { movementBaseQty, ownsPurchaseStock, purchaseMoneyFields, withLocalPurchaseOverride } from "@/features/core/purchases/sync-guards";
import { buildOutboxOperation, createOutboxId } from "@/features/core/sync/outbox";
import { getOfflineScope } from "@/lib/offline/context";
import { toInventoryBaseQty } from "@/features/core/inventory/calculations";
import { purchaseMovementSize, purchaseMovementSizeQty, purchaseRowSize, purchaseSizesDiffer } from "@/features/core/purchases/purchase-size";
import { moveSizeStock } from "@/features/core/purchases/size-stock";
import { withPurchaseFinancialLock } from "@/features/core/purchases/purchase-financial-lock";
import { assertOwnerPinBeforeLocalChange } from "@/features/core/settings/owner-pin-check";
import type { Product } from "@/types/api";

type MutableRow = Record<string, unknown>;
type PurchaseTableName = "purchase_bills" | "inventory_movements";

interface PurchasePatchInput {
  supplierName: string;
  invoiceNumber: string;
  amount: number;
  paid: number;
  due: number;
  paymentMode: string;
  status: string;
  // Optional quantity correction (single-product purchases). In the unit the user entered, or
  // in pieces of the size that arrived when the product counts each size on its own.
  quantity?: number;
  enteredUnit?: string;
  reason?: string;
}

export interface PurchaseEditInput extends PurchasePatchInput {
  ownerPin: string;
}

function isRecord(value: unknown): value is MutableRow {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function readNumber(row: unknown, keys: string[], fallback = 0): number {
  if (!isRecord(row)) return fallback;
  for (const key of keys) {
    const value = Number(row[key]);
    if (Number.isFinite(value)) return value;
  }
  return fallback;
}



function isDeleted(row: MutableRow): boolean {
  const status = String(row.status ?? row.purchasePaymentStatus ?? row.purchase_payment_status ?? "").toLowerCase();
  return Boolean(row.deleted_at ?? row.deletedAt ?? row.merged_into_id ?? row.mergedIntoId) || status === "deleted";
}

function normalizeKey(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function purchaseAmount(row: MutableRow): number {
  return roundMoney(readNumber(row, ["billAmount", "bill_amount", "purchaseBillAmount", "purchase_bill_amount", "amount"]));
}

function purchasePaid(row: MutableRow): number {
  return roundMoney(readNumber(row, ["purchasePaidAmount", "purchase_paid_amount", "paidAmount", "paid_amount"]));
}

function purchaseDue(row: MutableRow): number {
  const explicit = readNumber(row, ["purchaseDueAmount", "purchase_due_amount", "dueAmount", "due_amount"], NaN);
  if (Number.isFinite(explicit)) return roundMoney(Math.max(0, explicit));
  return roundMoney(Math.max(0, purchaseAmount(row) - purchasePaid(row)));
}

function purchaseInvoice(row: MutableRow): string {
  return readString(row, [
    "invoiceNumber",
    "invoice_number",
    "purchaseBillNo",
    "purchase_bill_no",
    "supplierBillNo",
    "supplier_bill_no",
    "billNo",
    "bill_no",
  ], "-");
}

function rowDate(row: MutableRow): string {
  return readString(row, ["createdAt", "created_at", "billDate", "bill_date", "updatedAt", "updated_at"]);
}

function dateBucket(row: MutableRow, invoiceNumber: string): string {
  const raw = rowDate(row);
  if (!raw) return "no-date";
  const time = new Date(raw).getTime();
  if (!Number.isFinite(time)) return raw.slice(0, 16);
  if (invoiceNumber && invoiceNumber !== "-") return new Date(time).toISOString().slice(0, 10);
  return String(Math.floor(time / (15 * 60 * 1000)));
}

function businessKey(row: MutableRow): string {
  const invoiceNumber = purchaseInvoice(row);
  return [
    normalizeKey(readString(row, ["supplierId", "supplier_id"]) || readString(row, ["supplierName", "supplier_name"], "supplier")),
    normalizeKey(readString(row, ["productId", "product_id"], "product")),
    normalizeKey(invoiceNumber),
    purchaseAmount(row).toFixed(2),
    purchasePaid(row).toFixed(2),
    purchaseDue(row).toFixed(2),
    dateBucket(row, invoiceNumber),
  ].join("|");
}

function displayBusinessKey(row: SupplierDueRow): string {
  return [
    normalizeKey(row.supplierId || row.supplierName || "supplier"),
    "product",
    normalizeKey(row.invoiceNumber),
    roundMoney(row.amount).toFixed(2),
    roundMoney(row.paid).toFixed(2),
    roundMoney(row.due).toFixed(2),
    dateBucket({ created_at: row.date }, row.invoiceNumber),
  ].join("|");
}

function identityKeys(row: MutableRow): string[] {
  return [
    readString(row, ["id"]),
    readString(row, ["server_id", "serverId"]),
    readString(row, ["local_id", "localId"]),
    readString(row, ["purchaseHistoryId", "purchase_history_id"]),
    readString(row, ["purchaseBillId", "purchase_bill_id"]),
    readString(row, ["localPurchaseHistoryId", "local_purchase_history_id"]),
    readString(row, ["localPurchaseBillId", "local_purchase_bill_id"]),
  ].filter(Boolean);
}

const serverId = (row: MutableRow) => readString(row, ["server_id", "serverId"]);

/** The bill a stock movement was received against, when it names one. */
function receivedBillId(row: MutableRow): string {
  return readString(row, ["sourceType", "source_type"]) === "purchase" ? readString(row, ["sourceId", "source_id"]) : "";
}

async function getPurchaseRows() {
  const [purchaseBills, inventoryMovements] = await Promise.all([
    offlineDB.getAll<MutableRow>("purchase_bills").catch(() => []),
    offlineDB.getAll<MutableRow>("inventory_movements").catch(() => []),
  ]);
  return [
    ...filterRowsForCurrentScope(purchaseBills).map((row) => ({ tableName: "purchase_bills" as const, row })),
    ...filterRowsForCurrentScope(inventoryMovements)
      .filter((row) => String(row.action ?? row.type ?? "").toLowerCase() === "purchase")
      .map((row) => ({ tableName: "inventory_movements" as const, row })),
  ].filter(({ row }) => !isDeleted(row));
}

async function findMatchingPurchaseRows(displayRow: SupplierDueRow) {
  const rows = await getPurchaseRows();
  const sourceTable: PurchaseTableName = displayRow.source === "purchase_bill" ? "purchase_bills" : "inventory_movements";
  const target = rows.find(({ tableName, row }) =>
    tableName === sourceTable && identityKeys(row).includes(displayRow.id),
  );

  if (!target) {
    const fallbackKey = displayBusinessKey(displayRow);
    return rows.filter(({ row }) => {
      const ownKey = [
        normalizeKey(readString(row, ["supplierId", "supplier_id"]) || readString(row, ["supplierName", "supplier_name"], "supplier")),
        "product",
        normalizeKey(purchaseInvoice(row)),
        purchaseAmount(row).toFixed(2),
        purchasePaid(row).toFixed(2),
        purchaseDue(row).toFixed(2),
        dateBucket(row, purchaseInvoice(row)),
      ].join("|");
      return ownKey === fallbackKey;
    });
  }

  const targetIdentities = new Set([...identityKeys(target.row), receivedBillId(target.row)].filter(Boolean));
  const targetKey = businessKey(target.row);
  const isSame = (row: MutableRow) => [...identityKeys(row), receivedBillId(row)].some((key) => targetIdentities.has(key));
  // A row that only looks alike is a copy unless it is known to be another purchase:
  // one invoice can hold the same shirt in two sizes for the same amount, and an edit
  // to one must not reach the other. A bill does not carry its size, so its movement
  // speaks for it.
  const own = rows.filter(({ row }) => isSame(row));
  const isOther = ({ tableName, row }: (typeof rows)[number]) =>
    own.some((mine) => purchaseSizesDiffer(purchaseRowSize(mine.row), purchaseRowSize(row)))
    || (tableName === "purchase_bills" && Boolean(serverId(row))
      && own.some((mine) => mine.tableName === "purchase_bills" && Boolean(serverId(mine.row)) && serverId(mine.row) !== serverId(row)));
  return rows.filter((entry) => isSame(entry.row) || (businessKey(entry.row) === targetKey && !isOther(entry)));
}

function buildPurchaseSyncPayload(
  displayRow: SupplierDueRow,
  input: PurchasePatchInput & { ownerPin?: string },
  matches: Awaited<ReturnType<typeof findMatchingPurchaseRows>>,
  sizeFields: MutableRow = {},
) {
  const purchaseBill = matches.find((match) => match.tableName === "purchase_bills")?.row;
  const inventoryMovement = matches.find((match) => match.tableName === "inventory_movements")?.row;
  return {
    purchaseHistoryId: readString(purchaseBill, ["server_id", "serverId", "id", "purchaseHistoryId", "purchase_history_id"]),
    localPurchaseHistoryId: readString(purchaseBill, ["local_id", "localId", "id", "localPurchaseHistoryId", "local_purchase_history_id"]),
    purchaseBillId: readString(purchaseBill, ["server_id", "serverId", "id", "purchaseBillId", "purchase_bill_id"]),
    stockLedgerId: readString(inventoryMovement, ["server_id", "serverId", "stockLedgerId", "stock_ledger_id"]),
    localMovementId: readString(inventoryMovement, ["local_id", "localId", "id", "movementId", "movement_id"]),
    inventoryMovementId: readString(inventoryMovement, ["server_id", "serverId", "stockLedgerId", "stock_ledger_id"]),
    supplierId: displayRow.supplierId ?? readString(purchaseBill ?? inventoryMovement, ["supplierId", "supplier_id"]),
    supplierName: input.supplierName,
    invoiceNumber: input.invoiceNumber || null,
    billAmount: input.amount,
    purchasePaidAmount: input.paid,
    purchaseDueAmount: Math.max(0, input.amount - input.paid),
    purchasePaymentStatus: input.status,
    purchasePaymentMode: input.paid > 0 ? input.paymentMode : null,
    ...(input.ownerPin ? { ownerPin: input.ownerPin } : {}),
    reason: input.reason ?? "Owner-approved purchase correction",
    // Quantity correction: backend reconciles stock idempotently (SET ledger qty, move product
    // stock by the difference from the ledger's current value).
    ...(input.quantity != null && Number.isFinite(input.quantity)
      ? { quantity: input.quantity, enteredUnit: input.enteredUnit ?? (readString(purchaseBill ?? inventoryMovement, ["unit"]) || undefined) }
      : {}),
    ...sizeFields,
    match: {
      source: displayRow.source,
      displayId: displayRow.id,
      productId: readString(purchaseBill ?? inventoryMovement, ["productId", "product_id"]),
      supplierId: displayRow.supplierId ?? readString(purchaseBill ?? inventoryMovement, ["supplierId", "supplier_id"]),
      supplierName: displayRow.supplierName,
      invoiceNumber: displayRow.invoiceNumber === "-" ? "" : displayRow.invoiceNumber,
      billAmount: displayRow.amount,
      purchasePaidAmount: displayRow.paid,
      purchaseDueAmount: displayRow.due,
      date: displayRow.date,
    },
    affectedRows: matches.map((match) => ({
      tableName: match.tableName,
      id: readString(match.row, ["id"]),
      serverId: readString(match.row, ["server_id", "serverId"]),
      localId: readString(match.row, ["local_id", "localId"]),
    })),
  };
}

function withPurchasePatch(row: MutableRow, input: PurchasePatchInput, operationId: string): MutableRow {
  const now = new Date().toISOString();
  const amount = roundMoney(Math.max(0, input.amount));
  const paid = roundMoney(Math.max(0, Math.min(input.paid, amount)));
  const due = roundMoney(Math.max(0, amount - paid));
  const status = due <= 0 ? "paid" : paid > 0 ? "partial" : "due";
  const mode = paid > 0 ? input.paymentMode : null;
  const action = due <= 0 && paid >= amount ? "paid" : "updated";
  return withLocalPurchaseOverride({
    ...row,
    supplierName: input.supplierName,
    supplier_name: input.supplierName,
    invoiceNumber: input.invoiceNumber || undefined,
    invoice_number: input.invoiceNumber || undefined,
    purchaseBillNo: input.invoiceNumber || row.purchaseBillNo,
    purchase_bill_no: input.invoiceNumber || row.purchase_bill_no,
    supplierBillNo: input.invoiceNumber || row.supplierBillNo,
    supplier_bill_no: input.invoiceNumber || row.supplier_bill_no,
    ...purchaseMoneyFields(amount, paid, due, status),
    purchasePaymentMode: mode,
    purchase_payment_mode: mode,
    updatedAt: now,
    updated_at: now,
  }, action, row, operationId);
}

async function updatePurchaseLocalUnlocked(displayRow: SupplierDueRow, input: PurchaseEditInput) {
  if (!/^\d{4}$/.test(input.ownerPin.trim())) throw new Error("Enter the 4-digit owner PIN");
  const matches = await findMatchingPurchaseRows(displayRow);
  if (matches.length === 0) throw new Error("Purchase row not found in local records");

  // Optional quantity correction. Mirror locally what the backend reconciles idempotently:
  // restate the matched movement's quantity and move the product's stock by the delta. The server
  // is authoritative (reconciled via the UPDATE_PURCHASE_BILL payload), so the product row keeps
  // its sync_status and a later pull simply confirms the same value.
  let productPatch: MutableRow | null = null;
  let newBaseSigned: number | null = null;
  // What this till added to the product's stock itself, and when. A refusal takes it
  // back out, unless the product has changed since: then the server's count is in it.
  let stockMoved: MutableRow = {};
  // The same change counted in the size that arrived, where sizes are counted apart.
  let sizeFields: MutableRow = {};
  let sizeMoved: MutableRow = {};
  if (input.quantity != null && Number.isFinite(input.quantity)) {
    const movementMatch = matches.find((match) => match.tableName === "inventory_movements");
    const productId = readString(movementMatch?.row, ["productId", "product_id"]);
    if (movementMatch && productId) {
      const products = await offlineDB.getAll<MutableRow>("products").catch(() => []);
      const product = products.find((p) =>
        readString(p, ["id"]) === productId || readString(p, ["server_id", "serverId"]) === productId);
      if (product) {
        const packagingMode = readString(product, ["packagingMode", "packaging_mode"], "pooled");
        const size = purchaseMovementSize(product as unknown as Product, movementMatch.row);
        if (packagingMode === "per_pack" && !size) {
          throw new Error("This purchase does not say which size arrived. Correct the size in Stock counts instead.");
        }
        const baseUnit = readString(product, ["baseUnit", "base_unit"]) || undefined;
        const enteredUnit = input.enteredUnit || readString(movementMatch.row, ["unit"]) || baseUnit || "piece";
        const signedRaw = movementBaseQty(movementMatch.row);
        const oldBase = Math.abs(signedRaw);
        const oldSizeQty = size ? purchaseMovementSizeQty(size, movementMatch.row) : 0;
        const newBase = size
          ? roundMoney(input.quantity * (oldSizeQty > 0 && oldBase > 0 ? oldBase / oldSizeQty : Number(size.conversionToBase) || 1))
          : toInventoryBaseQty(input.quantity, enteredUnit, baseUnit);
        const sizeDelta = size ? roundMoney(input.quantity - oldSizeQty) : 0;
        if (size) {
          sizeFields = { quantity: newBase, enteredUnit: baseUnit ?? "piece", sellingUnitId: size.id, sellingUnitCode: size.unitCode, sellingUnitQty: input.quantity };
          sizeMoved = { sellingUnitQty: input.quantity, selling_unit_qty: input.quantity };
        }
        const delta = roundMoney(newBase - oldBase);
        newBaseSigned = signedRaw < 0 ? -newBase : newBase;
        if (delta !== 0) {
          const now = new Date().toISOString();
          productPatch = {
            ...product,
            stockBaseQty: roundMoney(readNumber(product, ["stockBaseQty"]) + delta),
            ...(size ? { sellingUnits: moveSizeStock(product.sellingUnits, size.unitCode, sizeDelta) } : {}),
            updatedAt: now,
            updated_at: now,
          };
          const still = ownsPurchaseStock(movementMatch.row, product);
          const earlier = (key: string) => (still ? readNumber(movementMatch.row, [key]) : 0);
          stockMoved = {
            local_purchase_stock_at: now,
            local_purchase_stock_delta: roundMoney(earlier("local_purchase_stock_delta") + delta),
            ...(size ? { local_purchase_stock_size: size.unitCode, local_purchase_stock_size_delta: roundMoney(earlier("local_purchase_stock_size_delta") + sizeDelta) } : {}),
          };
        }
      }
    }
  }

  const outbox = buildOutboxOperation({
    entity_type: "purchase_history",
    entity_id: displayRow.id,
    operation_type: "UPDATE_PURCHASE_BILL",
    payload: buildPurchaseSyncPayload(displayRow, input, matches, sizeFields),
  });
  if (productPatch) {
    productPatch.local_purchase_stock_op = outbox.clientEventId;
    stockMoved.local_purchase_stock_op = outbox.clientEventId;
  }
  await offlineDB.transaction(["purchase_bills", "inventory_movements", "sync_outbox", "products"], async (tx) => {
    for (const match of matches) {
      let patched = withPurchasePatch(match.row, input, outbox.clientEventId);
      if (newBaseSigned != null && match.tableName === "inventory_movements") {
        patched = { ...patched, quantityDelta: newBaseSigned, quantity_delta: newBaseSigned, ...sizeMoved, ...stockMoved };
      }
      await tx.put(match.tableName, patched);
    }
    if (productPatch) await tx.put("products", productPatch);
    await tx.enqueueOutboxOperation(outbox);
  });
  emitLocalDataChanged({ type: "purchase", id: displayRow.id, action: "updated", count: matches.length });
  return { updated: matches.length };
}

export async function updatePurchaseLocal(displayRow: SupplierDueRow, input: PurchaseEditInput) {
  await assertOwnerPinBeforeLocalChange(input.ownerPin);
  return withPurchaseFinancialLock(displayRow.id, () => updatePurchaseLocalUnlocked(displayRow, input));
}

export async function markPurchasePaidLocal(displayRow: SupplierDueRow, paymentMode: string, ownerPin: string) {
  return updatePurchaseLocal(displayRow, {
    supplierName: displayRow.supplierName,
    invoiceNumber: displayRow.invoiceNumber === "-" ? "" : displayRow.invoiceNumber,
    amount: displayRow.amount,
    paid: displayRow.amount,
    due: 0,
    paymentMode,
    status: "paid",
    ownerPin,
  });
}

/**
 * Record a partial payment against an unpaid/partially-paid purchase. The shopkeeper can clear a
 * supplier due in small amounts over time — each payment bumps the cumulative paid and the same
 * idempotent UPDATE_PURCHASE_BILL sync path reconciles it on the server.
 */
async function recordPurchasePaymentLocalUnlocked(
  displayRow: SupplierDueRow,
  payment: { amount: number; mode: string; reference?: string },
) {
  const amount = roundMoney(Math.max(0, payment.amount));
  if (amount <= 0) throw new Error("Enter a payment amount greater than zero");
  const matches = await findMatchingPurchaseRows(displayRow);
  if (matches.length === 0) throw new Error("Purchase row not found in local records");
  const currentRow = matches.find((match) => match.tableName === "purchase_bills")?.row ?? matches[0].row;
  const currentAmount = purchaseAmount(currentRow);
  const currentPaid = purchasePaid(currentRow);
  const currentDue = purchaseDue(currentRow);
  if (currentDue <= 0) throw new Error("This purchase has no due left");
  if (amount > currentDue + 0.009) throw new Error(`Payment can't exceed the due amount (₹${currentDue.toLocaleString("en-IN")})`);
  const currentDisplay: SupplierDueRow = { ...displayRow, amount: currentAmount, paid: currentPaid, due: currentDue };
  const paid = roundMoney(Math.min(currentAmount, roundMoney(currentPaid + amount)));
  const remaining = roundMoney(Math.max(0, currentAmount - paid));
  const patch: PurchasePatchInput = {
    supplierName: currentDisplay.supplierName,
    invoiceNumber: currentDisplay.invoiceNumber === "-" ? "" : currentDisplay.invoiceNumber,
    amount: currentAmount,
    paid,
    due: remaining,
    paymentMode: currentDisplay.paymentMode,
    status: remaining <= 0 ? "paid" : "partial",
  };
  const paymentId = createOutboxId("supplier_payment");
  const now = new Date().toISOString();
  const scope = getOfflineScope();
  const locator = buildPurchaseSyncPayload(currentDisplay, patch, matches);
  const paymentRow: MutableRow = {
    id: paymentId,
    local_id: paymentId,
    purchase_history_id: locator.purchaseHistoryId ?? null,
    purchase_bill_id: locator.purchaseBillId ?? null,
    local_purchase_history_id: locator.localPurchaseHistoryId ?? displayRow.id,
    supplier_id: displayRow.supplierId ?? null,
    supplier_name: displayRow.supplierName,
    invoice_number: displayRow.invoiceNumber === "-" ? null : displayRow.invoiceNumber,
    amount,
    mode: payment.mode,
    reference: payment.reference?.trim() || null,
    kind: "supplier_payment",
    status: "active",
    paid_at: now,
    created_at: now,
    sync_status: "pending_sync",
    ...scope,
  };
  const outbox = buildOutboxOperation({
    entity_type: "payment",
    entity_id: paymentId,
    operation_type: "RECORD_SUPPLIER_PAYMENT",
    payload: { ...locator, paymentId, amount, mode: payment.mode, reference: payment.reference?.trim() || null, paidAt: now },
  });
  await offlineDB.transaction(["purchase_bills", "inventory_movements", "payments", "sync_outbox"], async (tx) => {
    for (const match of matches) await tx.put(match.tableName, withPurchasePatch(match.row, patch, outbox.clientEventId));
    await tx.put("payments", paymentRow);
    await tx.enqueueOutboxOperation(outbox);
  });
  emitLocalDataChanged({ type: "purchase", id: displayRow.id, action: "payment_recorded", count: matches.length });
  return { paymentId, paid, due: remaining };
}

export function recordPurchasePaymentLocal(
  displayRow: SupplierDueRow,
  payment: { amount: number; mode: string; reference?: string },
) {
  return withPurchaseFinancialLock(displayRow.id, () => recordPurchasePaymentLocalUnlocked(displayRow, payment));
}

export async function listSupplierPaymentsLocal(displayRow: SupplierDueRow) {
  const [storedPayments, storedPurchases] = await Promise.all([
    offlineDB.getAll<MutableRow>("payments"), offlineDB.getAll<MutableRow>("purchase_bills"),
  ]);
  const rows = mergeSupplierPaymentHistory(filterRowsForCurrentScope(storedPayments), filterRowsForCurrentScope(storedPurchases));
  const reversedIds = new Set(rows.map((row) => String(row.reverses_payment_id ?? "")).filter(Boolean));
  const purchaseKeys = new Set([displayRow.id, ...(displayRow.purchaseKeys ?? [])]);
  const invoice = normalizeKey(displayRow.invoiceNumber === "-" ? "" : displayRow.invoiceNumber);
  const supplier = normalizeKey(displayRow.supplierId || displayRow.supplierName);
  const matches = rows.filter((row) => {
    if (String(row.kind ?? "") !== "supplier_payment") return false;
    if (Number(row.amount) <= 0) return false;
    if (supplierPurchaseKeys(row).some((key) => purchaseKeys.has(key))) return true;
    const rowInvoice = normalizeKey(row.invoice_number ?? row.invoiceNumber);
    const rowSupplier = normalizeKey(row.supplier_id ?? row.supplierId ?? row.supplier_name ?? row.supplierName);
    return Boolean(invoice && rowInvoice === invoice && supplier && rowSupplier === supplier);
  });
  const unique = new Map<string, MutableRow>();
  for (const row of matches) {
    const key = readString(row, ["local_id", "localId", "id"]);
    const current = unique.get(key);
    if (!current || (String(row.sync_status) === "synced" && String(current.sync_status) !== "synced")) unique.set(key, row);
  }
  return [...unique.values()].map((row) => [row.id, row.local_id, row.server_id].some((id) => reversedIds.has(String(id)))
    ? { ...row, status: "reversed" } : row)
    .sort((a, b) => String(b.paid_at ?? b.created_at).localeCompare(String(a.paid_at ?? a.created_at)));
}

async function reverseSupplierPaymentLocalUnlocked(
  displayRow: SupplierDueRow,
  paymentRow: MutableRow,
  input: { reason: string; ownerPin: string },
) {
  const reason = input.reason.trim();
  if (reason.length < 3) throw new Error("Enter a reversal reason");
  const paymentId = readString(paymentRow, ["id", "local_id"]);
  const paymentRows = filterRowsForCurrentScope(await offlineDB.getAll<MutableRow>("payments").catch(() => []));
  const currentPayment = paymentRows.find((row) => readString(row, ["id", "local_id"]) === paymentId) ?? paymentRow;
  const amount = roundMoney(readNumber(currentPayment, ["amount"]));
  if (amount <= 0 || String(currentPayment.status ?? "active") === "reversed") throw new Error("This payment cannot be reversed");
  const matches = await findMatchingPurchaseRows(displayRow);
  if (matches.length === 0) throw new Error("Purchase row not found in local records");
  const currentRow = matches.find((match) => match.tableName === "purchase_bills")?.row ?? matches[0].row;
  const currentAmount = purchaseAmount(currentRow);
  const currentPaid = purchasePaid(currentRow);
  const paid = roundMoney(Math.max(0, currentPaid - amount));
  const due = roundMoney(Math.max(0, currentAmount - paid));
  const patch: PurchasePatchInput = { supplierName: displayRow.supplierName, invoiceNumber: displayRow.invoiceNumber === "-" ? "" : displayRow.invoiceNumber, amount: currentAmount, paid, due, paymentMode: displayRow.paymentMode, status: paid > 0 ? "partial" : "due" };
  // The supplier-payment ledger is keyed by the immutable client payment id. Sync's generic
  // `server_id` may point at the reconciled purchase history, so it is not a payment locator.
  const outbox = buildOutboxOperation({ entity_type: "payment", entity_id: paymentId, operation_type: "REVERSE_SUPPLIER_PAYMENT", payload: { ...buildPurchaseSyncPayload(displayRow, patch, matches), paymentId, reason, ownerPin: input.ownerPin } });
  await offlineDB.transaction(["purchase_bills", "inventory_movements", "payments", "sync_outbox"], async (tx) => {
    for (const match of matches) await tx.put(match.tableName, withPurchasePatch(match.row, patch, outbox.clientEventId));
    await tx.put("payments", { ...currentPayment, status: "reversed", reversed_at: new Date().toISOString(), reversal_reason: reason, sync_status: "pending_sync" });
    await tx.enqueueOutboxOperation(outbox);
  });
  emitLocalDataChanged({ type: "purchase", id: displayRow.id, action: "payment_reversed", count: matches.length });
  return { paymentId, paid, due };
}

export async function reverseSupplierPaymentLocal(
  displayRow: SupplierDueRow,
  paymentRow: MutableRow,
  input: { reason: string; ownerPin: string },
) {
  await assertOwnerPinBeforeLocalChange(input.ownerPin);
  return withPurchaseFinancialLock(displayRow.id, () => reverseSupplierPaymentLocalUnlocked(displayRow, paymentRow, input));
}

async function deletePurchaseLocalUnlocked(displayRow: SupplierDueRow, input: { ownerPin: string; reason: string }) {
  const matches = await findMatchingPurchaseRows(displayRow);
  if (matches.length === 0) throw new Error("Purchase row not found in local records");
  const now = new Date().toISOString();
  const outbox = buildOutboxOperation({
    entity_type: "purchase_history",
    entity_id: displayRow.id,
    operation_type: "DELETE_PURCHASE_BILL",
    payload: buildPurchaseSyncPayload(displayRow, {
      supplierName: displayRow.supplierName,
      invoiceNumber: displayRow.invoiceNumber === "-" ? "" : displayRow.invoiceNumber,
      amount: displayRow.amount,
      paid: displayRow.paid,
      due: displayRow.due,
      paymentMode: displayRow.paymentMode,
      status: "deleted",
      ownerPin: input.ownerPin,
      reason: input.reason,
    }, matches),
  });
  await offlineDB.transaction(["purchase_bills", "inventory_movements", "sync_outbox"], async (tx) => {
    for (const match of matches) {
      await tx.put(match.tableName, {
        ...withLocalPurchaseOverride(match.row, "deleted", match.row, outbox.clientEventId),
        deleted_at: match.row.deleted_at ?? now,
        deletedAt: match.row.deletedAt ?? now,
        updated_at: now,
        updatedAt: now,
        purchasePaymentStatus: "deleted",
        purchase_payment_status: "deleted",
      });
    }
    await tx.enqueueOutboxOperation(outbox);
  });
  emitLocalDataChanged({ type: "purchase", id: displayRow.id, action: "deleted", count: matches.length });
  return { deleted: matches.length };
}

export async function deletePurchaseLocal(displayRow: SupplierDueRow, input: { ownerPin: string; reason: string }) {
  await assertOwnerPinBeforeLocalChange(input.ownerPin);
  return withPurchaseFinancialLock(displayRow.id, () => deletePurchaseLocalUnlocked(displayRow, input));
}
