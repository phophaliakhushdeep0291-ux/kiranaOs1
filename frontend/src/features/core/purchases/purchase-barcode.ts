import type { Product, ProductSellingUnit } from "@/types/api";

function normalize(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
}

/** Resolve a scanner payload to one unambiguous product. */
export function resolvePurchaseBarcode(products: Product[], rawCode: string): Product | null {
  const code = normalize(rawCode);
  if (!code) return null;
  const matches = products.filter((product) => {
    if ([product.barcode, product.sku].some((value) => normalize(value) === code)) return true;
    return (product.sellingUnits ?? []).some((unit) => normalize(unit.barcode) === code);
  });
  return matches.length === 1 ? matches[0] : null;
}

/**
 * The product a scan names, and the size when the code was on one size's own tag.
 * A code shared by the whole product leaves the size undefined, to be asked for.
 */
export function resolvePurchaseScan(products: Product[], rawCode: string): { product: Product; unit?: ProductSellingUnit } | null {
  const product = resolvePurchaseBarcode(products, rawCode);
  if (!product) return null;
  const code = normalize(rawCode);
  const units = (product.sellingUnits ?? []).filter((unit) => unit.isActive !== false && normalize(unit.barcode) === code);
  return units.length === 1 ? { product, unit: units[0] } : { product };
}
