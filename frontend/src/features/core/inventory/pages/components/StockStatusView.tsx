import { useEffect, useMemo, useState } from "react";
import { useGetInventory, useListProducts, type InventoryItem, type Product } from "@/lib/api/client";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertTriangle, Boxes, ChevronLeft, ChevronRight, IndianRupee, Layers, MinusCircle, MoreVertical, PackageX, Plus, PlusCircle, Search } from "lucide-react";
import { useDebounce } from "@/hooks/use-debounce";
import { usePanelResize } from "@/hooks/use-panel-resize";
import { productInitials } from "@/features/core/billing/pages/components/BillingSearch";
import { isDeletedProduct } from "@/features/core/products/pages/product-pricing";
import {
  inventoryStockRows,
  mergeInventoryRows,
} from "@/features/core/inventory/stock-display";
import { createProductSearchIndex } from "@/features/core/products/product-search-index";
import { StockMovementDialog } from "./StockMovementDialog";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { canonicalCategory, translateCategory } from "@/features/core/settings/business-types";

const ROWS_PER_PAGE = 10;

function rs(value: number) {
  return `₹${Number(value ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
}

const CATEGORY_BADGE = [
  "bg-blue-50 text-blue-700", "bg-emerald-50 text-emerald-700", "bg-purple-50 text-purple-700",
  "bg-amber-50 text-amber-700", "bg-rose-50 text-rose-700", "bg-cyan-50 text-cyan-700",
  "bg-indigo-50 text-indigo-700", "bg-teal-50 text-teal-700",
];
function categoryBadge(name: string) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xffff;
  return CATEGORY_BADGE[h % CATEGORY_BADGE.length];
}

// Quantity, value and the low/out verdict all come from inventoryStockRows, which
// respects each product's selling-unit conversion (a "packet" of 6, a 500 g pack)
// and splits a per-pack product into one row per size. Plain unit-family math
// (fromBaseQty/averageCost) ignores pack sizes and gets packed products wrong.
export function StockStatusView({ mode }: { mode: "in" | "out" }) {
  const { t } = useAppLanguage();
  const [search, setSearch] = useState("");
  const [statusF, setStatusF] = useState(() => mode === "out" ? "out" : "all");
  const [extraF, setExtraF] = useState("all"); // suppliers (in) / item types (out)
  const [page, setPage] = useState(1);
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveMode, setMoveMode] = useState<"in" | "out">(mode);
  const [movePreselect, setMovePreselect] = useState<string | undefined>(undefined);
  const [movePreselectUnit, setMovePreselectUnit] = useState<string | undefined>(undefined);
  const { width: panelWidth, isResizing, isDesktop, onResizeStart } = usePanelResize("kirana:stock-panel-width");
  const debouncedSearch = useDebounce(search.trim(), 150);

  const products = useListProducts(undefined, {
    query: { placeholderData: (p: Product[] | undefined) => p ?? [], staleTime: 2 * 60_000 },
  });
  const inventory = useGetInventory({
    query: { placeholderData: (p: InventoryItem[] | undefined) => p ?? [], staleTime: 60_000 },
  });

  // Merge catalogue + authoritative inventory the same way the Inventory page does,
  // so on-hand quantity, unit and stock value come from one normalised (selling-unit
  // aware) source instead of being blended by hand and read with plain unit math.
  const all = useMemo(
    () => mergeInventoryRows(
      (products.data ?? []) as unknown as InventoryItem[],
      inventory.data ?? [],
    ).filter((p) => !isDeletedProduct(p as unknown as Product)),
    [products.data, inventory.data],
  );
  const scoped = all;
  const searchIndex = useMemo(() => createProductSearchIndex(scoped), [scoped]);

  const suppliers = useMemo(() => [...new Set(scoped.map((p) => (p.brand ?? "").trim()).filter(Boolean))].sort(), [scoped]);

  // One row per PACK SIZE for products that count each size separately: "which
  // size has run out" is the entire question this screen answers, and a single
  // blended row for the product cannot answer it. Pooled products stay one row.
  const rows = useMemo(() => {
    return searchIndex.search(debouncedSearch, (p) => {
        if (extraF === "all") return true;
        if (mode === "in") return (p.brand ?? "").trim() === extraF;
        return extraF === "loose" ? !!p.isLooseItem : !p.isLooseItem;
      })
      .flatMap((p) => inventoryStockRows(p))
      .filter((row) => {
        if (mode === "in" && statusF === "all") return row.quantity > 0;
        if (mode === "out" && statusF === "all") return row.isOut;
        if (statusF === "all") return true;
        if (statusF === "low") return row.isLow;
        if (statusF === "in") return row.quantity > 0 && !row.isLow;
        if (statusF === "out") return row.isOut;
        return true;
      });
  }, [searchIndex, statusF, extraF, mode, debouncedSearch]);

  // Counted over the same rows the table shows, so "3 out of stock" always matches
  // three visible lines — for per-pack products that means per SIZE.
  const stats = useMemo(() => {
    const allRows = all.flatMap((p) => inventoryStockRows(p));
    const inStock = allRows.filter((row) => row.quantity > 0);
    const outOfStock = allRows.filter((row) => row.isOut);
    const totalQty = inStock.reduce((s, row) => s + row.quantity, 0);
    const totalValue = inStock.reduce((s, row) => s + row.value, 0);
    const cats = new Set(outOfStock.map((row) => canonicalCategory(row.item.category) || "general"));
    const lowCount = allRows.filter((row) => row.isLow).length;
    return { inStockCount: inStock.length, outOfStockCount: outOfStock.length, totalQty: Math.round(totalQty), totalValue, cats: cats.size, lowCount, rowCount: allRows.length };
  }, [all]);

  const totalPages = Math.max(1, Math.ceil(rows.length / ROWS_PER_PAGE));
  useEffect(() => { setPage(1); }, [debouncedSearch, statusF, extraF]);
  const safePage = Math.min(page, totalPages);
  const pagedRows = rows.slice((safePage - 1) * ROWS_PER_PAGE, safePage * ROWS_PER_PAGE);
  const firstRow = rows.length === 0 ? 0 : (safePage - 1) * ROWS_PER_PAGE + 1;
  const lastRow = Math.min(safePage * ROWS_PER_PAGE, rows.length);

  function openMove(m: "in" | "out", productId?: string, unitCode?: string) {
    setMoveMode(m);
    setMovePreselect(productId);
    // Opening from a size's row lands on that size, so the shopkeeper never has to
    // re-pick the pack they just clicked.
    setMovePreselectUnit(unitCode);
    setMoveOpen(true);
  }

  const cards = mode === "in"
    ? [
        { icon: <Boxes size={18} />, cls: "bg-blue-50 text-blue-600", label: t("inventory.status.itemsInStock"), value: stats.inStockCount.toLocaleString("en-IN"), sub: t("inventory.status.availableToSell") },
        { icon: <Layers size={18} />, cls: "bg-violet-50 text-violet-600", label: t("inventory.status.totalQuantity"), value: stats.totalQty.toLocaleString("en-IN"), sub: t("inventory.status.unitsOnHand") },
        { icon: <IndianRupee size={18} />, cls: "bg-emerald-50 text-success-ink", label: t("inventory.status.stockValue"), value: rs(stats.totalValue), sub: t("inventory.status.atCostPrice") },
        { icon: <AlertTriangle size={18} />, cls: "bg-amber-50 text-warning-ink", label: t("inventory.status.lowStockTile"), value: stats.lowCount.toLocaleString("en-IN"), sub: t("inventory.status.needsAttention") },
      ]
    : [
        { icon: <PackageX size={18} />, cls: "bg-rose-50 text-danger-ink", label: t("inventory.status.outOfStockTile"), value: stats.outOfStockCount.toLocaleString("en-IN"), sub: t("inventory.status.unavailable") },
        { icon: <Layers size={18} />, cls: "bg-violet-50 text-violet-600", label: t("inventory.status.categoriesAffected"), value: stats.cats.toLocaleString("en-IN"), sub: t("inventory.status.acrossCatalogue") },
        { icon: <AlertTriangle size={18} />, cls: "bg-amber-50 text-warning-ink", label: t("inventory.status.lowStockTile"), value: stats.lowCount.toLocaleString("en-IN"), sub: t("inventory.status.runningLow") },
        { icon: <Boxes size={18} />, cls: "bg-blue-50 text-blue-600", label: t("inventory.status.totalProducts"), value: all.length.toLocaleString("en-IN"), sub: t("inventory.status.inCatalogue") },
      ];

  return (
    <div
      className={`app-docked-page ${isResizing ? "" : "transition-[padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"}`}
      style={moveOpen && isDesktop ? { paddingRight: panelWidth + 24 } : undefined}
    >
      {/* Stat cards */}
      <div className="grid grid-cols-1 gap-3.5 min-[460px]:grid-cols-2 xl:grid-cols-4">
        {cards.map((c) => (
          <div key={c.label} className="flex items-center gap-3.5 rounded-[14px] border border-[#e6ecf4] bg-white p-4 shadow-[0_8px_24px_rgba(15,23,42,0.04)]">
            <span className={`grid h-11 w-11 shrink-0 place-items-center rounded-[12px] ${c.cls}`}>{c.icon}</span>
            <div className="min-w-0">
              <p className="text-[12px] font-semibold text-ink-muted">{c.label}</p>
              <p className="font-display text-[22px] font-black leading-tight tracking-tight text-[var(--brand-ink)]">{c.value}</p>
              <p className="text-[11px] text-ink-muted">{c.sub}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Toolbar */}
      <div className="mt-3.5 flex flex-col gap-3 rounded-[14px] border border-[#e6ecf4] bg-white p-3 shadow-[0_8px_24px_rgba(15,23,42,0.04)] md:flex-row md:items-center">
        <div className="relative min-w-0 flex-1">
          <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[#6b7a9a]" aria-hidden="true" />
          <Input
            className="h-11 rounded-[10px] border-[#e3eaf3] bg-[#f8fafd] pl-10 text-[13px] font-medium text-[var(--brand-ink)] placeholder:text-ink-muted focus-visible:border-[var(--brand)] focus-visible:bg-white focus-visible:ring-0"
            aria-label={t("billing.search.placeholder")} placeholder={t("billing.search.placeholder")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {/* extra filter: suppliers (in) / types (out) */}
        <Select value={extraF} onValueChange={setExtraF}>
          <SelectTrigger aria-label={mode === "in" ? t("inventory.movement.supplier") : t("inventory.page.type")} className="h-11 w-full rounded-[10px] border-[#e3eaf3] text-[13px] font-semibold md:w-44">
            <SelectValue placeholder={mode === "in" ? t("inventory.filter.allSuppliers") : t("inventory.filter.allTypes")} />
          </SelectTrigger>
          <SelectContent>
            {mode === "in" ? (
              <>
                <SelectItem value="all">{t("inventory.filter.allSuppliers")}</SelectItem>
                {suppliers.map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
              </>
            ) : (
              <>
                <SelectItem value="all">{t("inventory.filter.allTypes")}</SelectItem>
                <SelectItem value="packed">{t("inventory.type.packed")}</SelectItem>
                <SelectItem value="loose">{t("inventory.type.loose")}</SelectItem>
              </>
            )}
          </SelectContent>
        </Select>

        {/* status filter */}
        <Select value={statusF} onValueChange={setStatusF}>
          <SelectTrigger aria-label={t("inventory.col.status")} className="h-11 w-full rounded-[10px] border-[#e3eaf3] text-[13px] font-semibold md:w-40">
            <SelectValue placeholder={t("inventory.filter.allStatus")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("inventory.filter.allStatus")}</SelectItem>
            {mode === "in" ? (
              <>
                <SelectItem value="in">{t("inventory.stock.inStock")}</SelectItem>
                <SelectItem value="low">{t("inventory.stock.lowStock")}</SelectItem>
              </>
            ) : (
              <SelectItem value="out">{t("inventory.stock.outOfStock")}</SelectItem>
            )}
          </SelectContent>
        </Select>

        <Button
          onClick={() => openMove(mode)}
          style={{ background: mode === "in" ? "linear-gradient(180deg,var(--brand) 0%,var(--brand-strong) 100%)" : "linear-gradient(180deg,#e11d48 0%,#be123c 100%)" }}
          className="h-11 shrink-0 gap-1.5 rounded-[10px] px-5 text-[13px] font-bold text-white shadow-[0_8px_18px_rgba(15,23,42,0.12)] hover:opacity-95"
        >
          <Plus size={16} /> {mode === "in" ? "New Stock In" : "New Stock Out"}
        </Button>
      </div>

      {/* Table */}
      <div className="mt-3.5 overflow-hidden rounded-[14px] border border-[#e6ecf4] bg-white shadow-[0_8px_24px_rgba(15,23,42,0.04)]">
        <div className="app-table-scroll overflow-x-auto">
          <table className="w-full min-w-[880px] text-left text-[13px]">
            <thead>
              <tr className="border-b-2 border-[#e6ecf4] bg-[#f9fbfd] text-[11px] font-bold uppercase tracking-wide text-ink-muted">
                <th className="px-4 py-3 font-bold">{t("inventory.col.product")}</th>
                <th className="px-3 py-3 font-bold">{t("inventory.col.category")}</th>
                <th className="px-3 py-3 font-bold">{t("inventory.col.skuBarcode")}</th>
                <th className="px-3 py-3 font-bold">{t("inventory.col.unit")}</th>
                <th className="px-3 py-3 text-center font-bold">{t("inventory.col.stock")}</th>
                <th className="px-3 py-3 text-right font-bold">{t("inventory.col.stockValue")}</th>
                <th className="px-3 py-3 text-center font-bold">{t("inventory.col.action")}</th>
              </tr>
            </thead>
            <tbody>
              {(products.isLoading || inventory.isLoading) && rows.length === 0 ? (
                <tr><td colSpan={7} className="px-4 py-16 text-center text-sm text-[#536383]">{t("inventory.loading")}</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={7} className="px-4 py-16 text-center">
                  <p className="text-sm font-bold text-[#13274d]">{mode === "in" ? t("inventory.stock.noItems") : t("inventory.stock.nothingOut")}</p>
                  <p className="mt-1 text-xs text-[#536383]">{mode === "in" ? t("inventory.stock.addToSee") : t("inventory.stock.allHaveStock")}</p>
                </td></tr>
              ) : (
                pagedRows.map((row) => {
                  const p = row.item;
                  const cat = (p.category ?? "general").trim() || "general";
                  const brand = p.brand ?? p.aliases?.[0] ?? "";
                  const packBarcode = row.unit?.barcode ?? p.barcode ?? p.sku ?? "—";
                  return (
                    <tr key={row.key} className="border-b border-[#f1f4f8] last:border-0 transition-colors hover:bg-[#f9fbfe]">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <span className="grid h-9 w-9 shrink-0 place-items-center overflow-hidden rounded-[10px] bg-[#f4f7fb] text-lg">
                            {p.imageUrl ? <img src={p.imageUrl} alt="" className="h-full w-full object-contain" /> : productInitials(p.name)}
                          </span>
                          <div className="min-w-0">
                            <p className="truncate font-extrabold text-[#14284e]">{p.name}</p>
                            {/* The size is part of the row's identity here — two rows
                                of one product differ only by their packaging. */}
                            {row.unit ? <p className="truncate text-[11px] font-bold text-[var(--brand)]">{row.label}</p> : brand ? <p className="truncate text-[11px] text-ink-muted">{brand}</p> : null}
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-bold capitalize ${categoryBadge(cat)}`}>{translateCategory(cat, t)}</span>
                      </td>
                      <td className="px-3 py-3"><span className="font-mono text-[12px] text-[#45577a]">{packBarcode}</span></td>
                      <td className="px-3 py-3 capitalize text-[#45577a]">{row.label}</td>
                      <td className="px-3 py-3">
                        <div className="flex flex-col items-center gap-1">
                          <span className={`font-bold ${row.isOut ? "text-rose-600" : row.isLow ? "text-warning-ink" : "text-[#13274d]"}`}>{row.quantity}</span>
                          {row.isOut ? <StatusBadge tone="rose">{t("inventory.stock.outOfStock")}</StatusBadge> : row.isLow ? <StatusBadge tone="amber">{t("inventory.stock.lowStock")}</StatusBadge> : <StatusBadge tone="emerald">{t("inventory.stock.inStock")}</StatusBadge>}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right font-extrabold text-[#13274d]">{row.isOut ? "—" : rs(row.value)}</td>
                      <td className="px-3 py-3">
                        <div className="flex justify-center">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button className="grid h-8 w-8 place-items-center rounded-lg text-[#536383] transition-colors hover:bg-[#f1f4f8] data-[state=open]:bg-[#eef4ff] data-[state=open]:text-[var(--brand)]" aria-label={`Actions for ${p.name}${row.unit ? ` ${row.label}` : ""}`}>
                                <MoreVertical size={16} />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-40">
                              <DropdownMenuItem onClick={() => openMove("in", p.id, row.unitCode)}><PlusCircle size={14} className="mr-2 text-emerald-600" /> {t("inventory.stockIn")}</DropdownMenuItem>
                              <DropdownMenuItem onClick={() => openMove("out", p.id, row.unitCode)} disabled={row.quantity <= 0}><MinusCircle size={14} className="mr-2 text-rose-600" /> {t("inventory.stockOut")}</DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {rows.length > 0 && (
          <div className="flex flex-col items-center gap-3 border-t border-[#eef1f6] px-4 py-3 sm:grid sm:grid-cols-3 sm:gap-0">
            <p className="text-[12px] text-ink-muted sm:justify-self-start">
              Showing <span className="font-bold text-[#13274d]">{firstRow}</span> to <span className="font-bold text-[#13274d]">{lastRow}</span> of <span className="font-bold text-[#13274d]">{rows.length.toLocaleString("en-IN")}</span> {mode === "in" ? "items" : "out-of-stock items"}
            </p>
            <div className="sm:justify-self-center"><Pagination page={safePage} totalPages={totalPages} onChange={setPage} /></div>
            <span className="text-[11px] text-ink-muted sm:justify-self-end">{t("inventory.stock.perPage", { count: ROWS_PER_PAGE })}</span>
          </div>
        )}
      </div>

      <StockMovementDialog mode={moveMode} open={moveOpen} onOpenChange={setMoveOpen} initialProductId={movePreselect} initialUnitCode={movePreselectUnit} width={panelWidth} onResizeStart={onResizeStart} />
    </div>
  );
}

