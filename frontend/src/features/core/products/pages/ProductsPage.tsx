import { useDataExport } from "@/features/core/reports/DataExportProvider";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import {
  getListProductsQueryKey,
  loadProductsForExport,
  useCreateProduct,
  useDeleteProduct,
  useListProducts,
  useUpdateProduct,
  type Product,
} from "@/lib/api/client";
import { useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { formResolver } from "@/lib/form-resolver";
import { useOfflineStatus } from "@/features/core/sync";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Layers,
  MoreVertical,
  Package,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  XCircle,
} from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { openLabelPrintWindow } from "@/features/core/products/label-print";
import { BulkEditDialog } from "./components/BulkEditDialog";
import { BulkDeleteDialog } from "./components/BulkDeleteDialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useToast } from "@/hooks/use-toast";
import { useDebounce } from "@/hooks/use-debounce";
import { usePanelResize } from "@/hooks/use-panel-resize";
import { usePermission } from "@/features/core/staff/permissions";
import { OwnerPinModal } from "@/components/security/OwnerPinModal";
import { productInitials } from "@/features/core/billing/pages/components/BillingSearch";
import { createProductSearchIndex } from "@/features/core/products/product-search-index";
import {
  CATEGORIES,
  averageCost,
  fromBaseQty,
  isDeletedProduct,
  isInactiveProduct,
  isLowStock,
  isOutOfStock,
  needsOwnerPinForPrices,
  productDisplayUnit,
  productRetailPrice,
} from "./product-pricing";
import {
  findDraftProduct,
  formToInput,
  mergeDraftIntoProductForm,
  productFormSchema,
  productUpdateNeedsOwnerApproval,
  productToForm,
  readProductDraftEventDetail,
  type ProductFormData,
} from "./product-form-state";
import { activeInventorySellingUnits, packSizeLabel, productTracksStock } from "@/features/core/inventory/stock-display";
import { ProductFormPanel } from "./components/ProductFormPanel";
import { ImportProductsDialog } from "./components/ImportProductsDialog";
import { buildProductExportCsv, productExportFileName } from "@/features/core/products/export/product-export-csv";
import { offlineDB } from "@/lib/offline/db";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { useAuth } from "@/features/core/auth/useAuth";
import { TradeFocusStrip } from "@/components/shared";
import { canonicalCategory, translateCategory, useBusinessTypeKey } from "@/features/core/settings/business-types";
import { getShopProductsProfile } from "@/features/core/settings/shop-products";

const ROWS_PER_PAGE_OPTIONS = [10, 25, 50];

