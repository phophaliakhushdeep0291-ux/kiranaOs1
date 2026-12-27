import type { SupplierDueRow } from "@/features/core/finance/services/FinancialAggregationService";
import { supplierPurchaseKeys } from "@/features/core/finance/services/supplier-payment-history";
import { purchaseMovementSize, purchaseMovementSizeQty, purchaseRowSize } from "@/features/core/purchases/purchase-size";
import { movementBaseQty } from "@/features/core/purchases/sync-guards";
import { fromBaseQty, productDisplayUnit } from "@/features/core/products/pages/product-pricing";
import type { Product } from "@/types/api";

type Row = Record<string, unknown>;

/** One product, in one size, that a purchase received. */
export interface PurchaseLineDetail {
  productId: string;
  name: string;
  /** The size's name, or null for a product that is not counted by size. */
  size: string | null;
  /** What `qty` counts: the size, or the unit the product is bought in. */
  unit: string;
  qty: number;
}

const text = (...values: unknown[]) => String(values.find((value) => value !== null && value !== undefined && value !== "") ?? "").trim();
const productIdOf = (row: Row) => text(row.productId, row.product_id);
const isPurchase = (row: Row) => text(row.action, row.type).toLowerCase() === "purchase";
const changedAt = (row: Row) => new Date(text(row.updatedAt, row.updated_at, row.createdAt, row.created_at) || 0).getTime() || 0;

function invoiceKey(invoice: unknown, supplier: unknown): string {
  return `${text(invoice).toLowerCase()}|${text(supplier).toLowerCase()}`;
}

function movementInvoiceKey(row: Row): string {
  return invoiceKey(row.invoiceNumber ?? row.invoice_number, text(row.supplierName, row.supplier_name));
}

const rowInvoiceKey = (row: SupplierDueRow) => invoiceKey(row.invoiceNumber === "-" ? "" : row.invoiceNumber, row.supplierName);

/** Every id that ties a stock movement to the purchase that received it. */
function movementLinks(row: Row): string[] {
  const received = text(row.sourceType, row.source_type).toLowerCase().includes("purchase") ? text(row.sourceId, row.source_id) : "";
  return [text(row.id), text(row.local_id, row.localId), text(row.server_id, row.serverId), received, ...supplierPurchaseKeys(row)].filter(Boolean);
}

/**
 * One row per line received.
 *
 * A single line often exists as several movement rows (a pending local row and the
 * synced copy, which can diverge after an edit). They are collapsed by invoice,
 * supplier, product and size, preferring a quantity over none and then the newest, so
 * totals are not counted twice and an edited quantity wins over its stale copy.
 */
export function collapsePurchaseMovements<T extends Row>(movements: T[], productById: Map<string, Product>): T[] {
  const byLine = new Map<string, T>();
  for (const row of movements) {
    if (!isPurchase(row)) continue;
    // The till names a size by its code and the server by its id; one name for both.
    const size = purchaseMovementSize(productById.get(productIdOf(row)), row)?.unitCode ?? purchaseRowSize(row).code;
    const key = [movementInvoiceKey(row), text(row.productId, row.product_id, row.productName).toLowerCase(), size].join("|");
    const existing = byLine.get(key);
    const counts = (candidate: Row) => movementBaseQty(candidate) !== 0;
    if (!existing || (counts(row) !== counts(existing) ? counts(row) : changedAt(row) >= changedAt(existing))) byLine.set(key, row);
  }
  return [...byLine.values()];
}

export function purchaseLineDetail(row: Row, productById: Map<string, Product>): PurchaseLineDetail {
  const productId = productIdOf(row);
  const product = productById.get(productId);
  const size = purchaseMovementSize(product, row);
  const base = Math.abs(movementBaseQty(row));
  const unit = product ? productDisplayUnit(product) : text(row.unit) || "piece";
  return {
    productId: productId || text(row.productName),
    name: product?.name ?? text(row.productName, row.product_name),
    size: size?.name ?? null,
    unit: size?.name ?? unit,
    qty: size ? purchaseMovementSizeQty(size, row) : product ? fromBaseQty(base, unit) : base,
  };
}

/**
 * What each purchase on the list received, by the purchase's own movements.
 *
 * Several sizes on one invoice are several purchases that share its number, so the
 * invoice alone says what the whole delivery held, not what one row did. It is used
 * only when a purchase names no movement and is the only one on its invoice.
 */
export function purchaseRowLines(rows: SupplierDueRow[], movements: Row[], productById: Map<string, Product>): Map<string, PurchaseLineDetail[]> {
  const byLink = new Map<string, Row[]>();
  const byInvoice = new Map<string, Row[]>();
  const push = (map: Map<string, Row[]>, key: string, row: Row) => { const list = map.get(key); if (list) list.push(row); else map.set(key, [row]); };
  for (const row of movements) {
    if (!isPurchase(row)) continue;
    for (const link of new Set(movementLinks(row))) push(byLink, link, row);
    push(byInvoice, movementInvoiceKey(row), row);
  }
  const sharing = new Map<string, number>();
  for (const row of rows) sharing.set(rowInvoiceKey(row), (sharing.get(rowInvoiceKey(row)) ?? 0) + 1);

  return new Map(rows.map((row) => {
    const own = [...new Set([row.id, ...(row.purchaseKeys ?? [])].flatMap((id) => byLink.get(id) ?? []))];
    const key = rowInvoiceKey(row);
    const found = own.length ? own : sharing.get(key) === 1 && key !== "|" ? byInvoice.get(key) ?? [] : [];
    return [row.id, collapsePurchaseMovements(found, productById).map((line) => purchaseLineDetail(line, productById))];
  }));
}