function StatusBadge({ tone, children }: { tone: "emerald" | "amber" | "rose"; children: React.ReactNode }) {
  const map = {
    emerald: "bg-emerald-100 text-emerald-700",
    amber: "bg-amber-100 text-amber-700",
    rose: "bg-rose-100 text-rose-700",
  } as const;
  const dot = { emerald: "bg-emerald-500", amber: "bg-amber-500", rose: "bg-rose-500" } as const;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-[7px] px-2 py-[3px] text-[11px] font-bold ${map[tone]}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${dot[tone]}`} />
      {children}
    </span>
  );
}

function Pagination({ page, totalPages, onChange }: { page: number; totalPages: number; onChange: (p: number) => void }) {
  const { t } = useAppLanguage();
  const pages: (number | "…")[] = [];
  if (totalPages <= 7) for (let i = 1; i <= totalPages; i++) pages.push(i);
  else {
    pages.push(1);
    if (page > 3) pages.push("…");
    for (let i = Math.max(2, page - 1); i <= Math.min(totalPages - 1, page + 1); i++) pages.push(i);
    if (page < totalPages - 2) pages.push("…");
    pages.push(totalPages);
  }
  return (
    <div className="flex items-center gap-1.5 lg:mouse:gap-1">
      <button onClick={() => onChange(Math.max(1, page - 1))} disabled={page <= 1} className="grid h-11 w-11 place-items-center rounded-lg border border-[#e3eaf3] text-[#536383] transition-colors hover:bg-[#f7f9fd] disabled:opacity-40 lg:mouse:h-8 lg:mouse:w-8" aria-label={t("inventory.counts.previous")}><ChevronLeft size={15} /></button>
      {pages.map((p, i) => p === "…" ? <span key={`e${i}`} className="px-1.5 text-[12px] text-ink-muted">…</span> : (
        <button key={p} onClick={() => onChange(p)} aria-current={p === page ? "page" : undefined}
            className={`grid h-11 min-w-11 place-items-center rounded-lg px-2 text-[12px] font-bold transition-colors lg:mouse:h-8 lg:mouse:min-w-8 ${p === page ? "bg-[var(--brand)] text-white shadow-[0_4px_10px_rgba(0,87,255,0.25)]" : "border border-[#e3eaf3] text-[#45577a] hover:bg-[#f7f9fd]"}`}>{p}</button>
      ))}
      <button onClick={() => onChange(Math.min(totalPages, page + 1))} disabled={page >= totalPages} className="grid h-11 w-11 place-items-center rounded-lg border border-[#e3eaf3] text-[#536383] transition-colors hover:bg-[#f7f9fd] disabled:opacity-40 lg:mouse:h-8 lg:mouse:w-8" aria-label={t("inventory.counts.next")}><ChevronRight size={15} /></button>
    </div>
  );
}