function rs(value: number | undefined | null) {
  return `₹${Number(value ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/* deterministic soft badge colour per category */
const CATEGORY_BADGE = [
  "bg-blue-50 text-blue-700",
  "bg-emerald-50 text-emerald-700",
  "bg-purple-50 text-purple-700",
  "bg-amber-50 text-amber-700",
  "bg-rose-50 text-rose-700",
  "bg-cyan-50 text-cyan-700",
  "bg-indigo-50 text-indigo-700",
  "bg-teal-50 text-teal-700",
];
/**
 * A product that was filed in a hurry and still needs finishing.
 *
 * Read from the data rather than a flag: an item added at the counter carries the price
 * it was sold at and nothing else, and a cost of zero is what every margin, profit and
 * valuation report will quietly get wrong until someone fills it in. That also catches
 * a typed-in product whose cost was skipped, which is the same job for the same reason.
 */
function needsDetails(product: Product): boolean {
  return averageCost(product) <= 0;
}

function categoryBadge(name: string) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xffff;
  return CATEGORY_BADGE[h % CATEGORY_BADGE.length];
}

export default function ProductsPage() {
  const requestExport = useDataExport();
  const { t } = useAppLanguage();
  // The sidebar already reached this screen under this trade's own word for it
  // ("Menu", "Medicines", "Parts"). What the page counts and what it says the
  // search box takes have to agree with that link.
  const tradeProfile = getShopProductsProfile(useBusinessTypeKey());
  const { toast } = useToast();
  const { shop } = useAuth();
  const [location, setLocation] = useLocation();
  const manageProducts = usePermission("manage_products");
  const belowMinPermission = usePermission("sell_below_minimum_price");
  const queryClient = useQueryClient();
  const { isOnline } = useOfflineStatus();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [stockFilter, setStockFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [page, setPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(10);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  // A refused save is shown IN the panel as well as in a toast: toasts here last
  // five seconds, and the refusals worth reading are the ones telling the shop what
  // to do before it can save at all.
  const [saveError, setSaveError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [starterHint, setStarterHint] = useState(false);
  const [pendingValues, setPendingValues] = useState<ProductFormData | null>(null);
  const [pinOpen, setPinOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Product | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [stayOpen, setStayOpen] = useState(true);
  const stayOpenRef = useRef(true);
  const { width: panelWidth, isResizing, isDesktop, onResizeStart } = usePanelResize("kirana:product-panel-width");
  const debouncedSearch = useDebounce(search.trim(), 150);
  const [localProductRows, setLocalProductRows] = useState<Product[]>([]);

  const products = useListProducts(undefined, {
    query: { placeholderData: (previousData: Product[] | undefined) => previousData ?? [], staleTime: 2 * 60_000 },
  });
  // `[]` is an authoritative, successfully loaded catalogue. Falling back to
  // every IndexedDB row when the server returns an empty list resurrects stale
  // products; use the direct DB paint only until the repository has resolved.
  const productRows = products.data === undefined ? localProductRows : products.data;

  const form = useForm<ProductFormData>({
    resolver: formResolver(productFormSchema),
    defaultValues: productToForm(),
  });

  useEffect(() => {
    let cancelled = false;
    const loadLocalProducts = async () => {
      const rows = await offlineDB.getAll<Product>("products").catch(() => []);
      if (!cancelled) setLocalProductRows(rows);
    };
    void loadLocalProducts();
    window.addEventListener("kirana:local-data-changed", loadLocalProducts);
    window.addEventListener("kirana:sync-queue-updated", loadLocalProducts);
    return () => {
      cancelled = true;
      window.removeEventListener("kirana:local-data-changed", loadLocalProducts);
      window.removeEventListener("kirana:sync-queue-updated", loadLocalProducts);
    };
  }, []);

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = event instanceof CustomEvent ? readProductDraftEventDetail(event.detail) : null;
      const draft = detail?.draft;
      if (!draft) return;
      if (!manageProducts.allowed) {
        toast({ title: t("products.toast.permissionDenied"), description: manageProducts.reason, variant: "destructive" });
        return;
      }
      const existingProduct = findDraftProduct(draft, productRows);
      const shouldMerge = Boolean(detail.merge || open);
      const base = shouldMerge ? form.getValues() : productToForm(existingProduct);
      const nextEditing = existingProduct ?? (shouldMerge ? editing : null);
      setEditing(nextEditing);
      form.reset(mergeDraftIntoProductForm(base, draft));
      setOpen(true);
      toast({
        title: shouldMerge ? t("products.toast.formUpdated") : nextEditing ? t("products.toast.editPrepared") : t("products.toast.draftPrepared"),
        description: t("products.toast.voiceFilled"),
      });
    };
    window.addEventListener("kirana:voice-product-draft", handler);
    return () => window.removeEventListener("kirana:voice-product-draft", handler);
  }, [editing, form, manageProducts.allowed, manageProducts.reason, open, productRows, toast]);

  useEffect(() => {
    const handler = (event: Event) => {
      const query = String((event as CustomEvent<{ query?: unknown }>).detail?.query ?? "").trim();
      if (!query) return;
      setSearch(query);
      setPage(1);
    };
    window.addEventListener("kirana:voice-product-search", handler);
    return () => window.removeEventListener("kirana:voice-product-search", handler);
  }, []);

  const createProduct = useCreateProduct({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListProductsQueryKey() });
        setPinOpen(false);
        setPendingValues(null);
        form.reset(productToForm());
        setSaveError(null);
        setOpen(stayOpenRef.current);
        toast(isOnline
          ? { title: t("products.toast.added") }
          : { title: t("products.toast.savedOffline"), description: t("products.toast.willSync") });
      },
      onError: (err: unknown) => {
        const message = err instanceof Error ? err.message : t("products.toast.checkRequired");
        setSaveError(message);
        toast({ title: t("products.toast.saveFailed"), description: message, variant: "destructive" });
      },
    },
  });

  const updateProduct = useUpdateProduct({
    mutation: {
      onSuccess: () => {
        setSaveError(null);
        queryClient.invalidateQueries({ queryKey: getListProductsQueryKey() });
        setOpen(false);
        setPinOpen(false);
        setPendingValues(null);
        setEditing(null);
        form.reset(productToForm());
        toast(isOnline
          ? { title: t("products.toast.updated") }
          : { title: t("products.toast.updatedOffline"), description: t("products.toast.changesWillSync") });
      },
      onError: (err: unknown) => {
        const message = err instanceof Error ? err.message : t("products.toast.checkRequired");
        setSaveError(message);
        toast({ title: t("products.toast.updateFailed"), description: message, variant: "destructive" });
      },
    },
  });

  const deleteProduct = useDeleteProduct({
    mutation: {
      onMutate: () => setDeleteError(null),
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListProductsQueryKey() });
        setDeleteTarget(null);
        setDeleteError(null);
        toast({ title: t("products.toast.recycledLocally") });
      },
      onError: (err: unknown) => {
        const message = err instanceof Error ? err.message : t("products.toast.checkRequired");
        setDeleteError(message);
        toast({ title: t("products.toast.deleteFailed"), description: message, variant: "destructive" });
      },
    },
  });

  const searchIndex = useMemo(() => createProductSearchIndex(productRows), [productRows]);
  const rows = useMemo(() => searchIndex.search(debouncedSearch, (product) => {
    if (isDeletedProduct(product)) return false;
    if (category !== "all" && (canonicalCategory(product.category) || "general") !== category) return false;
    if (statusFilter !== "all" && (statusFilter === "active" ? isInactiveProduct(product) : !isInactiveProduct(product))) return false;
    if (typeFilter !== "all" && (typeFilter === "loose" ? !product.isLooseItem : !!product.isLooseItem)) return false;
    if (stockFilter === "all") return true;
    if (!productTracksStock(product)) return false;
    const out = isOutOfStock(product);
    const low = isLowStock(product) && !out;
    if (stockFilter === "out") return out;
    if (stockFilter === "low") return low;
    return !out && !low;
  }), [searchIndex, category, statusFilter, stockFilter, typeFilter, debouncedSearch]);

  // Nothing on screen because a filter is hiding it is a different problem from a
  // shop that has not started yet, and only the second one needs a way in.
  const catalogueIsFiltered = Boolean(debouncedSearch)
    || category !== "all" || statusFilter !== "all" || stockFilter !== "all" || typeFilter !== "all";

  const stats = useMemo(() => {
    const all = productRows.filter((product) => !isDeletedProduct(product));
    const categories = new Set<string>();
    all.forEach((product) => categories.add(canonicalCategory(product.category) || "general"));
    return {
      total: all.length,
      lowStock: all.filter((p) => isLowStock(p) && Number(p.stockBaseQty ?? 0) > 0).length,
      outOfStock: all.filter(isOutOfStock).length,
      categories: categories.size,
    };
  }, [productRows]);

  /**
   * Filter by the categories this shop actually uses, not a fixed list. A shop
   * whose catalogue is "staples", "oils", "masala" could not filter to any of
   * them, while the stat card beside the filter counted them — so the control
   * silently covered a fraction of the catalogue. Seed defaults stay for a shop
   * with no products yet.
   */
  const categoryOptions = useMemo(() => {
    const used = new Set<string>();
    productRows
      .filter((product) => !isDeletedProduct(product))
      .forEach((product) => {
        const value = canonicalCategory(product.category);
        if (value) used.add(value);
      });
    const defaults = CATEGORIES.filter((item) => item !== "all");
    // Ordered by the words on screen, not by the stored key: in Hindi the two
    // orders have nothing to do with each other.
    return [...new Set([...used, ...(used.size === 0 ? defaults : [])])].sort((a, b) =>
      translateCategory(a, t).localeCompare(translateCategory(b, t), undefined, { sensitivity: "base" }));
  }, [productRows, t]);

  /* pagination */
  const totalPages = Math.max(1, Math.ceil(rows.length / rowsPerPage));
  useEffect(() => { setPage(1); }, [debouncedSearch, category, statusFilter, stockFilter, typeFilter, rowsPerPage]);
  const safePage = Math.min(page, totalPages);
  const pagedRows = rows.slice((safePage - 1) * rowsPerPage, safePage * rowsPerPage);
  const firstRow = rows.length === 0 ? 0 : (safePage - 1) * rowsPerPage + 1;
  const lastRow = Math.min(safePage * rowsPerPage, rows.length);

  // ── Bulk selection ─────────────────────────────────────────────
  // Selection is keyed by product id and survives pagination; a filter change
  // drops ids no longer visible so a hidden selection can't be edited blind.
  const visibleIds = useMemo(() => new Set(rows.map((product) => product.id)), [rows]);
  useEffect(() => {
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => visibleIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [visibleIds]);
  const selectedProducts = useMemo(
    () => rows.filter((product) => selectedIds.has(product.id)) as Array<Product & Record<string, unknown>>,
    [rows, selectedIds],
  );
  const pageAllSelected = pagedRows.length > 0 && pagedRows.every((product) => selectedIds.has(product.id));
  const toggleOne = (id: string) => setSelectedIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const togglePage = () => setSelectedIds((current) => {
    const next = new Set(current);
    if (pageAllSelected) pagedRows.forEach((product) => next.delete(product.id));
    else pagedRows.forEach((product) => next.add(product.id));
    return next;
  });
  // Some selected product sells near its minimum → bulk price change needs owner PIN.
  const bulkNeedsOwnerPin = useMemo(
    () => selectedProducts.some((product) => Number(product.minPricePerRateUnit ?? product.minimumSellingPrice ?? 0) > 0),
    [selectedProducts],
  );

  const isPending = createProduct.isPending || updateProduct.isPending;

  const openAdd = useCallback(() => {
    if (!manageProducts.allowed) {
      toast({ title: t("products.toast.permissionDenied"), description: manageProducts.reason, variant: "destructive" });
      return;
    }
    setEditing(null);
    form.reset(productToForm());
    setOpen(true);
  }, [form, manageProducts.allowed, manageProducts.reason, toast]);

  /**
   * The catalogue, in the format this shop's own Import dialog reads.
   *
   * Written for the second-branch case: export here, import there, rather than
   * retyping four hundred items. Nothing shop-specific travels — no ids, no stock
   * movements — so the file is safe to hand to another shop as-is.
   */
  const exportCatalogue = useCallback(async () => {
    // Deliberately NOT `productRows`: that list is capped for the screen, so a shop with
    // more products than the page limit would export a short file with nothing to say so.
    const rows = await loadProductsForExport();
    if (rows.length === 0) {
      toast({ title: t("products.toast.exportEmpty"), variant: "destructive" });
      return;
    }
    // The BOM is what stops Excel reading Hindi aliases as mojibake on a double-click;
    // the importer already strips one off the first header, so it round-trips.
    const blob = new Blob([`﻿${buildProductExportCsv(rows)}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = productExportFileName(shop?.name);
    anchor.click();
    URL.revokeObjectURL(url);
    toast({
      title: t("products.toast.exported"),
      description: t("products.toast.exportedDetail", { count: rows.length }),
    });
  }, [shop?.name, t, toast]);

  useEffect(() => {
    const [path, query = ""] = location.split("?");
    const browserQuery = typeof window === "undefined" ? "" : window.location.search.replace(/^\?/, "");
    if (path !== "/products") return;
    const params = new URLSearchParams(query || browserQuery);
    if (params.get("add") === "1") openAdd();
    if (params.get("import") === "1") setImportOpen(true);
    // A filter hint, so a screen that just added a few hundred products can land the shop
    // on the group it wants reviewed rather than on an undifferentiated list.
    const categoryHint = params.get("category")?.trim();
    if (categoryHint) setCategory(categoryHint);
    if (params.get("starter") === "1") setStarterHint(true);
    const handled = params.get("add") === "1" || params.get("import") === "1"
      || Boolean(categoryHint) || params.get("starter") === "1";
    if (!handled) return;
    setLocation("/products");
  }, [location, openAdd, setLocation]);

  const openEdit = (product: Product) => {
    if (!manageProducts.allowed) {
      toast({ title: t("products.toast.permissionDenied"), description: manageProducts.reason, variant: "destructive" });
      return;
    }
    setEditing(product);
    form.reset(productToForm(product));
    setOpen(true);
  };

  // Standard retail practice: a pack you need to count and reorder on its own is a
  // separate SKU, not a second stock bucket on one product. Retyping every field is what
  // pushed people toward "Other pack sizes" expecting a quantity there, so this copies
  // the catalogue details and clears only what must be unique to the new SKU.
  const duplicateProduct = (product: Product) => {
    if (!manageProducts.allowed) {
      toast({ title: t("products.toast.permissionDenied"), description: manageProducts.reason, variant: "destructive" });
      return;
    }
    const source = productToForm(product);
    // editing = null so this saves as a NEW product rather than overwriting the source.
    setEditing(null);
    form.reset({
      ...source,
      // The server rejects a duplicate active name, so the copy must arrive distinct.
      name: `${source.name} (copy)`,
      // A barcode identifies one physical pack; sharing it would make scans ambiguous.
      barcode: "",
      // A new SKU starts empty — stock is counted in, never copied.
      stockQuantity: 0,
      // These carry the SOURCE product's selling-unit database ids. formToInput reuses
      // previousDefault.id when the unitCode matches, which would attach another
      // product's units to this one. The unit is rebuilt from unit/packSize below.
      sellingUnits: [],
    });
    setOpen(true);
    toast({
      title: t("products.toast.copyReady"),
      description: t("products.toast.copyReadyHint"),
    });
  };

  const printLabel = (product: Product) => {
    if (!openLabelPrintWindow([product])) {
      toast({ title: t("products.toast.popupBlocked"), description: t("products.toast.popupBlockedPrice"), variant: "destructive" });
    }
  };

  function inputForValues(values: ProductFormData, ownerPin?: string, reason?: string) {
    const input = formToInput(values, ownerPin, reason);
    // The editor exposes a barcode, not a separate internal SKU. Preserve a custom SKU
    // instead of silently replacing it with the barcode every time an unrelated field is edited.
    if (editing?.sku && editing.sku !== editing.barcode) input.sku = editing.sku;
    return input;
  }

  function submitValues(values: ProductFormData, ownerPin?: string, reason?: string) {
    const input = inputForValues(values, ownerPin, reason);
    if (editing) {
      // optimistic-concurrency base = the server version this edit started from
      input.baseUpdatedAt = editing.updatedAt;
      updateProduct.mutate({ id: editing.id, data: input });
    } else {
      createProduct.mutate({ data: input });
    }
  }

  const onSubmit = (values: ProductFormData) => {
    const belowMin = needsOwnerPinForPrices(values.minimumSellingPrice, [values.sellingPrice, values.retailPrice, values.wholesalePrice]);
    if (belowMin && !belowMinPermission.allowed) {
      toast({ title: t("products.toast.permissionDenied"), description: belowMinPermission.reason, variant: "destructive" });
      return;
    }
    const protectedEdit = editing
      ? productUpdateNeedsOwnerApproval(editing, inputForValues(values))
      : true;
    if (!editing || belowMin || protectedEdit) {
      setPendingValues(values);
      setPinOpen(true);
      return;
    }
    submitValues(values);
  };

  return (
    <div
      className={`app-docked-page ${isResizing ? "" : "transition-[padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"}`}
      style={open && isDesktop ? { paddingRight: panelWidth + 24 } : undefined}
    >
      <TradeFocusStrip
        titleKey="products.trade.title"
        focusKey={tradeProfile.focusKey}
        links={tradeProfile.links}
        className="mb-3.5"
      />

      {/* ── Stat cards ── */}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-3.5 xl:grid-cols-4">
        <StatCard icon={<Package size={18} />} iconClass="bg-blue-50 text-blue-600" label={t(tradeProfile.totalLabelKey)} value={stats.total.toLocaleString("en-IN")} sub={t(tradeProfile.totalHintKey)} />
        <StatCard icon={<AlertTriangle size={18} />} iconClass="bg-amber-50 text-amber-600" label={t("products.stats.lowStock")} value={stats.lowStock.toLocaleString("en-IN")} sub={t("products.stats.lowStockHint")} />
        <StatCard icon={<XCircle size={18} />} iconClass="bg-rose-50 text-rose-600" label={t("products.stats.outOfStock")} value={stats.outOfStock.toLocaleString("en-IN")} sub={t("products.stats.outOfStockHint")} />
        <StatCard icon={<Layers size={18} />} iconClass="bg-violet-50 text-violet-600" label={t("products.stats.categories")} value={stats.categories.toLocaleString("en-IN")} sub={t("products.stats.categoriesHint")} />
      </div>

      {/* The starter catalog stocks a shop with items it may not carry. Say where to prune
          them, once, rather than leaving a shopkeeper to scroll several hundred rows. */}
      {starterHint && (
        <div className="mt-3.5 flex items-start gap-3 rounded-[14px] border border-[#d9e7fb] bg-[#f4f9ff] p-3" data-testid="starter-catalog-hint">
          <Layers size={16} className="mt-0.5 shrink-0 text-[var(--brand)]" aria-hidden="true" />
          <p className="min-w-0 flex-1 text-[12px] leading-5 text-[#344668]">
            <span className="font-bold">Starter items added.</span>{" "}
            Use the category filter to take one group at a time and delete anything you don't sell.
            Prices are starting values — correct them as you go.
          </p>
          <button
            className="shrink-0 text-[11px] font-bold text-[#536383] hover:underline"
            data-testid="starter-catalog-hint-dismiss"
            onClick={() => setStarterHint(false)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* ── Toolbar ── */}
      <div className="mt-3.5 flex flex-col gap-3 rounded-[14px] border border-[#e6ecf4] bg-white p-3 shadow-[0_8px_24px_rgba(15,23,42,0.04)] lg:flex-row lg:items-center">
        <div className="relative min-w-0 flex-1">
          <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[#6b7a9a]" aria-hidden="true" />
          <Input
            data-testid="input-search"
            aria-label={t(tradeProfile.searchPlaceholderKey)}
            className="h-11 rounded-[10px] border-[#e3eaf3] bg-[#f8fafd] pl-10 text-[13px] font-medium text-[var(--brand-ink)] placeholder:text-ink-muted focus-visible:border-[var(--brand)] focus-visible:bg-white focus-visible:ring-0"
            placeholder={t(tradeProfile.searchPlaceholderKey)}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <Select value={category} onValueChange={setCategory}>
          <SelectTrigger aria-label={t("products.filter.categoryLabel")} className="h-11 w-full rounded-[10px] border-[#e3eaf3] text-[13px] font-semibold capitalize lg:w-52" data-testid="select-category">
            {/* Render the label ourselves so the trigger reads the same words as
                the option does, instead of echoing the stored key ("finished_goods"). */}
            <SelectValue placeholder={t("products.filter.allCategories")}>
              {category === "all" ? t("products.filter.allCategories") : translateCategory(category, t)}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("products.filter.allCategories")}</SelectItem>
            {categoryOptions.map((item) => (
              <SelectItem key={item} value={item} className="capitalize">{translateCategory(item, t)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FiltersButton
          statusFilter={statusFilter}
          setStatusFilter={setStatusFilter}
          stockFilter={stockFilter}
          setStockFilter={setStockFilter}
          typeFilter={typeFilter}
          setTypeFilter={setTypeFilter}
        />
        <Button
          variant="outline"
          onClick={() => setImportOpen(true)}
          disabled={!manageProducts.allowed}
          className="hidden h-11 shrink-0 gap-1.5 rounded-[10px] px-4 text-[13px] font-bold lg:inline-flex"
        >
          <Upload size={16} /> Import
        </Button>
        <Button
          variant="outline"
          onClick={() => requestExport({ reportType: "products", format: "csv" }, exportCatalogue)}
          data-testid="button-export-products"
          className="hidden h-11 shrink-0 gap-1.5 rounded-[10px] px-4 text-[13px] font-bold lg:inline-flex"
        >
          <Download size={16} /> {t("products.list.export")}
        </Button>
        <Button
          data-testid="button-add-product"
          onClick={openAdd}
          disabled={!manageProducts.allowed}
          className="h-11 shrink-0 gap-1.5 rounded-[10px] px-5 text-[13px] font-bold shadow-[0_8px_18px_rgba(0,77,255,0.22)]"
        >
          <Plus size={16} /> Add Product
        </Button>
      </div>

      {/* ── Products table ── */}
      <div className="mt-3.5 overflow-hidden rounded-[14px] border border-[#e6ecf4] bg-white shadow-[0_8px_24px_rgba(15,23,42,0.04)]">
        <div className="space-y-2.5 p-2.5 lg:hidden">
          {products.isLoading && rows.length === 0 ? (
            <div className="py-12 text-center text-sm font-semibold text-ink-muted">{t("products.list.loading")}</div>
          ) : pagedRows.length === 0 ? (
            <div className="rounded-[16px] border border-dashed border-[#d8e2f1] px-4 py-12 text-center">
              <Package size={26} className="mx-auto text-ink-icon" />
              <div className="mt-2">
                <EmptyCatalogue
                  filtered={catalogueIsFiltered}
                  canManage={manageProducts.allowed}
                  onAdd={openAdd}
                  onImport={() => setImportOpen(true)}
                  onStarter={() => setLocation("/settings/setup?focus=products")}
                />
              </div>
            </div>
          ) : pagedRows.map((product) => {
            const defaultUnit = product.sellingUnits?.find((row) => row.isDefault) ?? product.sellingUnits?.[0];
            const unit = defaultUnit?.name ?? productDisplayUnit(product);
            const stockBase = Number(product.stockBaseQty ?? 0);
            const stock = defaultUnit?.conversionToBase
              ? Math.round((stockBase / defaultUnit.conversionToBase + Number.EPSILON) * 100) / 100
              : fromBaseQty(product.stockBaseQty, productDisplayUnit(product));
            const tracked = productTracksStock(product);
            const outOfStock = isOutOfStock(product);
            const low = isLowStock(product) && !outOfStock;
            const price = product.sellingPrice ?? product.defaultPricePerRateUnit;
            // The same sizes the table shows. A phone is the screen a counter
            // actually uses, so leaving them out here is where "how will I know
            // this comes in a 5 kg bag?" actually bites.
            const cardPacks = activeInventorySellingUnits(product);
            const cardAlternates = cardPacks.filter((row) => !row.isDefault);
            const cardPackCounts = tracked && product.packagingMode === "per_pack" && cardPacks.length > 1
              ? cardPacks.map((row) => `${Number(row.onHandQty ?? 0)} x ${packSizeLabel(row)}`)
              : [];
            return (
              <article key={product.id} className="rounded-[16px] border border-[#e4ebf4] bg-white p-3.5 shadow-[0_8px_24px_rgba(15,23,42,0.05)]">
                <div className="flex items-start gap-3">
                  <span className="grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-[13px] bg-[#f4f7fb] text-xl">
                    {product.imageUrl ? <img src={product.imageUrl} alt="" className="h-full w-full object-contain" /> : productInitials(product.name)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[14px] font-black text-[var(--brand-ink)]">
                      {product.name}
                      {needsDetails(product) && (
                        <span className="ml-1.5 rounded-full bg-amber-100 px-2 py-0.5 align-middle text-[10px] font-bold text-amber-800">
                          {t("products.badge.needsDetails")}
                        </span>
                      )}
                    </p>
                    <p className="mt-0.5 truncate text-[11px] font-semibold capitalize text-ink-muted">{product.category ? translateCategory(product.category, t) : t("products.filter.general")} · {unit}</p>
                    {cardAlternates.length > 0 && (
                      <p
                        className="mt-0.5 truncate text-[11px] font-semibold normal-case text-ink-muted"
                        data-testid={`card-pack-sizes-${product.id}`}
                      >
                        {summariseList(cardAlternates.map(packSizeLabel))}
                      </p>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <span className="text-[15px] font-black text-[var(--brand)]">{rs(price)}</span>
                      {!tracked ? <span className="text-xs text-slate-500">{t("inventory.stock.notCounted")}</span> : outOfStock ? <StatusPill tone="rose">{t("products.badge.outOfStockShort")}</StatusPill> : low ? <StatusPill tone="amber">{t("products.badge.lowStockShort")}</StatusPill> : <StatusPill tone="emerald">{stock} available</StatusPill>}
                    </div>
                    {cardPackCounts.length > 0 && (
                      <p
                        className="mt-1 truncate text-[11px] font-semibold text-ink-muted"
                        data-testid={`card-pack-stock-${product.id}`}
                      >
                        {summariseList(cardPackCounts)}
                      </p>
                    )}
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button className="grid h-11 w-11 shrink-0 place-items-center rounded-[12px] border border-[#dfe7f2] text-[#405273]" aria-label={`Actions for ${product.name}`}><MoreVertical size={17} /></button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-44">
                      <DropdownMenuItem onClick={() => openEdit(product)}><Pencil size={14} className="mr-2" /> {t("products.action.edit")}</DropdownMenuItem>
                      <DropdownMenuItem onClick={() => duplicateProduct(product)}><Copy size={14} className="mr-2" /> {t("products.action.duplicate")}</DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setLocation(`/products/${product.id}/pricing`)}><Layers size={14} className="mr-2" /> {t("products.action.customerPricing")}</DropdownMenuItem>
                      <DropdownMenuItem onClick={() => printLabel(product)}><Tag size={14} className="mr-2" /> {t("products.action.printLabel")}</DropdownMenuItem>
                      <DropdownMenuItem
                        className="text-destructive focus:text-destructive"
                        onClick={() => {
                          if (!manageProducts.allowed) {
                            toast({ title: t("products.toast.permissionDenied"), description: manageProducts.reason, variant: "destructive" });
                            return;
                          }
                          setDeleteError(null);
                          setDeleteTarget(product);
                        }}
                      ><Trash2 size={14} className="mr-2" /> {t("products.action.recycle")}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </article>
            );
          })}
        </div>
        <div className="app-table-scroll hidden overflow-x-auto lg:block">
          <table className="w-full min-w-[920px] text-left text-[13px]">
            <thead>
              <tr className="border-b-2 border-[#e6ecf4] bg-[#f9fbfd] text-[11px] font-bold uppercase tracking-wide text-ink-muted">
                <th className="px-3 py-3">
                  <input
                    type="checkbox"
                    aria-label={t("products.list.selectAll")}
                    data-testid="bulk-select-page"
                    className="h-4 w-4 cursor-pointer accent-[var(--brand)]"
                    checked={pageAllSelected}
                    onChange={togglePage}
                  />
                </th>
                <th className="px-4 py-3 font-bold">{t("products.col.product")}</th>
                <th className="px-3 py-3 font-bold">{t("products.col.category")}</th>
                <th className="px-3 py-3 font-bold">{t("products.col.skuBarcode")}</th>
                <th className="px-3 py-3 font-bold">{t("products.col.unit")}</th>
                <th className="px-3 py-3 text-right font-bold">{t("products.col.mrp")}</th>
                <th className="px-3 py-3 text-right font-bold">{t("products.col.costPrice")}</th>
                <th className="px-3 py-3 text-right font-bold">{t("products.col.sellingPrice")}</th>
                <th className="px-3 py-3 text-center font-bold">{t("products.col.stock")}</th>
                <th className="px-3 py-3 text-center font-bold">{t("products.col.action")}</th>
              </tr>
            </thead>
            <tbody>
              {products.isLoading && rows.length === 0 ? (
                <tr><td colSpan={10} className="px-4 py-16 text-center text-sm text-[#536383]">{t("products.list.loading")}</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={10} className="px-4 py-16 text-center">
                  <EmptyCatalogue
                    filtered={catalogueIsFiltered}
                    canManage={manageProducts.allowed}
                    onAdd={openAdd}
                    onImport={() => setImportOpen(true)}
                    onStarter={() => setLocation("/settings/setup?focus=products")}
                  />
                </td></tr>
              ) : (
                pagedRows.map((product) => {
                  const defaultSellingUnit = product.sellingUnits?.find((row) => row.isDefault) ?? product.sellingUnits?.[0];
                  const unit = defaultSellingUnit?.name ?? productDisplayUnit(product);
                  const stockBase = Number(product.stockBaseQty ?? 0);
                  const stock = defaultSellingUnit?.conversionToBase
                    ? Math.round((stockBase / defaultSellingUnit.conversionToBase + Number.EPSILON) * 100) / 100
                    : fromBaseQty(product.stockBaseQty, productDisplayUnit(product));
                  const tracked = productTracksStock(product);
                  const outOfStock = isOutOfStock(product);
                  const low = isLowStock(product) && !outOfStock;
                  const cat = (product.category ?? "general").trim() || "general";
                  const brandLine = product.brand ?? product.aliases?.[0] ?? "";
                  // No fallback to the selling price. MRP is a printed, legally
                  // meaningful ceiling, so quietly showing the selling price under
                  // this heading told the shopkeeper an MRP was set when it was
                  // not — and left no way to find the products still missing one.
                  const mrp = product.mrp && product.mrp > 0 ? product.mrp : null;
                  /**
                   * The other sizes this product is sold in.
                   *
                   * The catalogue showed the default pack and nothing else, so a shop
                   * selling atta as a 1 kg packet AND a 5 kg bag could not tell the two
                   * apart from any list — the only way to find out was to open the
                   * product. Sizes go under the unit; when each size is counted on its
                   * own, its count goes under the total, because that is the number the
                   * shelf actually has.
                   */
                  const packUnits = activeInventorySellingUnits(product);
                  const alternatePacks = packUnits.filter((row) => !row.isDefault);
                  const perPackCounts = tracked && product.packagingMode === "per_pack" && packUnits.length > 1
                    ? packUnits.map((row) => `${Number(row.onHandQty ?? 0)} x ${packSizeLabel(row)}`)
                    : [];
                  return (
                    <tr key={product.id} className={`border-b border-[#f1f4f8] last:border-0 transition-colors hover:bg-[#f9fbfe] ${selectedIds.has(product.id) ? "bg-[#f3f8ff]" : ""}`} data-testid={`row-product-${product.id}`}>
                      <td className="px-3 py-3">
                        <input
                          type="checkbox"
                          aria-label={`Select ${product.name}`}
                          data-testid={`bulk-select-${product.id}`}
                          className="h-4 w-4 cursor-pointer accent-[var(--brand)]"
                          checked={selectedIds.has(product.id)}
                          onChange={() => toggleOne(product.id)}
                        />
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <span className="grid h-9 w-9 shrink-0 place-items-center overflow-hidden rounded-[10px] bg-[#f4f7fb] text-lg">
                            {product.imageUrl ? (
                              <img src={product.imageUrl} alt="" className="h-full w-full object-contain" />
                            ) : (
                              productInitials(product.name)
                            )}
                          </span>
                          <div className="min-w-0">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <p className="truncate font-extrabold text-[#14284e]">{product.name}</p>
                              {needsDetails(product) && (
                                <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                                  {t("products.badge.needsDetails")}
                                </span>
                              )}
                            </div>
                            {brandLine && <p className="truncate text-[11px] text-ink-muted">{brandLine}</p>}
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        {/* The colour is keyed on the STORED value so a product keeps its
                            chip colour when the counter switches language. */}
                        <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-bold capitalize ${categoryBadge(cat)}`}>
                          {translateCategory(cat, t)}
                        </span>
                      </td>
                      <td className="px-3 py-3"><span className="font-mono text-[12px] text-[#45577a]">{product.barcode ?? product.sku ?? "—"}</span></td>
                      <td className="px-3 py-3 capitalize text-[#45577a]">
                        {unit}
                        {alternatePacks.length > 0 && (
                          <p
                            className="mt-0.5 text-[11px] font-semibold normal-case text-ink-muted"
                            data-testid={`pack-sizes-${product.id}`}
                          >
                            {summariseList(alternatePacks.map(packSizeLabel))}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right font-semibold text-[#45577a]">{mrp === null ? <span className="text-ink-muted">—</span> : rs(mrp)}</td>
                      <td className="px-3 py-3 text-right font-semibold text-[#45577a]">{rs(averageCost(product))}</td>
                      <td className="px-3 py-3 text-right font-extrabold text-[#13274d]">{rs(product.sellingPrice ?? product.defaultPricePerRateUnit)}</td>
                      {/* Stock + status underneath, centered */}
                      <td className="px-3 py-3">
                        <div className="flex flex-col items-center gap-1">
                          <span className={`font-bold ${outOfStock ? "text-danger-ink" : low ? "text-warning-ink" : "text-[#13274d]"}`}>{tracked ? stock : "—"}</span>
                          {perPackCounts.length > 0 && (
                            <p
                              className="text-center text-[10.5px] font-semibold leading-tight text-ink-muted"
                              data-testid={`pack-stock-${product.id}`}
                            >
                              {summariseList(perPackCounts)}
                            </p>
                          )}
                          {!tracked ? (
                            <span className="text-xs text-ink-muted">{t("inventory.stock.notCounted")}</span>
                          ) : outOfStock ? (
                            <StatusPill tone="rose">{t("products.badge.outOfStock")}</StatusPill>
                          ) : low ? (
                            <StatusPill tone="amber">{t("products.badge.lowStock")}</StatusPill>
                          ) : (
                            <StatusPill tone="emerald">{t("products.badge.inStock")}</StatusPill>
                          )}
                        </div>
                      </td>
                      {/* Actions — three-dot menu */}
                      <td className="px-3 py-3">
                        <div className="flex justify-center">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              className="grid h-8 w-8 place-items-center rounded-lg text-[#536383] transition-colors hover:bg-[#f1f4f8] data-[state=open]:bg-[#eef4ff] data-[state=open]:text-[var(--brand)]"
                              aria-label={`Actions for ${product.name}`}
                            >
                              <MoreVertical size={16} />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-40">
                            <DropdownMenuItem onClick={() => openEdit(product)}>
                              <Pencil size={14} className="mr-2" /> Edit
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => duplicateProduct(product)}>
                              <Copy size={14} className="mr-2" /> Duplicate
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setLocation(`/products/${product.id}/pricing`)}>
                              <Layers size={14} className="mr-2" /> Pricing
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => printLabel(product)}>
                              <Tag size={14} className="mr-2" /> Print label
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              className="text-destructive focus:text-destructive"
                              onClick={() => {
                                if (!manageProducts.allowed) {
                                  toast({ title: t("products.toast.permissionDenied"), description: manageProducts.reason, variant: "destructive" });
                                  return;
                                }
                                setDeleteTarget(product);
                              }}
                            >
                              <Trash2 size={14} className="mr-2" /> Delete
                            </DropdownMenuItem>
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

        {/* Pagination */}
        {rows.length > 0 && (
          <div className="flex flex-col items-center gap-3 border-t border-[#eef1f6] px-4 py-3 sm:grid sm:grid-cols-3 sm:gap-0">
            <p className="text-[12px] text-ink-muted sm:justify-self-start">
              Showing <span className="font-bold text-[#13274d]">{firstRow}</span> to <span className="font-bold text-[#13274d]">{lastRow}</span> of <span className="font-bold text-[#13274d]">{rows.length.toLocaleString("en-IN")}</span> products
            </p>
            <div className="sm:justify-self-center">
              <Pagination page={safePage} totalPages={totalPages} onChange={setPage} />
            </div>
            <div className="flex items-center gap-1.5 sm:justify-self-end">
              <span className="text-[12px] text-ink-muted">{t("products.rowsPerPage")}</span>
              <Select value={String(rowsPerPage)} onValueChange={(v) => setRowsPerPage(Number(v))}>
                <SelectTrigger aria-label={t("products.rowsPerPage")} className="h-8 w-[68px] rounded-lg border-[#e3eaf3] text-[12px] font-semibold"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {ROWS_PER_PAGE_OPTIONS.map((n) => <SelectItem key={n} value={String(n)}>{n}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
        )}
      </div>

      {/* max-w-xl, not md: a third action does not fit 448px beside the count on a
          phone, and the group wraps rather than pushing Delete off the edge. */}
      {selectedIds.size > 0 && (
        <div className="fixed inset-x-0 bottom-4 z-50 mx-auto flex w-[calc(100%-2rem)] max-w-xl flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border border-[#d6e2f5] bg-white px-4 py-3 shadow-[0_16px_40px_rgba(15,40,90,0.18)]" data-testid="bulk-action-bar">
          <span className="text-sm font-bold text-[#13274d]">{selectedIds.size} selected</span>
          <button className="text-xs font-semibold text-[#536383] hover:underline" onClick={() => setSelectedIds(new Set())}>{t("products.filter.clear")}</button>
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => openLabelPrintWindow(selectedProducts) || toast({ title: t("products.toast.popupBlocked"), description: t("products.toast.popupBlockedLabels"), variant: "destructive" })}>
              <Tag size={14} className="mr-1" />Labels
            </Button>
            <Button
              size="sm"
              data-testid="bulk-edit-open"
              onClick={() => {
                if (!manageProducts.allowed) { toast({ title: t("products.toast.permissionDenied"), description: manageProducts.reason, variant: "destructive" }); return; }
                setBulkOpen(true);
              }}
            >
              <SlidersHorizontal size={14} className="mr-1" />Bulk edit
            </Button>
            <Button
              size="sm"
              variant="destructive"
              data-testid="bulk-delete-open"
              onClick={() => {
                if (!manageProducts.allowed) { toast({ title: t("products.toast.permissionDenied"), description: manageProducts.reason, variant: "destructive" }); return; }
                setBulkDeleteOpen(true);
              }}
            >
              <Trash2 size={14} className="mr-1" />Delete
            </Button>
          </div>
        </div>
      )}

      <BulkEditDialog
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        products={selectedProducts}
        requiresOwnerPin={bulkNeedsOwnerPin}
        onDone={() => { setSelectedIds(new Set()); queryClient.invalidateQueries({ queryKey: getListProductsQueryKey() }); }}
      />

      <BulkDeleteDialog
        open={bulkDeleteOpen}
        onOpenChange={setBulkDeleteOpen}
        products={selectedProducts}
        // Deliberately does NOT clear the selection: deleted rows leave `rows`, and the
        // visible-ids effect above drops them on its own. What survives is exactly the
        // rows that failed, still ticked, ready to retry.
        onDone={() => queryClient.invalidateQueries({ queryKey: getListProductsQueryKey() })}
      />

      <ProductFormPanel
        open={open}
        editing={editing}
        form={form}
        isPending={isPending}
        stayOpen={stayOpen}
        width={panelWidth}
        onResizeStart={onResizeStart}
        onStayOpenChange={(v) => { setStayOpen(v); stayOpenRef.current = v; }}
        onOpenChange={(next) => { if (!next) setSaveError(null); setOpen(next); }}
        onSubmit={onSubmit}
        saveError={saveError}
      />

      <ImportProductsDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={() => queryClient.invalidateQueries({ queryKey: getListProductsQueryKey() })}
      />

      <OwnerPinModal
        open={Boolean(deleteTarget)}
        title={t("products.action.moveToRecycleBin")}
        description={`Delete ${deleteTarget?.name ?? "this product"}? This is a soft delete and can be restored from recycle bin.`}
        confirmLabel={t("products.action.moveToRecycleBinShort")}
        reasonRequired
        loading={deleteProduct.isPending}
        error={deleteError}
        onCancel={() => {
          if (!deleteProduct.isPending) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onConfirm={async ({ ownerPin, reason }) => {
          if (!deleteTarget) return;
          try {
            await deleteProduct.mutateAsync({ id: deleteTarget.id, ownerPin, reason });
          } catch {
            // React Query's onError keeps the dialog open and renders the cause.
          }
        }}
      />
      <OwnerPinModal
        open={pinOpen}
        onCancel={() => setPinOpen(false)}
        title={editing ? t("products.toast.ownerApprovalRequired") : t("products.toast.ownerPasswordRequired")}
        description={editing ? "Stock, pricing, tax, barcode, packaging and compliance changes need owner approval." : "Creating a new product changes the shop catalogue, so owner password/PIN is required."}
        confirmLabel={editing ? t("products.toast.approveUpdate") : t("products.action.createProduct")}
        loading={isPending}
        onConfirm={({ ownerPin, reason }) => {
          if (!pendingValues) return;
          submitValues(pendingValues, ownerPin, reason);
        }}
      />
    </div>
  );
}

/* ── Stat card ── */
function StatCard({ icon, iconClass, label, value, sub }: { icon: React.ReactNode; iconClass: string; label: string; value: string; sub: string }) {
  return (
    <div className="flex min-h-[92px] items-center gap-2.5 rounded-[14px] border border-[#e6ecf4] bg-white p-3 shadow-[0_8px_24px_rgba(15,23,42,0.04)] sm:gap-3.5 sm:p-4">
      <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-[11px] sm:h-11 sm:w-11 sm:rounded-[12px] ${iconClass}`}>{icon}</span>
      <div className="min-w-0">
        <p className="text-[11px] font-semibold leading-tight text-ink-muted sm:text-[12px]">{label}</p>
        <p className="font-display text-[20px] font-black leading-tight tracking-tight text-[var(--brand-ink)] sm:text-[22px]">{value}</p>
        <p className="hidden text-[11px] text-ink-muted sm:block">{sub}</p>
      </div>
    </div>
  );
}

/**
 * A short list, with the rest counted rather than printed.
 *
 * These sit in two of the narrowest columns in the catalogue. A shop selling rice
 * in four sizes ran the line past the table's width and pushed the actions column
 * off the side; the point is to show that a product HAS other sizes, which the
 * first few make just as well as all of them.
 */
function summariseList(entries: string[], limit = 3): string {
  if (entries.length <= limit) return entries.join(" · ");
  return `${entries.slice(0, limit).join(" · ")} +${entries.length - limit}`;
}

/**
 * What to show a shop that has no products yet.
 *
 * "Add a product or clear filters" was the only thing on offer here, so the screen
 * where a shopkeeper feels the pain of typing in a whole shop never mentioned the
 * two ways out of it: the ready-made list for their trade, and importing a sheet
 * they already have. Both existed — the starter catalog two levels deep in
 * Settings, the importer behind a toolbar button — and neither was findable from
 * the empty catalogue itself. A filtered-to-nothing list is a different problem
 * and keeps its own wording, since the products are there and the filter is hiding
 * them.
 */
function EmptyCatalogue({
  filtered,
  canManage,
  onAdd,
  onImport,
  onStarter,
}: {
  filtered: boolean;
  canManage: boolean;
  onAdd: () => void;
  onImport: () => void;
  onStarter: () => void;
}) {
  const { t } = useAppLanguage();
  if (filtered) {
    return (
      <>
        <p className="text-sm font-black text-[var(--brand-ink)]">{t("products.list.emptyTitle")}</p>
        <p className="mt-1 text-xs text-ink-muted">{t("products.list.emptyHintFilters")}</p>
      </>
    );
  }
  return (
    <div className="mx-auto max-w-md">
      <p className="text-sm font-black text-[var(--brand-ink)]">{t("products.list.emptyStartTitle")}</p>
      <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-ink-muted">{t("products.list.emptyStartHint")}</p>
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        <Button size="sm" onClick={onStarter} disabled={!canManage} data-testid="empty-starter-catalog" className="gap-1.5 font-bold">
          <Sparkles size={14} /> {t("products.list.emptyStarterCta")}
        </Button>
        <Button size="sm" variant="outline" onClick={onImport} disabled={!canManage} data-testid="empty-import" className="gap-1.5 font-bold">
          <Upload size={14} /> {t("products.list.emptyImportCta")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onAdd} disabled={!canManage} data-testid="empty-add-one" className="gap-1.5 font-bold">
          <Plus size={14} /> {t("products.list.emptyAddCta")}
        </Button>
      </div>
    </div>
  );
}

function StatusPill({ tone, children }: { tone: "emerald" | "amber" | "rose"; children: React.ReactNode }) {
  const map = { emerald: "bg-emerald-100 text-emerald-700", amber: "bg-amber-100 text-amber-700", rose: "bg-rose-100 text-rose-700" } as const;
  const dot = { emerald: "bg-emerald-500", amber: "bg-amber-500", rose: "bg-rose-500" } as const;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-[7px] px-2 py-[3px] text-[11px] font-bold ${map[tone]}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${dot[tone]}`} />
      {children}
    </span>
  );
}

/* ── Filters popover ── */
function FiltersButton({
  statusFilter, setStatusFilter, stockFilter, setStockFilter, typeFilter, setTypeFilter,
}: {
  statusFilter: string; setStatusFilter: (v: string) => void;
  stockFilter: string; setStockFilter: (v: string) => void;
  typeFilter: string; setTypeFilter: (v: string) => void;
}) {
  const { t } = useAppLanguage();
  const activeCount = [statusFilter !== "all", stockFilter !== "all", typeFilter !== "all"].filter(Boolean).length;
  const clearAll = () => { setStatusFilter("all"); setStockFilter("all"); setTypeFilter("all"); };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          data-testid="button-filters"
          className="relative flex h-11 shrink-0 items-center gap-2 rounded-[10px] border border-[#e3eaf3] bg-white px-4 text-[13px] font-semibold text-[#3a4a6b] transition-colors hover:bg-[#f7f9fd] data-[state=open]:border-[var(--brand)]"
        >
          <SlidersHorizontal size={14} className="text-[#6b7a9a]" />
          Filters
          {activeCount > 0 && (
            <span className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-[var(--brand)] px-1 text-[10px] font-black text-white">{activeCount}</span>
          )}
          <ChevronDown size={14} className="text-[#6b7a9a]" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[264px] p-0">
        <div className="flex items-center justify-between border-b border-[#eef1f6] px-4 py-2.5">
          <span className="text-[13px] font-black text-[#13274d]">{t("products.filter.title")}</span>
          <button onClick={clearAll} disabled={activeCount === 0} className="text-[12px] font-bold text-[var(--brand)] transition-colors disabled:text-[#9aa6bb]">{t("products.filter.clearAll")}</button>
        </div>
        <div className="space-y-4 p-4">
          <FilterGroup label={t("products.filter.stock")} value={stockFilter} onChange={setStockFilter} options={[["all", "All"], ["in", "In Stock"], ["low", "Low Stock"], ["out", "Out of Stock"]]} />
          <FilterGroup label={t("products.filter.itemType")} value={typeFilter} onChange={setTypeFilter} options={[["all", "All"], ["packed", t("products.filter.packed")], ["loose", t("products.filter.loose")]]} />
          <FilterGroup label={t("products.filter.status")} value={statusFilter} onChange={setStatusFilter} options={[["all", "All"], ["active", t("products.filter.active")], ["inactive", t("products.filter.inactive")]]} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

function FilterGroup({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  const { t } = useAppLanguage();
  return (
    <div>
      <p className="mb-2 text-[11px] font-bold uppercase tracking-wide text-ink-muted">{label}</p>
      <div className="flex flex-wrap gap-1.5">
        {options.map(([v, l]) => (
          <button
            key={v}
            onClick={() => onChange(v)}
            className={`rounded-full border px-3 py-1 text-[12px] font-semibold transition-colors ${
              value === v ? "border-[var(--brand)] bg-[var(--brand)] text-white" : "border-[#e3eaf3] bg-white text-[#45577a] hover:bg-[#f7f9fd]"
            }`}
          >
            {l}
          </button>
        ))}
      </div>
    </div>
  );
}

/* ── Pagination ── */
function Pagination({ page, totalPages, onChange }: { page: number; totalPages: number; onChange: (p: number) => void }) {
  const { t } = useAppLanguage();
  const pages: (number | "…")[] = [];
  if (totalPages <= 7) {
    for (let i = 1; i <= totalPages; i++) pages.push(i);
  } else {
    pages.push(1);
    if (page > 3) pages.push("…");
    for (let i = Math.max(2, page - 1); i <= Math.min(totalPages - 1, page + 1); i++) pages.push(i);
    if (page < totalPages - 2) pages.push("…");
    pages.push(totalPages);
  }
  return (
    <div className="flex items-center gap-1.5 lg:mouse:gap-1">
      <button onClick={() => onChange(Math.max(1, page - 1))} disabled={page <= 1} className="grid h-11 w-11 place-items-center rounded-lg border border-[#e3eaf3] text-[#536383] transition-colors hover:bg-[#f7f9fd] disabled:opacity-40 lg:mouse:h-8 lg:mouse:w-8" aria-label={t("products.previousPage")}>
        <ChevronLeft size={15} />
      </button>
      {pages.map((p, i) =>
        p === "…" ? (
          <span key={`e${i}`} className="px-1.5 text-[12px] text-ink-muted">…</span>
        ) : (
          <button
            key={p}
            onClick={() => onChange(p)}
            aria-current={p === page ? "page" : undefined}
            className={`grid h-11 min-w-11 place-items-center rounded-lg px-2 text-[12px] font-bold transition-colors lg:mouse:h-8 lg:mouse:min-w-8 ${
              p === page ? "bg-[var(--brand)] text-white shadow-[0_4px_10px_rgba(0,87,255,0.25)]" : "border border-[#e3eaf3] text-[#45577a] hover:bg-[#f7f9fd]"
            }`}
          >
            {p}
          </button>
        ),
      )}
      <button onClick={() => onChange(Math.min(totalPages, page + 1))} disabled={page >= totalPages} className="grid h-11 w-11 place-items-center rounded-lg border border-[#e3eaf3] text-[#536383] transition-colors hover:bg-[#f7f9fd] disabled:opacity-40 lg:mouse:h-8 lg:mouse:w-8" aria-label={t("products.nextPage")}>
        <ChevronRight size={15} />
      </button>
    </div>
  );
}
