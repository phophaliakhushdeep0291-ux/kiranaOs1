import { roundMoney } from "@/lib/money";

/**
 * How far a profit figure can be believed.
 *
 * A product with no cost price sells at "100% margin": its whole price is booked
 * as profit. That is not a good day, it is a missing number, and a shop that set
 * up its catalogue quickly has it on nearly everything. The rupee figure is left
 * as the bill stored it — it has to agree with the server and the books — but no
 * screen may present it, or a margin worked out from it, without saying so.
 */
export interface ProfitInputs {
  sales: number;
  profit: number;
  /** Sales of items with no cost price, which therefore count wholly as profit. */
  uncostedRevenue: number;
}

/** Every rupee sold is missing its cost, so there is no profit figure to show. */
export function profitIsUnknown({ sales, uncostedRevenue }: Omit<ProfitInputs, "profit">): boolean {
  return uncostedRevenue > 0 && uncostedRevenue >= sales - 0.005;
}

/**
 * Margin on the sales whose cost is known, unrounded; null when there are none.
 * Leaving the uncosted sales in would pull every margin towards 100%.
 */
export function knownMarginPct({ sales, profit, uncostedRevenue }: ProfitInputs): number | null {
  if (profitIsUnknown({ sales, uncostedRevenue })) return null;
  const costedSales = roundMoney(sales - uncostedRevenue);
  return costedSales > 0 ? (roundMoney(profit - uncostedRevenue) / costedSales) * 100 : 0;
}
