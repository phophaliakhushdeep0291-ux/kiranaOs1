import { useEffect, useMemo, useState, type ReactNode } from "react";
import { format } from "date-fns";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import {
  ArrowDownRight,
  ArrowUpRight,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  CircleDollarSign,
  CreditCard,
  Eye,
  Filter,
  PackageCheck,
  Plus,
  RotateCcw,
  Search,
  ShoppingBag,
  Trash2,
  Undo2,
} from "lucide-react";
import { Area, AreaChart, Cell, Pie, PieChart, ResponsiveContainer } from "recharts";
import { Button } from "@/components/ui/button";
import { OwnerPinModal } from "@/components/security/OwnerPinModal";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Field, Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { PageShell, SyncBadge } from "@/components/shared";
import { useListBills } from "@/features/core/bills/queries";
import { useListCustomers } from "@/features/core/customers/queries";
import { useListProducts } from "@/features/core/products/queries";
import { cancelPurchaseReturn, listPurchaseReturns, type PurchaseReturn } from "@/features/core/purchases/purchase-orders-api";
import { ReturnDialog, type ReturnLineInput } from "@/features/core/returns/components/ReturnDialog";
import { dedupeBillsForDisplay } from "@/features/core/sync/bill-reconciliation";
import { useOfflineStatus } from "@/features/core/sync";
import { offlineDB } from "@/lib/offline/db";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { translateCategory } from "@/features/core/settings/business-types";
import { returnProductKey, returnProducts } from "../return-products";
import type { Bill } from "@/types/api";

type RecordLike = Record<string, unknown>;
type ReturnTab = "sales" | "purchase";
type ReturnStatus = "all" | "completed" | "pending" | "cancelled";
type ReturnModeFilter = "all" | "cash" | "upi" | "bank" | "udhar" | "gift_card";

interface ReturnRegisterData {
  bills: Bill[];
  items: RecordLike[];
}

interface ReturnRow {
  bill: Bill;
  id: string;
  type: ReturnTab;
  reference: string;
  customer: string;
  mobile: string;
  createdAt: string;
  dateKey: string;
  itemCount: number;
  quantity: number;
  amount: number;
  mode: "cash" | "upi" | "bank" | "udhar" | "gift_card" | "credit_note";
  status: "completed" | "pending" | "cancelled";
  items: RecordLike[];
  purchaseReturn?: PurchaseReturn;
}

const PANEL = "overflow-hidden rounded-[9px] border border-[#e2e9f3] bg-white shadow-[0_5px_18px_rgba(31,60,110,0.045)]";
const MODE_META = {
  cash: { label: "Cash", color: "#24b75a" },
  upi: { label: "UPI", color: "var(--brand)" },
  bank: { label: "Bank", color: "#6366f1" },
  udhar: { label: "Credit (Udhar)", color: "#7c4df1" },
  gift_card: { label: "Store Credit", color: "#0f9f78" },
  credit_note: { label: "Credit Note", color: "#f5a30a" },
} as const;
const RETURN_STATUS_META = {
  completed: { label: "Completed", cls: "border-[#c9efd5] bg-[#eaf9ef] text-success-ink" },
  pending: { label: "Pending", cls: "border-[#ffdda8] bg-[#fff3e1] text-warning-ink" },
  cancelled: { label: "Voided", cls: "border-[#d8dee8] bg-[#f1f4f8] text-ink-muted" },
} as const;

function money(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? Math.round(Math.abs(number) * 100) / 100 : 0;
}

