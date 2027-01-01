import type { Product } from "@/types/api";

type UnitSelection = { sellingUnitId?: string; sellingUnitCode?: string };

// A receipt can predate server IDs. Never match two absent IDs, or use a
// different size just because it is the default. Historical reversals may
// restore a retired size that is no longer offered for new sales.
export function recordedUnit(product: Product | undefined, line: UnitSelection) {
  const units = product?.sellingUnits;
  const byId = line.sellingUnitId ? units?.find(unit => unit.id === line.sellingUnitId) : undefined;
  return byId ?? (line.sellingUnitCode ? units?.find(unit => unit.unitCode === line.sellingUnitCode) : undefined);
}

export function selectedUnit(product: Product | undefined, line: UnitSelection) {
  if (!product?.sellingUnits || (!line.sellingUnitId && !line.sellingUnitCode)) return undefined;
  const unit = recordedUnit(product, line);
  if (!unit || unit.isActive === false || (line.sellingUnitCode && unit.unitCode !== line.sellingUnitCode)) {
    throw Object.assign(new Error(`The selected size or pack for "${product.name}" is unavailable. Select it again.`), {
      code: "SELLING_UNIT_UNAVAILABLE",
    });
  }
  return unit;
}
