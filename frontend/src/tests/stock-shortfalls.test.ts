import { expect, it } from "vitest";
import { cartStockWarnings } from "@/features/core/billing/pages/cart-stock-warnings";
import { hasStockShortfall } from "@/features/core/inventory/stock-display";
import type { Product } from "@/types/api";

const large = { unitCode: "L", name: "Large", onHandQty: 3, conversionToBase: 1, unitType: "piece", defaultPrice: 50 };
const small = { ...large, unitCode: "S", name: "Small", onHandQty: 9 };
const product: Product = {
  id: "shirt", name: "Shirt", stockBaseQty: 12, packagingMode: "per_pack",
  sellingUnits: [small, large], defaultPricePerRateUnit: 50, baseUnit: "piece",
};
const line = { product, sellingUnit: large, rate: 50, quantity: 1, unit: "piece" };

it("warns once about the exact size using the latest count and all lines", () => {
  const updated = { ...product, stockBaseQty: 10, sellingUnits: [small, { ...large, onHandQty: 1 }] };
  const products = new Map([[updated.id, updated]]);
  expect(cartStockWarnings([line, { ...line, rate: 40 }, { ...line, sellingUnit: small }], products))
    .toEqual([{ productId: "shirt", productName: "Shirt", available: 1, requested: 2, after: -1, unit: "Large" }]);
  expect(cartStockWarnings([line, { ...line, sellingUnit: small }], products)).toEqual([]);
});

it("sums different pack sizes against one pool and ignores untracked items", () => {
  const pooled: Product = { ...product, packagingMode: "pooled", stockBaseQty: 5, sellingUnits: [small, { ...large, conversionToBase: 5 }] };
  const lines = [line, { ...line, sellingUnit: small }];
  expect(cartStockWarnings(lines, new Map([[product.id, pooled]]))).toMatchObject([{ requested: 6, after: -1, unit: "piece" }]);
  expect(cartStockWarnings(lines, new Map([[product.id, { ...pooled, trackStock: false }]]))).toEqual([]);
});

it("derives shortages from current balances and ignores retired or pooled pack counts", () => {
  const deficit = { ...large, onHandQty: -1 };
  const stock = { ...product, sellingUnits: [small, deficit] };
  expect(hasStockShortfall(stock)).toBe(true);
  expect(hasStockShortfall({ ...stock, packagingMode: "pooled" })).toBe(false);
  expect(hasStockShortfall({ ...stock, sellingUnits: [small, { ...deficit, isActive: false }] })).toBe(false);
  expect(hasStockShortfall({ ...stock, stockTrackingEnabled: false })).toBe(false);
  expect(hasStockShortfall({ ...product, stockBaseQty: -1 })).toBe(true);
});