function inr(value: number): string {
  return `₹${value.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function dateInput(date: Date): string {
  return format(date, "yyyy-MM-dd");
}

function daysAgo(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return dateInput(date);
}

function rowDate(bill: Bill): string {
  const record = bill as Bill & RecordLike;
  return String(bill.createdAt ?? record.created_at ?? record.date ?? "");
}

function compactReturnId(value: string): string {
  const suffix = value.match(/([A-Z0-9]{6,})$/i)?.[1];
  return suffix ? `RET-${suffix.toUpperCase()}` : value;
}

function isReturnBill(bill: Bill): boolean {
  return String(bill.billType ?? "").toLowerCase().includes("return");
}

function returnType(bill: Bill): ReturnTab {
  return String(bill.billType ?? "").toLowerCase().includes("purchase") ? "purchase" : "sales";
}

function returnStatus(bill: Bill): ReturnRow["status"] {
  const record = bill as Bill & RecordLike;
  const status = String(record.sync_status ?? bill.status ?? "").toLowerCase();
  return ["pending_sync", "syncing", "failed", "conflict", "local_only"].some((value) => status.includes(value)) ? "pending" : "completed";
}

function refundMode(bill: Bill): ReturnRow["mode"] {
  const record = bill as Bill & RecordLike;
  const raw = String(record.refundMode ?? record.refund_mode ?? record.paymentMode ?? record.payment_mode ?? "cash").toLowerCase();
  if (raw.includes("gift") || raw.includes("store_credit")) return "gift_card";
  if (raw.includes("udhar") || raw.includes("credit")) return returnType(bill) === "purchase" ? "credit_note" : "udhar";
  if (raw.includes("bank") || raw.includes("card")) return "bank";
  if (raw.includes("upi")) return "upi";
  return "cash";
}

function supplierRefundMode(value: string): ReturnRow["mode"] {
  if (value === "bank") return "bank";
  if (value === "cash") return "cash";
  return "credit_note";
}

function returnHref(row: ReturnRow): string {
  return row.type === "purchase" ? "/purchase-bills" : `/bills/${row.bill.id}`;
}

function billIdentityKeys(bill: Bill): string[] {
  const record = bill as Bill & RecordLike;
  return [bill.id, bill.localBillId, bill.clientBillId, record.server_id, record.local_id]
    .map((value) => String(value ?? ""))
    .filter(Boolean);
}

function itemBillId(item: RecordLike): string {
  return String(item.billId ?? item.bill_id ?? item.localBillId ?? item.local_bill_id ?? "");
}

async function loadReturnRegister(): Promise<ReturnRegisterData> {
  const [bills, items] = await Promise.all([
    offlineDB.getAll<Bill>("bills").catch(() => []),
    offlineDB.getAll<RecordLike>("bill_items").catch(() => []),
  ]);
  return { bills, items };
}

function metricDelta(current: number, previous: number): number {
  if (previous <= 0) return current > 0 ? 100 : 0;
  return Math.round(((current - previous) / previous) * 1_000) / 10;
}

function previousRange(from: string, to: string) {
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1);
  const previousTo = new Date(start);
  previousTo.setDate(previousTo.getDate() - 1);
  const previousFrom = new Date(previousTo);
  previousFrom.setDate(previousFrom.getDate() - days + 1);
  return { from: dateInput(previousFrom), to: dateInput(previousTo) };
}

export default function NewReturnPage() {
  const { t } = useAppLanguage();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [location, navigate] = useLocation();
  const { pendingCount, failedCount, conflictCount, queueStatus } = useOfflineStatus();
  const billsQuery = useListBills({ limit: 1000 }, { query: { staleTime: 60_000 } });
  const productsQuery = useListProducts({ limit: 1000 });
  const customersQuery = useListCustomers({ limit: 2000 });
  const registerQuery = useQuery({ queryKey: ["return-register"], queryFn: loadReturnRegister, staleTime: 1_000 });
  const purchaseReturnsQuery = useQuery({ queryKey: ["purchase-returns"], queryFn: listPurchaseReturns, staleTime: 30_000 });
  const [from, setFrom] = useState(daysAgo(6));
  const [to, setTo] = useState(dateInput(new Date()));
  const [tab, setTab] = useState<ReturnTab>("sales");
  const [statusFilter, setStatusFilter] = useState<ReturnStatus>("all");
  const [modeFilter, setModeFilter] = useState<ReturnModeFilter>("all");
  const [search, setSearch] = useState("");
  const [builderOpen, setBuilderOpen] = useState(location === "/returns/new");
  const [refundOpen, setRefundOpen] = useState(false);
  const [lines, setLines] = useState<ReturnLineInput[]>([]);
  const [choiceKey, setChoiceKey] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [cancelTarget, setCancelTarget] = useState<PurchaseReturn | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const cancelMutation = useMutation({
    mutationFn: ({ ownerPin, reason }: { ownerPin: string; reason: string }) => cancelPurchaseReturn(cancelTarget!.id, reason, ownerPin),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["purchase-returns"] });
      setCancelTarget(null);
      setCancelError(null);
      toast({ title: `${result.returnNumber} voided`, description: "Stock, batch quantities and supplier credit were restored with an audit trail." });
    },
    onError: (cause) => setCancelError(cause instanceof Error ? cause.message : "Could not void supplier return."),
  });

  useEffect(() => {
    const refresh = () => void registerQuery.refetch();
    window.addEventListener("kirana:local-data-changed", refresh);
    window.addEventListener("kirana:sync-queue-updated", refresh);
    return () => {
      window.removeEventListener("kirana:local-data-changed", refresh);
      window.removeEventListener("kirana:sync-queue-updated", refresh);
    };
  }, [registerQuery.refetch]);

  useEffect(() => {
    if (location === "/returns/new") setBuilderOpen(true);
  }, [location]);

  const choices = useMemo(() => returnProducts(productsQuery.data ?? []), [productsQuery.data]);
  const customers = customersQuery.data ?? [];
  const selectedCustomer = customers.find((customer) => customer.id === customerId);
  const allBills = useMemo(
    () => dedupeBillsForDisplay([...(billsQuery.data?.bills ?? []), ...(registerQuery.data?.bills ?? [])]) as unknown as Bill[],
    [billsQuery.data?.bills, registerQuery.data?.bills],
  );

  const rows = useMemo<ReturnRow[]>(() => {
    const items = registerQuery.data?.items ?? [];
    const originalById = new Map<string, Bill>();
    allBills.forEach((bill) => billIdentityKeys(bill).forEach((key) => originalById.set(key, bill)));
    const salesRows = allBills.filter(isReturnBill).filter((bill) => returnType(bill) === "sales").map((bill) => {
      const keys = new Set(billIdentityKeys(bill));
      const billItems = items.filter((item) => item.deletedAt == null && item.deleted_at == null && keys.has(itemBillId(item)));
      const embedded = Array.isArray(bill.items) ? bill.items.filter((item): item is RecordLike => Boolean(item && typeof item === "object")) : [];
      // The bill snapshot is one complete version. The separate child table can
      // temporarily contain both device and server copies during reconciliation.
      const returnItems = embedded.length > 0 ? embedded : billItems;
      const record = bill as Bill & RecordLike;
      const originalId = String(record.returnOfBillId ?? record.return_of_bill_id ?? record.originalBillId ?? "");
      const original = originalById.get(originalId);
      const createdAt = rowDate(bill);
      return {
        bill,
        id: compactReturnId(String(bill.billNo ?? bill.billNumber ?? bill.id)),
        type: returnType(bill),
        reference: String(original?.billNo ?? original?.billNumber ?? record.originalBillNo ?? record.original_bill_no ?? "—"),
        customer: String(bill.customerName ?? "Walk-in Customer"),
        mobile: String(bill.customerMobile ?? record.customer_mobile ?? ""),
        createdAt,
        dateKey: createdAt.slice(0, 10),
        itemCount: returnItems.length,
        quantity: returnItems.reduce((sum, item) => sum + money(item.quantity ?? item.qty), 0),
        amount: money(bill.grandTotal ?? bill.totalAmount ?? bill.netAmount),
        mode: refundMode(bill),
        status: returnStatus(bill),
        items: returnItems,
      };
    });
    const supplierRows = (purchaseReturnsQuery.data ?? []).map((entry: PurchaseReturn): ReturnRow => ({
      bill: { id: entry.id } as Bill,
      id: entry.returnNumber,
      type: "purchase",
      reference: entry.purchaseReceipt?.supplierInvoiceNumber || entry.purchaseReceipt?.receiptNumber || entry.supplierReference || "—",
      customer: entry.supplier?.name || "Supplier",
      mobile: entry.supplier?.mobile || "",
      createdAt: entry.createdAt,
      dateKey: entry.createdAt.slice(0, 10),
      itemCount: entry.items.length,
      quantity: entry.items.reduce((sum, item) => sum + money(item.quantityBaseQty), 0),
      amount: money(entry.totalAmount),
      mode: supplierRefundMode(entry.refundMode),
      status: entry.status === "cancelled" ? "cancelled" : "completed",
      items: entry.items.map((item) => ({ ...item, name: item.product?.name || "Returned item", category: item.product?.category || "" })),
      purchaseReturn: entry,
    }));
    return [...salesRows, ...supplierRows].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [allBills, purchaseReturnsQuery.data, registerQuery.data?.items]);

  const previous = useMemo(() => previousRange(from, to), [from, to]);
  const selectedRows = useMemo(() => rows.filter((row) => row.type === tab && row.dateKey >= from && row.dateKey <= to), [rows, tab, from, to]);
  const previousRows = useMemo(() => rows.filter((row) => row.type === tab && row.dateKey >= previous.from && row.dateKey <= previous.to), [rows, tab, previous]);
  const filteredRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return selectedRows.filter((row) => {
      const matchesTab = row.type === tab;
      const matchesStatus = statusFilter === "all" || row.status === statusFilter;
      const matchesMode = modeFilter === "all" || row.mode === modeFilter;
      const matchesSearch = !query || [row.id, row.reference, row.customer, row.mobile].some((value) => value.toLowerCase().includes(query));
      return matchesTab && matchesStatus && matchesMode && matchesSearch;
    });
  }, [selectedRows, tab, statusFilter, modeFilter, search]);

  const metrics = useMemo(() => calculateMetrics(selectedRows), [selectedRows]);
  const previousMetrics = useMemo(() => calculateMetrics(previousRows), [previousRows]);
  const spark = useMemo(() => buildSparkRows(selectedRows, from, to), [selectedRows, from, to]);
  const activeRows = useMemo(() => selectedRows.filter((row) => row.status !== "cancelled"), [selectedRows]);
  const topItems = useMemo(() => buildTopItems(activeRows), [activeRows]);
  const modeSummary = useMemo(() => {
    return (["cash", "udhar", "gift_card", "upi", "bank", "credit_note"] as const)
      .map((mode) => ({ mode, value: activeRows.filter((row) => row.mode === mode).reduce((sum, row) => sum + row.amount, 0), ...MODE_META[mode] }))
      .filter((item) => item.value > 0);
  }, [activeRows]);

  function applyPreset(days: number) {
    setFrom(daysAgo(days));
    setTo(dateInput(new Date()));
  }

  function closeBuilder(open: boolean) {
    setBuilderOpen(open);
    if (!open && location === "/returns/new") navigate("/returns");
  }

  function addLine() {
    const choice = choices.find(item => returnProductKey(item) === choiceKey);
    if (!choice) return;
    setLines(current => current.some(line => returnProductKey(line) === choiceKey)
      ? current : [...current, { ...choice, soldQty: 0 }]);
    setChoiceKey("");
  }

  function continueToRefund() {
    if (lines.length === 0) return;
    setBuilderOpen(false);
    setRefundOpen(true);
    if (location === "/returns/new") navigate("/returns");
  }

  return (
    <PageShell className="space-y-4 bg-white p-4 sm:p-5 2xl:p-6">
      <section className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between 2xl:fixed 2xl:right-[276px] 2xl:top-[18px] 2xl:z-[60] 2xl:w-auto 2xl:flex-row 2xl:gap-3">
        <SyncBadge status={queueStatus !== "ready" ? "failed" : failedCount + conflictCount > 0 ? "failed" : pendingCount > 0 ? "pending" : "synced"} label={queueStatus !== "ready" ? (queueStatus === "error" ? "Cannot verify local data" : "Checking local data") : failedCount + conflictCount > 0 ? "Review sync" : pendingCount > 0 ? `${pendingCount} pending` : "Synced · Just now"} />
        <div className="flex flex-wrap items-center gap-2">
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" className="h-10 min-w-[230px] justify-between rounded-[8px] border-[#dfe7f2] bg-white px-3 text-[12px] font-semibold text-[#24385f]">
                <span className="inline-flex items-center gap-2"><CalendarDays size={14} className="text-[var(--brand)]" />{format(new Date(`${from}T00:00:00`), "dd MMM yyyy")} - {format(new Date(`${to}T00:00:00`), "dd MMM yyyy")}</span>
                <ChevronDown size={13} />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-[320px] rounded-[8px] border-[#dfe7f2] p-3">
              <div className="mb-3 grid grid-cols-3 gap-1.5">
                <button className="rounded-[6px] bg-[#f2f6fc] px-2 py-2 text-[11px] font-bold text-[#405273] hover:bg-[#e8f0ff]" onClick={() => applyPreset(0)}>Today</button>
                <button className="rounded-[6px] bg-[var(--brand-soft)] px-2 py-2 text-[11px] font-bold text-[var(--brand)]" onClick={() => applyPreset(6)}>7 days</button>
                <button className="rounded-[6px] bg-[#f2f6fc] px-2 py-2 text-[11px] font-bold text-[#405273] hover:bg-[#e8f0ff]" onClick={() => applyPreset(29)}>30 days</button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Field><Label className="text-[10px] font-bold uppercase text-ink-muted">From</Label><Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} className="mt-1 h-9 rounded-[6px]" /></Field>
                <Field><Label className="text-[10px] font-bold uppercase text-ink-muted">To</Label><Input type="date" value={to} onChange={(event) => setTo(event.target.value)} className="mt-1 h-9 rounded-[6px]" /></Field>
              </div>
            </PopoverContent>
          </Popover>
          <Popover>
            <PopoverTrigger asChild><Button variant="outline" className="h-10 gap-2 rounded-[8px] border-[#dfe7f2] px-4 text-[12px] font-semibold"><Filter size={14} />Filters</Button></PopoverTrigger>
            <PopoverContent align="end" className="w-56 space-y-3 rounded-[8px] p-3">
              <div><Label htmlFor="returns-status" className="text-[10px] font-bold uppercase text-ink-muted">Status</Label><select id="returns-status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as ReturnStatus)} className="mt-1 h-9 w-full rounded-[6px] border border-[#dfe7f2] bg-white px-2 text-xs"><option value="all">All status</option><option value="completed">Completed</option><option value="pending">Pending sync</option><option value="cancelled">Voided</option></select></div>
              <div><Label htmlFor="returns-mode" className="text-[10px] font-bold uppercase text-ink-muted">Refund mode</Label><select id="returns-mode" value={modeFilter} onChange={(event) => setModeFilter(event.target.value as ReturnModeFilter)} className="mt-1 h-9 w-full rounded-[6px] border border-[#dfe7f2] bg-white px-2 text-xs"><option value="all">All modes</option><option value="cash">Cash</option><option value="upi">UPI</option><option value="bank">Bank</option><option value="udhar">Credit (Udhar)</option><option value="gift_card">Store Credit</option></select></div>
            </PopoverContent>
          </Popover>
          <Button onClick={() => tab === "purchase" ? navigate("/purchase-bills") : setBuilderOpen(true)} className="h-10 gap-2 rounded-[8px] bg-[var(--brand)] px-5 text-[12px] font-bold text-white shadow-[0_8px_18px_rgba(7,95,255,0.2)] hover:bg-[var(--brand-strong)]"><Plus size={15} />{tab === "purchase" ? "Supplier Return" : "New Return"}</Button>
        </div>
      </section>

      <section className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <MetricCard label="Total Returns" value={inr(metrics.total)} previous={previousMetrics.total} current={metrics.total} color="var(--brand)" icon={<ShoppingBag size={16} />} iconClass="bg-[var(--brand-soft)] text-[var(--brand)]" spark={spark.map((row) => row.total)} />
        <MetricCard label="Return Orders" value={String(metrics.orders)} previous={previousMetrics.orders} current={metrics.orders} color="#20b75a" icon={<RotateCcw size={16} />} iconClass="bg-[#eaf9ef] text-success-ink" spark={spark.map((row) => row.orders)} />
        <MetricCard label="Items Returned" value={String(metrics.items)} previous={previousMetrics.items} current={metrics.items} color="#f59b0b" icon={<PackageCheck size={16} />} iconClass="bg-[#fff3e5] text-warning-ink" spark={spark.map((row) => row.items)} />
        <MetricCard label="Refund Amount" value={inr(metrics.refund)} previous={previousMetrics.refund} current={metrics.refund} color="#ff334d" positiveIsBad icon={<CircleDollarSign size={16} />} iconClass="bg-[#ffedef] text-[#ff334d]" spark={spark.map((row) => row.refund)} />
        <MetricCard label="Credit Issued (Udhar)" value={inr(metrics.credit)} previous={previousMetrics.credit} current={metrics.credit} color="var(--brand)" icon={<CreditCard size={16} />} iconClass="bg-[var(--brand-soft)] text-[var(--brand)]" spark={spark.map((row) => row.credit)} />
      </section>

      <section className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex gap-2">
          <TabButton active={tab === "sales"} onClick={() => setTab("sales")} icon={<RotateCcw size={14} />}>Sales Returns</TabButton>
          <TabButton active={tab === "purchase"} onClick={() => setTab("purchase")} icon={<Undo2 size={14} />}>Purchase Returns</TabButton>
        </div>
        <div className="relative w-full lg:w-[320px]"><Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#7b89a2]" /><Input value={search} onChange={(event) => setSearch(event.target.value)} aria-label={t("billing.summary.shortcutSearch")} placeholder={tab === "purchase" ? "Search return, GRN or supplier..." : "Search invoice, customer or mobile..."} className="h-10 rounded-[8px] border-[#dfe7f2] pl-9 text-xs" /></div>
      </section>

      <ReturnOrdersTable rows={filteredRows} loading={registerQuery.isLoading || billsQuery.isLoading || (tab === "purchase" && purchaseReturnsQuery.isLoading)} onCancelPurchaseReturn={(entry) => { setCancelError(null); setCancelTarget(entry); }} />

      <section className="grid gap-4 xl:grid-cols-[0.82fr_1fr]">
        <TopReturnedItems rows={topItems} />
        <ReturnSummary rows={modeSummary} total={metrics.total} />
      </section>

      <p className="mx-auto flex max-w-xl items-center justify-center gap-2 rounded-full bg-[#f7f9fc] px-4 py-2 text-center text-[10px] font-medium text-ink-muted"><CheckCircle2 size={13} className="text-[var(--brand)]" />{tab === "purchase" ? "Supplier returns remove branch stock, preserve batch traceability and record the credit or refund settlement." : "Sales returns affect stock. Resellable items are added back to inventory automatically."}</p>

      <Dialog open={builderOpen} onOpenChange={closeBuilder}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader><DialogTitle>New sales return</DialogTitle><DialogDescription>For an exact refund, open the original bill and use Return items. This form records a standalone return.</DialogDescription></DialogHeader>
          <Button asChild variant="outline" className="min-h-11 justify-start gap-2">
            <Link href="/bills"><Search size={16} />{t("returns.findOriginalBill")}</Link>
          </Button>
          <div className="space-y-4">
            <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
              <div>
                <Label htmlFor="return-product" className="text-xs">Add product</Label>
                <select id="return-product" data-testid="return-product-select" value={choiceKey} onChange={(event) => setChoiceKey(event.target.value)} className="mt-1 h-10 w-full rounded-[8px] border bg-white px-2 text-sm">
                  <option value="">Select a product...</option>
                  {choices.map(choice => (
                    <option key={returnProductKey(choice)} value={returnProductKey(choice)}>
                      {choice.name}{choice.sellingUnitLabel && ` · ${choice.sellingUnitLabel}`} — {inr(choice.ratePerRateUnit)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-end"><Button onClick={addLine} disabled={!choiceKey} className="h-10 gap-1"><Plus size={15} />Add</Button></div>
            </div>
            {lines.length === 0 ? <p className="rounded-[8px] border border-dashed p-4 text-center text-sm text-muted-foreground">No items yet. Add products above.</p> : <ul className="divide-y rounded-[8px] border">{lines.map((line, index) => <li key={`${line.productId}-${index}`} className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm"><span className="min-w-0 truncate font-semibold">{line.name} <span className="font-normal text-muted-foreground">· {inr(line.ratePerRateUnit)}/{line.enteredUnit}</span></span><button type="button" title="Remove item" onClick={() => setLines((current) => current.filter((_, itemIndex) => itemIndex !== index))} className="text-rose-600 hover:text-rose-700"><Trash2 size={15} /></button></li>)}</ul>}
            <div><Label htmlFor="return-customer" className="text-xs">Customer (optional — required for an udhar refund)</Label><select id="return-customer" value={customerId} onChange={(event) => setCustomerId(event.target.value)} className="mt-1 h-10 w-full rounded-[8px] border bg-white px-2 text-sm"><option value="">Walk-in / no customer</option>{customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}{customer.mobile ? ` · ${customer.mobile}` : ""}</option>)}</select></div>
            <div className="flex justify-end gap-2"><Button variant="outline" onClick={() => closeBuilder(false)}>Cancel</Button><Button onClick={continueToRefund} disabled={lines.length === 0} className="gap-2"><RotateCcw size={15} />Continue to refund</Button></div>
          </div>
        </DialogContent>
      </Dialog>

      <ReturnDialog open={refundOpen} onOpenChange={setRefundOpen} lines={lines} customerId={selectedCustomer?.id} customerName={selectedCustomer?.name} gstMode="inclusive" onDone={() => { setLines([]); setCustomerId(""); void registerQuery.refetch(); }} />
      <OwnerPinModal open={Boolean(cancelTarget)} title={`Void ${cancelTarget?.returnNumber ?? "supplier return"}`} description="This restores the exact branch stock and batches, reverses the supplier credit effect, and retains both entries in the audit trail." confirmLabel="Void supplier return" reasonRequired reasonLabel="Reason for void" loading={cancelMutation.isPending} error={cancelError} onCancel={() => { if (!cancelMutation.isPending) { setCancelTarget(null); setCancelError(null); } }} onConfirm={(payload) => cancelMutation.mutate(payload)} />
    </PageShell>
  );
}

function calculateMetrics(rows: ReturnRow[]) {
  const active = rows.filter((row) => row.status !== "cancelled");
  return {
    total: active.reduce((sum, row) => sum + row.amount, 0),
    orders: active.length,
    items: active.reduce((sum, row) => sum + row.quantity, 0),
    refund: active.filter((row) => row.mode === "cash" || row.mode === "upi" || row.mode === "bank").reduce((sum, row) => sum + row.amount, 0),
    credit: active.filter((row) => row.mode === "udhar" || row.mode === "credit_note").reduce((sum, row) => sum + row.amount, 0),
  };
}

function buildSparkRows(rows: ReturnRow[], from: string, to: string) {
  const end = new Date(`${to}T00:00:00`);
  const start = new Date(`${from}T00:00:00`);
  const dayCount = Math.max(2, Math.min(7, Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1));
  return Array.from({ length: dayCount }, (_, index) => {
    const date = new Date(end);
    date.setDate(date.getDate() - (dayCount - index - 1));
    const key = dateInput(date);
    const dayRows = rows.filter((row) => row.dateKey === key);
    const metrics = calculateMetrics(dayRows);
    return { key, ...metrics };
  });
}

function buildTopItems(rows: ReturnRow[]) {
  const byProduct = new Map<string, { name: string; category: string; quantity: number; amount: number }>();
  for (const row of rows) {
    for (const item of row.items) {
      const productId = String(item.productId ?? item.product_id ?? item.name ?? "item");
      const quantity = money(item.quantity ?? item.qty);
      const amount = money(item.lineTotal ?? item.line_total ?? Number(item.ratePerRateUnit ?? item.rate_per_rate_unit ?? 0) * quantity);
      const current = byProduct.get(productId) ?? { name: String(item.name ?? item.productName ?? "Returned item"), category: String(item.category ?? ""), quantity: 0, amount: 0 };
      current.quantity += quantity;
      current.amount += amount;
      byProduct.set(productId, current);
    }
  }
  return [...byProduct.values()].sort((a, b) => b.quantity - a.quantity || b.amount - a.amount).slice(0, 5);
}

function MetricCard({ label, value, current, previous, color, icon, iconClass, spark, positiveIsBad = false }: { label: string; value: string; current: number; previous: number; color: string; icon: ReactNode; iconClass: string; spark: number[]; positiveIsBad?: boolean }) {
  const change = metricDelta(current, previous);
  const bad = positiveIsBad ? change > 0 : change < 0;
  const gradientId = `return-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  const data = spark.map((item, index) => ({ index, value: item }));
  return <article className={cn(PANEL, "min-h-[150px] p-4")}><div className="flex items-center gap-3"><span className={cn("grid h-9 w-9 place-items-center rounded-[9px]", iconClass)}>{icon}</span><p className="text-[11px] font-semibold text-[#34486e]">{label}</p></div><p className="mt-3 text-[22px] font-black leading-none text-[var(--brand-ink)]">{value}</p><div className="mt-2 flex items-center gap-1 text-[9.5px]"><span className={cn("inline-flex items-center gap-0.5 font-bold", change === 0 ? "text-ink-muted" : bad ? "text-danger-ink" : "text-[var(--success-ink)]")}>{change >= 0 ? <ArrowUpRight size={10} /> : <ArrowDownRight size={10} />}{Math.abs(change)}%</span><span className="text-ink-muted">vs last period</span></div><div className="mt-1.5 h-7"><ResponsiveContainer width="100%" height="100%"><AreaChart data={data}><defs><linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={color} stopOpacity={0.25} /><stop offset="100%" stopColor={color} stopOpacity={0} /></linearGradient></defs><Area type="monotone" dataKey="value" stroke={color} strokeWidth={1.7} fill={`url(#${gradientId})`} dot={{ r: 1.5, fill: "white", stroke: color, strokeWidth: 1.2 }} isAnimationActive={false} /></AreaChart></ResponsiveContainer></div></article>;
}

