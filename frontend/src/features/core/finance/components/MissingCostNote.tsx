import { AlertTriangle } from "lucide-react";
import { Link } from "wouter";
import { formatMoney } from "@/lib/money";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { cn } from "@/lib/utils";

/** Said beside a profit figure that some of the day's sales have inflated. */
export function MissingCostNote({ products, revenue, className }: { products: number; revenue: number; className?: string }) {
  const { t } = useAppLanguage();
  if (!(revenue > 0)) return null;
  return (
    <div role="note" data-testid="missing-cost-note" className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[10px] border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-[12px] font-semibold text-amber-900", className)}>
      <AlertTriangle size={15} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 basis-[200px]">
        {t(products === 1 ? "finance.missingCost.one" : "finance.missingCost.many", { count: products, amount: formatMoney(revenue) })}
      </span>
      <Link href="/products" className="inline-flex min-h-11 items-center font-black underline lg:mouse:min-h-0">{t("finance.missingCost.action")}</Link>
    </div>
  );
}
