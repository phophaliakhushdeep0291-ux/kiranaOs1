import { toInventoryBaseQty } from "@/features/core/inventory/calculations";
import { productTracksStock } from "@/features/core/inventory/stock-display";
import { recordedUnit } from "@/features/core/products/selected-unit";
import type { Product } from "@/types/api";
import type { CartItem } from "./billing-types";
import { roundQuantity } from "./billing-calculations";

type Demand = {
  productId: string;
  productName: string;
  available: number;
  requested: number;
  unit: string;
};

// Lines with different prices or discounts can still draw on the same stock.
// Use the latest catalogue balance even when the cart predates a sync.
export function cartStockWarnings(cart: CartItem[], products: ReadonlyMap<string, Product>) {
  const totals = new Map<string, Demand>();
  const sizes = new Map<string, Demand>();
  for (const line of cart) {
    const product = products.get(line.product.id) ?? line.product;
    if (line.isCustom || !productTracksStock(product)) continue;
    const pack = line.sellingUnit;
    const current = pack && recordedUnit(product, { sellingUnitId: pack.id, sellingUnitCode: pack.unitCode });
    const conversion = current?.conversionToBase ?? pack?.conversionToBase;
    const base = conversion && conversion > 0
      ? roundQuantity(line.quantity * conversion)
      : toInventoryBaseQty(line.quantity, line.unit, product.baseUnit ?? product.unit ?? line.unit);
    const total = totals.get(product.id) ?? {
      productId: product.id, productName: product.name,
      available: Number(product.stockBaseQty ?? product.stockQuantity ?? 0),
      requested: 0, unit: product.baseUnit ?? product.stockUnit ?? product.unit ?? product.displayUnit ?? "unit",
    };
    total.requested = roundQuantity(total.requested + base);
    totals.set(product.id, total);
    if (product.packagingMode !== "per_pack" || !current || current.isActive === false) continue;
    const key = JSON.stringify([product.id, current.id || current.unitCode]);
    const demand = sizes.get(key) ?? {
      productId: product.id, productName: product.name,
      available: Number(current.onHandQty ?? 0), requested: 0, unit: current.name || current.unitCode,
    };
    demand.requested = roundQuantity(demand.requested + line.quantity);
    sizes.set(key, demand);
  }
  const warnings = [];
  const warned = new Set<string>();
  for (const demand of sizes.values()) {
    const after = roundQuantity(demand.available - demand.requested);
    if (after >= 0) continue;
    warnings.push({ ...demand, after });
    warned.add(demand.productId);
  }
  for (const demand of totals.values()) {
    const after = roundQuantity(demand.available - demand.requested);
    if (after < 0 && !warned.has(demand.productId)) warnings.push({ ...demand, after });
  }
  return warnings;
}