function TabButton({ active, onClick, icon, children }: { active: boolean; onClick: () => void; icon: ReactNode; children: ReactNode }) {
  return <button type="button" onClick={onClick} aria-pressed={active} className={cn("inline-flex h-11 min-w-[160px] items-center justify-center gap-2 rounded-[8px] border px-4 text-[11px] font-bold transition-colors lg:mouse:h-10", active ? "border-[var(--brand)] bg-[#f4f7ff] text-[var(--brand)] shadow-[0_4px_12px_rgba(7,95,255,0.06)]" : "border-[#dfe7f2] bg-white text-[#405273] hover:bg-[#f8faff]")}>{icon}{children}</button>;
}

function ReturnOrdersTable({ rows, loading, onCancelPurchaseReturn }: { rows: ReturnRow[]; loading: boolean; onCancelPurchaseReturn: (entry: PurchaseReturn) => void }) {
  return <section className={PANEL}><header className="flex h-12 items-center px-4"><h2 className="text-[14px] font-extrabold text-[var(--brand-ink)]">Return Orders</h2></header><div className="divide-y divide-[#e8edf4] md:hidden">{loading ? <div className="py-12 text-center text-ink-muted">Loading returns...</div> : rows.length === 0 ? <div className="px-4 py-12 text-center"><RotateCcw className="mx-auto mb-2 text-ink-icon" size={22} /><p className="font-bold text-[#314563]">No returns in this period</p><p className="mt-1 text-ink-muted">Record a new return or adjust the filters.</p></div> : rows.slice(0, 8).map((row) => { const mode = MODE_META[row.mode]; const status = RETURN_STATUS_META[row.status]; return <Link key={row.bill.id} href={returnHref(row)} className="grid grid-cols-[38px_1fr_auto] items-center gap-3 px-4 py-4"><span className={cn("grid h-9 w-9 place-items-center rounded-[10px]", row.type === "sales" ? "bg-[var(--brand-soft)] text-[var(--brand)]" : "bg-[#f5efff] text-[#8043e9]")}><RotateCcw size={16} /></span><span className="min-w-0"><span className="block truncate text-[13px] font-extrabold text-[var(--brand-ink)]">{row.id}</span><span className="mt-1 block truncate text-[11px] text-[#52617c]">{row.customer} • {row.createdAt ? format(new Date(row.createdAt), "dd MMM, hh:mm a") : "No date"}</span><span className="mt-1 inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#405273]"><span className="h-2 w-2 rounded-full" style={{ background: mode.color }} />{mode.label}</span></span><span className="text-right"><span className="block text-[14px] font-black text-[var(--brand-ink)]">{inr(row.amount)}</span><span className={cn("mt-1 inline-block rounded-[7px] border px-2 py-1 text-[10px] font-bold", status.cls)}>{status.label}</span></span></Link>; })}</div><div className="hidden overflow-x-auto md:block"><table className="w-full min-w-[1040px] border-collapse text-[10px]"><thead><tr className="border-y border-[#e5ebf3] bg-[#f7f9fc] text-[#52617c]">{["Return ID", "Order Type", "Reference", "Customer", "Date", "Items", "Return Amount", "Payment Mode", "Status", "Action"].map((header) => <th key={header} className="px-4 py-2.5 text-left font-bold">{header}</th>)}</tr></thead><tbody className="divide-y divide-[#e8edf4]">{loading ? <tr><td colSpan={10} className="h-32 text-center text-ink-muted">Loading returns...</td></tr> : rows.length === 0 ? <tr><td colSpan={10} className="h-36 text-center"><RotateCcw className="mx-auto mb-2 text-ink-icon" size={22} /><p className="font-bold text-[#314563]">No returns in this period</p><p className="mt-1 text-ink-muted">Record a new return or adjust the filters.</p></td></tr> : rows.slice(0, 10).map((row) => { const mode = MODE_META[row.mode]; const status = RETURN_STATUS_META[row.status]; return <tr key={row.bill.id} className={cn("text-[#24385f] hover:bg-[#fbfcfe]", row.status === "cancelled" && "opacity-70")}><td className="whitespace-nowrap px-4 py-2.5 font-bold">{row.id}</td><td className="px-4 py-2.5"><span className={cn("rounded-[5px] border px-2 py-1 font-bold", row.type === "sales" ? "border-[#cadcff] bg-[var(--brand-soft)] text-[var(--brand)]" : "border-[#dfcffd] bg-[#f5efff] text-[#8043e9]")}>{row.type === "sales" ? "Sales Return" : "Purchase Return"}</span></td><td className="px-4 py-2.5 font-semibold">{row.reference}</td><td className="px-4 py-2.5"><p className="font-bold">{row.customer}</p>{row.mobile && <p className="mt-0.5 text-ink-muted">{row.mobile}</p>}</td><td className="whitespace-nowrap px-4 py-2.5"><p className="font-semibold">{row.createdAt ? format(new Date(row.createdAt), "dd MMM yyyy") : "—"}</p>{row.createdAt && <p className="mt-0.5 text-ink-muted">{format(new Date(row.createdAt), "hh:mm a")}</p>}</td><td className="px-4 py-2.5 font-semibold">{row.quantity || row.itemCount}</td><td className="px-4 py-2.5 font-black text-[var(--brand-ink)]">{inr(row.amount)}</td><td className="whitespace-nowrap px-4 py-2.5"><span className="inline-flex items-center gap-2 font-semibold"><span className="h-2 w-2 rounded-full" style={{ background: mode.color }} />{mode.label}</span></td><td className="px-4 py-2.5"><span className={cn("rounded-[5px] border px-2 py-1 font-bold", status.cls)}>{status.label}</span></td><td className="px-4 py-2.5"><span className="flex gap-1"><Link href={returnHref(row)} title="View return"><span className="grid h-8 w-8 place-items-center rounded-[7px] border border-[#dfe7f2] text-[var(--brand)] hover:bg-[var(--brand-soft)]"><Eye size={14} /></span></Link>{row.type === "purchase" && row.status === "completed" && row.purchaseReturn ? <button type="button" title="Void supplier return" onClick={() => onCancelPurchaseReturn(row.purchaseReturn!)} className="grid h-8 w-8 place-items-center rounded-[7px] border border-rose-200 text-rose-600 hover:bg-rose-50"><Trash2 size={14} /></button> : null}</span></td></tr>; })}</tbody></table></div>{rows.length > 0 && <Link href={rows[0]?.type === "purchase" ? "/purchase-bills" : "/bills"} className="flex h-10 items-center justify-center border-t border-[#e8edf4] text-[10px] font-bold text-[var(--brand)] hover:bg-[var(--brand-softer)]">View all returns</Link>}</section>;
}

