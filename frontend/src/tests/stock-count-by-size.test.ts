import { describe, expect, it } from "vitest";
import { stockCountLineFigures, stockCountLineInput, type StockCountLine } from "@/features/core/inventory/api";

const pooled: StockCountLine = {
  id: "l1", productId: "rice", productName: "Rice", baseUnit: "g", expectedBaseQty: 5000, countedBaseQty: 4500, varianceBaseQty: -500,
};
const size: StockCountLine = {
  id: "l2", productId: "shirt", productName: "Oxford Shirt", baseUnit: "piece", sellingUnitCode: "m-blue", sellingUnitName: "M / Blue",
  expectedBaseQty: 14, countedBaseQty: 10, varianceBaseQty: -4, expectedUnitQty: 7, countedUnitQty: 5,
};

describe("counting stock by size", () => {
  it("reads a size line in its own pieces, not the product's base units", () => {
    expect(stockCountLineFigures(size)).toEqual({ expected: 7, counted: 5, variance: -2 });
    expect(stockCountLineFigures(pooled)).toEqual({ expected: 5000, counted: 4500, variance: -500 });
  });

  it("shows nothing for a blind line that has not been counted", () => {
    expect(stockCountLineFigures({ ...size, expectedUnitQty: null, countedUnitQty: null })).toEqual({ expected: null, counted: null, variance: null });
  });

  it("names the size it is saving", () => {
    expect(stockCountLineInput(size, 5, " one torn ")).toEqual({ productId: "shirt", sellingUnitCode: "m-blue", countedUnitQty: 5, reason: "one torn" });
    expect(stockCountLineInput(pooled, 0, "")).toEqual({ productId: "rice", countedBaseQty: 0 });
  });
});
