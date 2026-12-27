import { describe, expect, it } from "vitest";
import { aggregateFinancialRows } from "@/features/core/finance/services/FinancialAggregationService";
import { knownMarginPct, profitIsUnknown } from "@/features/core/finance/profit-confidence";
import { buildDailyClosingShareText } from "@/features/core/reports/daily-summary-share";
import type { DailyClosingReport } from "@/features/core/reports/local-reporting";

const day = "2026-12-27";
const bill = (id: string, items: Array<{ productId: string; lineTotal: number; lineCost: number }>) => {
  const total = items.reduce((sum, item) => sum + item.lineTotal, 0);
  return {
    id, billNo: id, status: "active", createdAt: `${day}T10:00:00`, grandTotal: total, subtotal: total,
    grossProfit: total - items.reduce((sum, item) => sum + item.lineCost, 0),
    items: items.map((item, index) => ({ id: `${id}-${index}`, name: item.productId, quantity: 1, ratePerRateUnit: item.lineTotal, ...item })),
  };
};
const snapshot = (...bills: ReturnType<typeof bill>[]) =>
  aggregateFinancialRows({ bills, billItems: [], payments: [], ledger: [], products: [], customers: [], date: day } as never);

describe("profit when a cost price is missing", () => {
  it("does not call an uncosted sale a 100% margin", () => {
    const result = snapshot(bill("b1", [{ productId: "shirt", lineTotal: 799, lineCost: 0 }]));
    expect(result.uncostedRevenueToday).toBe(799);
    expect(result.uncostedProductsToday).toBe(1);
    expect(result.grossMarginPct).toBe(0);
    expect(result.profitByProduct[0]).toMatchObject({ uncostedRevenue: 799, marginPct: 0 });
    expect(profitIsUnknown({ sales: result.revenueToday, uncostedRevenue: result.uncostedRevenueToday })).toBe(true);
  });

  it("works the margin out from the sales it does know the cost of", () => {
    const result = snapshot(bill("b1", [
      { productId: "shirt", lineTotal: 1000, lineCost: 0 },
      { productId: "jeans", lineTotal: 1000, lineCost: 700 },
    ]));
    expect(result.grossMarginPct).toBe(30);
    // The rupee figure still agrees with the bill and the server's books.
    expect(result.profitToday).toBe(1300);
    expect(result.profitByProduct.find((row) => row.productId === "jeans")).toMatchObject({ uncostedRevenue: 0, marginPct: 30 });
  });

  it("changes nothing for a shop whose costs are all there", () => {
    const result = snapshot(bill("b1", [{ productId: "jeans", lineTotal: 1000, lineCost: 700 }]));
    expect(result).toMatchObject({ grossMarginPct: 30, uncostedRevenueToday: 0, uncostedProductsToday: 0, profitToday: 300 });
  });

  it("answers null, not zero, when no sale has a cost", () => {
    expect(knownMarginPct({ sales: 500, profit: 500, uncostedRevenue: 500 })).toBeNull();
    expect(knownMarginPct({ sales: 0, profit: 0, uncostedRevenue: 0 })).toBe(0);
  });

  it("says so in the closing message the owner sends on", () => {
    const report = { date: day, totalSales: 1000, billCount: 1, profitEstimate: 1000, cashReceived: 1000, upiReceived: 0, udharGiven: 0, oldUdharPaymentReceived: 0, purchaseCashPaid: 0, expectedCashInDrawer: 1000 } as DailyClosingReport;
    expect(buildDailyClosingShareText({ report })).toContain("Profit: *₹1,000*");
    expect(buildDailyClosingShareText({ report: { ...report, uncostedRevenue: 1000 } })).toContain("not known yet");
    expect(buildDailyClosingShareText({ report: { ...report, uncostedRevenue: 400 } })).toContain("₹400 of sales has no cost price");
  });
});
