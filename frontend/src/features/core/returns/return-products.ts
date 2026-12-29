import { computeGstBreakdown } from "@/lib/gst";
import { roundMoney } from "@/lib/money";
import type { BillInput, BillInputItem, Product, ProductSellingUnit } from "@/types/api";

export type ReturnProduct = Omit<BillInputItem, "quantity"> & { productId: string };

export function returnProductKey(line: Pick<BillInputItem, "productId" | "sellingUnitId" | "sellingUnitCode">) {
  return JSON.stringify([line.productId, line.sellingUnitId ?? line.sellingUnitCode]);
}

// The exchange sale and the standalone refund must agree on the exact same
// variant, its price and its conversion to the product's base quantity.
export function returnProducts(products: Product[]): ReturnProduct[] {
  return products.flatMap(product => {
    const units: Array<ProductSellingUnit | undefined> = product.sellingUnits?.length
      ? product.sellingUnits.filter(unit => unit.isActive !== false)
      : [undefined];
    return units.map(unit => {
      const rate = Number(unit?.defaultPrice ?? product.defaultPricePerRateUnit ?? product.sellingPrice ?? product.mrp ?? 0);
      return {
        productId: product.id,
        name: product.name,
        sellingUnitId: unit?.id,
        sellingUnitCode: unit?.unitCode,
        sellingUnitLabel: unit?.name,
        conversionToBase: unit?.conversionToBase,
        enteredUnit: unit?.name ?? product.displayUnit ?? product.unit ?? product.rateUnit ?? "piece",
        ratePerRateUnit: Number.isFinite(rate) ? roundMoney(rate) : 0,
        gstRate: Number(product.gstRate ?? 0),
      };
    });
  });
}

// Check the current catalogue before saving the first half of an exchange.
// The original receipt can still be refunded even if its size was retired.
export function replacementIsCurrent(line: ReturnProduct, choices: ReturnProduct[]) {
  const current = choices.find(choice => returnProductKey(choice) === returnProductKey(line));
  return Boolean(current && current.sellingUnitCode === line.sellingUnitCode
    && current.conversionToBase === line.conversionToBase
    && current.ratePerRateUnit === line.ratePerRateUnit && current.gstRate === line.gstRate);
}

export function replacementTotal(lines: BillInputItem[], mode: BillInput["gstMode"]) {
  const tax = computeGstBreakdown(lines.map(line => ({
    quantity: line.quantity, price: line.ratePerRateUnit, gstRate: line.gstRate ?? 0,
  })), mode);
  return roundMoney(tax.discountedLineTotal + tax.gstToAdd);
}
