import { roundMoney } from "@/lib/money";

/** A product's sizes with `delta` pieces added to one of them; every other size as it was. */
export function moveSizeStock(sellingUnits: unknown, unitCode: string, delta: number): unknown {
  if (!Array.isArray(sellingUnits)) return sellingUnits;
  return sellingUnits.map((unit) => (unit?.unitCode === unitCode
    ? { ...unit, onHandQty: roundMoney((Number(unit.onHandQty) || 0) + delta) }
    : unit));
}
