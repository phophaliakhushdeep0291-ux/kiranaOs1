import { describe, expect, it } from "vitest";
import { aggregateFinancialRows } from "@/features/core/finance/services/FinancialAggregationService";
import { resolvePurchaseScan } from "@/features/core/purchases/purchase-barcode";
import { needsPurchaseSize, purchaseLineSize, purchaseSizesDiffer, purchaseSizes } from "@/features/core/purchases/purchase-size";
import type { Product } from "@/types/api";

const size = (code: string, extra = {}) => ({ id: `unit-${code}`, name: code.toUpperCase(), unitType: "piece", unitCode: code, conversionToBase: 1, defaultPrice: 999, isDefault: code === "s", isActive: true, barcode: `tag-${code}`, ...extra });
const shirt = { id: "shirt", name: "Oxford Shirt", packagingMode: "per_pack", barcode: "style-1", defaultPricePerRateUnit: 999, sellingUnits: [size("s"), size("m"), size("l", { isActive: false })] } as unknown as Product;

describe("which size a delivery was for", () => {
  it("asks only when a product counts more than one size", () => {
    expect(purchaseSizes(shirt).map((unit) => unit.unitCode)).toEqual(["s", "m"]);
    expect(needsPurchaseSize(shirt)).toBe(true);
    expect(needsPurchaseSize({ ...shirt, packagingMode: "pooled" })).toBe(false);
    expect(needsPurchaseSize({ ...shirt, sellingUnits: [size("s")] } as unknown as Product)).toBe(false);
  });

  it("never falls back to the default size", () => {
    expect(purchaseLineSize(shirt, "m")?.id).toBe("unit-m");
    expect(purchaseLineSize(shirt, "")).toBeUndefined();
    expect(purchaseLineSize(shirt, "l")).toBeUndefined();
    expect(purchaseLineSize({ ...shirt, sellingUnits: [size("s")] } as unknown as Product, "")?.id).toBe("unit-s");
  });

  it("takes the size from its own tag, and leaves it open for the style's code", () => {
    expect(resolvePurchaseScan([shirt], " TAG-M ")).toMatchObject({ product: { id: "shirt" }, unit: { unitCode: "m" } });
    expect(resolvePurchaseScan([shirt], "style-1")).toEqual({ product: shirt });
    expect(resolvePurchaseScan([shirt], "unknown")).toBeNull();
  });

  it("compares sizes only by a name both rows carry", () => {
    expect(purchaseSizesDiffer({ code: "s", id: "" }, { code: "m", id: "" })).toBe(true);
    expect(purchaseSizesDiffer({ code: "s", id: "" }, { code: "", id: "unit-m" })).toBe(false);
    expect(purchaseSizesDiffer({ code: "", id: "" }, { code: "m", id: "" })).toBe(false);
  });
});

/** Ten S and ten M at one price: the same supplier, product, invoice, day and amount. */
describe("two sizes on one invoice", () => {
  const at = "2026-12-27T10:00:00.000Z";
  const movement = (code: string, extra = {}) => ({ id: `move-${code}`, local_id: `move-${code}`, type: "purchase", action: "purchase", sourceType: "stock_purchase", sourceId: `move-${code}`, productId: "shirt", supplierId: "sup", supplierName: "Surat Textiles", invoiceNumber: "ST-1", billAmount: 4000, purchasePaidAmount: 0, purchaseDueAmount: 4000, sellingUnitCode: code, sellingUnitId: `unit-${code}`, sync_status: "pending_sync", createdAt: at, created_at: at, ...extra });
  const bill = (code: string) => ({ id: `bill-${code}`, server_id: `bill-${code}`, productId: "shirt", supplierId: "sup", supplierName: "Surat Textiles", invoiceNumber: "ST-1", billAmount: 4000, purchasePaidAmount: 0, purchaseDueAmount: 4000, sync_status: "synced", createdAt: at, created_at: at });
  const due = (purchaseBills: unknown[], inventoryMovements: unknown[]) => {
    const rows = aggregateFinancialRows({ date: "2026-12-27", purchaseBills, inventoryMovements } as never).supplierDueRows;
    return { count: rows.length, due: rows.reduce((sum, row) => sum + row.due, 0) };
  };

  it("owes for both before syncing", () => {
    expect(due([], [movement("s"), movement("m")])).toEqual({ count: 2, due: 8000 });
  });

  it("owes for both once the server has them", () => {
    const synced = (code: string) => movement(code, { sourceType: "purchase", sourceId: `bill-${code}`, sync_status: "synced" });
    expect(due([bill("s"), bill("m")], [synced("s"), synced("m")])).toEqual({ count: 2, due: 8000 });
  });

  it("owes for both, once each, while the till has not linked its rows to the bills", () => {
    expect(due([bill("s"), bill("m")], [movement("s"), movement("m")])).toEqual({ count: 2, due: 8000 });
    expect(due([bill("s"), bill("m")], [])).toEqual({ count: 2, due: 8000 });
  });

  it("still counts one purchase once when its copies are not linked", () => {
    expect(due([bill("s")], [movement("s")])).toEqual({ count: 1, due: 4000 });
  });
});
