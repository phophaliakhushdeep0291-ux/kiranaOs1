import { movementBaseQty } from "@/features/core/purchases/sync-guards";
import { roundMoney } from "@/lib/money";
import type { Product, ProductSellingUnit } from "@/types/api";

/**
 * Which size of a product a delivery was for.
 *
 * A product that counts each size on its own (`packagingMode: "per_pack"` — a
 * shirt in S, M and L) has no stock figure of its own to add to. A receipt that
 * does not say which size arrived lands on the default one, and every other size
 * reads zero for ever.
 */
export function purchaseSizes(product?: Product | null): ProductSellingUnit[] {
  if (product?.packagingMode !== "per_pack") return [];
  return (product.sellingUnits ?? []).filter((unit) => unit && unit.isActive !== false);
}

/** Whether somebody has to say which size arrived. One size needs no question. */
export function needsPurchaseSize(product?: Product | null): boolean {
  return purchaseSizes(product).length > 1;
}

/** The size a purchase line is for, or undefined while it is still unanswered. */
export function purchaseLineSize(product: Product | undefined | null, unitCode?: string | null): ProductSellingUnit | undefined {
  const sizes = purchaseSizes(product);
  return sizes.length === 1 ? sizes[0] : sizes.find((unit) => unit.unitCode === unitCode);
}

type Row = Record<string, unknown>;

function text(...values: unknown[]): string {
  const found = values.find((value) => typeof value === "string" && value.trim());
  return typeof found === "string" ? found.trim().toLowerCase() : "";
}

/** The size a stored purchase or movement row names, under either of its names. */
export interface PurchaseRowSize { code: string; id: string }

export function purchaseRowSize(row: Row): PurchaseRowSize {
  return {
    code: text(row.sellingUnitCode, row.selling_unit_code),
    id: text(row.sellingUnitId, row.selling_unit_id),
  };
}

/** The product's own size a stored movement was for, whichever name it carries. */
export function purchaseMovementSize(product: Product | undefined | null, row: Row): ProductSellingUnit | undefined {
  if (product?.packagingMode !== "per_pack") return undefined;
  const { code, id } = purchaseRowSize(row);
  // A size switched off since is still the size that arrived.
  return product.sellingUnits?.find((unit) => (code && unit.unitCode.toLowerCase() === code) || (id && String(unit.id ?? "").toLowerCase() === id));
}

/** How many of its size a stored movement moved. */
export function purchaseMovementSizeQty(size: ProductSellingUnit, row: Row): number {
  const recorded = Math.abs(Number(row.sellingUnitQty ?? row.selling_unit_qty));
  if (recorded > 0) return recorded;
  const base = Math.abs(movementBaseQty(row));
  return roundMoney(base / (Number(size.conversionToBase) || 1));
}

/**
 * Whether two rows are known to be for different sizes.
 *
 * Ten S and ten M of one shirt on one invoice agree on supplier, product, invoice,
 * date and amount, which is everything the look-alike checks compare. The till
 * names a size by code and the server by id, so a row that does not carry the same
 * kind of name says nothing either way.
 */
export function purchaseSizesDiffer(left: PurchaseRowSize, right: PurchaseRowSize): boolean {
  if (left.code && right.code) return left.code !== right.code;
  if (left.id && right.id) return left.id !== right.id;
  return false;
}