function TopReturnedItems({ rows }: { rows: Array<{ name: string; category: string; quantity: number; amount: number }> }) {
  const { t } = useAppLanguage();
  // Stored as a key ("finished_goods"), read as words. A returned item whose
  // product is gone has no category at all.
  const label = (category: string) => (category ? translateCategory(category, t) : t("products.filter.general"));
  return <article className={PANEL}><header className="flex h-11 items-center justify-between px-4"><h2 className="text-[13px] font-extrabold text-[var(--brand-ink)]">Top Returned Items</h2><Link href="/products" className="tap-target text-[10px] font-bold text-[var(--brand)]">View all</Link></header>{rows.length === 0 ? <div className="grid h-44 place-items-center text-[11px] text-ink-muted">No returned items in this period</div> : <div><div className="divide-y divide-[#e8edf4] md:hidden">{rows.map((row) => <div key={row.name} className="grid grid-cols-[1fr_auto] gap-3 px-4 py-3"><div><p className="text-[12px] font-extrabold text-[#24385f]">{row.name}</p><p className="mt-1 text-[11px] text-[#60708e]">{label(row.category)} • {row.quantity} returned</p></div><p className="text-right text-[12px] font-black text-[var(--brand-ink)]">{inr(row.amount)}</p></div>)}</div><div className="hidden overflow-x-auto px-3 pb-3 md:block"><table className="w-full text-[10px]"><thead><tr className="border-y border-[#e5ebf3] bg-[#f7f9fc] text-[#52617c]"><th className="px-2 py-2 text-left">Product</th><th className="px-2 py-2 text-left">Category</th><th className="px-2 py-2 text-right">Qty Returned</th><th className="px-2 py-2 text-right">Return Amount</th></tr></thead><tbody className="divide-y divide-[#e8edf4]">{rows.map((row) => <tr key={row.name}><td className="px-2 py-2 font-bold text-[#24385f]">{row.name}</td><td className="px-2 py-2 text-[#60708e]">{label(row.category)}</td><td className="px-2 py-2 text-right font-semibold">{row.quantity}</td><td className="px-2 py-2 text-right font-bold">{inr(row.amount)}</td></tr>)}</tbody></table></div></div>}</article>;
}

