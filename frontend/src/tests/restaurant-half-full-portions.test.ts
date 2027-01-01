import { describe, expect, it } from "vitest";
import { halfAndFullPortions } from "@/features/verticals/restaurant/service/portions";
import { tradeStarterCatalog } from "@/features/core/products/starter-catalog/trade-catalogs";

describe("half and full", () => {
  it("adds both portions, not just the last one", () => {
    expect(halfAndFullPortions(260)).toEqual([
      { name: "Half", price: 156, portionFactor: 0.5, isDefault: false },
      { name: "Full", price: 260, portionFactor: 1, isDefault: true },
    ]);
  });

  it("opens the cart on exactly one of them", () => {
    expect(halfAndFullPortions(99).filter((row) => row.isDefault)).toHaveLength(1);
  });
});

describe("starter items", () => {
  it("carry no note, because a description is printed for customers", () => {
    for (const trade of ["restaurant", "clothing", "manufacturing"] as const) {
      expect(tradeStarterCatalog(trade).filter((item) => item.description !== "")).toEqual([]);
    }
  });
});