function ReturnSummary({ rows, total }: { rows: Array<{ mode: keyof typeof MODE_META; value: number; label: string; color: string }>; total: number }) {
  const chartRows = rows.length > 0 ? rows : [{ mode: "cash" as const, value: 1, label: "No returns", color: "#e6ebf2" }];
  return <article className={PANEL}><header className="flex h-11 items-center justify-between px-4"><h2 className="text-[13px] font-extrabold text-[var(--brand-ink)]">Return Summary</h2><span className="rounded-[5px] border border-[#dfe6f0] bg-[#fbfcfe] px-2 py-1 text-[9px] font-semibold text-[#405273]">Selected period</span></header><div className="grid min-h-[205px] items-center gap-4 px-4 pb-4 sm:grid-cols-[220px_1fr]"><div className="relative mx-auto h-[180px] w-[180px]"><div aria-hidden="true" className="h-full"><ResponsiveContainer width="100%" height="100%"><PieChart><Pie rootTabIndex={-1} data={chartRows} dataKey="value" nameKey="label" innerRadius={58} outerRadius={84} paddingAngle={1} stroke="#fff" strokeWidth={2}>{chartRows.map((row) => <Cell key={row.mode} fill={row.color} />)}</Pie></PieChart></ResponsiveContainer></div><div className="pointer-events-none absolute inset-0 grid place-items-center text-center"><div><p className="text-[16px] font-black text-[#13244a]">{inr(total)}</p><p className="mt-1 text-[10px] text-ink-muted">Total Returns</p></div></div></div><div className="space-y-4">{rows.length === 0 ? <p className="text-center text-[11px] text-ink-muted">No refund activity yet</p> : rows.map((row) => <div key={row.mode} className="grid grid-cols-[10px_1fr_auto] items-center gap-2 text-[11px]"><span className="h-2 w-2 rounded-full" style={{ background: row.color }} /><span className="font-semibold text-[#2c3f64]">{row.label}</span><span className="font-bold text-[#15264b]">{inr(row.value)} <em className="font-normal not-italic text-ink-muted">({total ? ((row.value / total) * 100).toFixed(1) : 0}%)</em></span></div>)}</div></div></article>;
}
