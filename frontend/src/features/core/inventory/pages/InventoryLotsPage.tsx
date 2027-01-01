import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CalendarClock, CheckCircle2, IndianRupee, PackageSearch, ShieldAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { PageShell } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { OwnerPinModal } from "@/components/security/OwnerPinModal";
import { useToast } from "@/hooks/use-toast";
import { cacheInventoryLotResource, changeInventoryLotStatus, getExpiryAlerts, INVENTORY_LOT_CACHE_KEYS, inventoryLotCacheUpdatedAt, listInventoryLots, readInventoryLotMemoryCache, type ExpiryAlerts, type InventoryLot } from "@/features/core/inventory/inventory-lots-api";
import { NEAR_EXPIRY_QUERY_KEY, NearExpiryAlert } from "@/features/core/inventory/components/NearExpiryAlert";
import { cn } from "@/lib/utils";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { useOfflineStatus } from "@/features/core/sync/useOfflineStatus";
import { getActiveLocationId, LOCATION_CHANGED_EVENT } from "@/features/core/stores/location-context";

type Action = { lot: InventoryLot; status: "active" | "quarantined" | "recalled" };
const DAY = 86_400_000;

export default function InventoryLotsPage() {
  const { t } = useAppLanguage();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { isOnline } = useOfflineStatus();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [action, setAction] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [locationId, setLocationId] = useState(() => getActiveLocationId() ?? "primary");
  useEffect(() => {
    const refreshLocation = () => setLocationId(getActiveLocationId() ?? "primary");
    window.addEventListener(LOCATION_CHANGED_EVENT, refreshLocation);
    return () => window.removeEventListener(LOCATION_CHANGED_EVENT, refreshLocation);
  }, []);
  const listCacheKey = INVENTORY_LOT_CACHE_KEYS.list(status, undefined, locationId);
  const alertsCacheKey = INVENTORY_LOT_CACHE_KEYS.alerts(locationId);
  const query = useQuery({ queryKey: ["inventory-lots", locationId, status], queryFn: () => listInventoryLots({ status, locationId }), initialData: () => readInventoryLotMemoryCache<InventoryLot[]>(listCacheKey), initialDataUpdatedAt: () => inventoryLotCacheUpdatedAt(listCacheKey) });
  // Counted on the server against the shop's own windows, and costed. The card
  // below used to derive "expiring in 30 days" from whatever page of lots had
  // been fetched, so it silently undercounted and never showed the money.
  const alerts = useQuery({ queryKey: [...NEAR_EXPIRY_QUERY_KEY, locationId], queryFn: () => getExpiryAlerts({ locationId }), initialData: () => readInventoryLotMemoryCache<ExpiryAlerts>(alertsCacheKey), initialDataUpdatedAt: () => inventoryLotCacheUpdatedAt(alertsCacheKey), staleTime: 5 * 60_000, retry: false });
  const now = Date.now();
  const rows = useMemo(() => (query.data ?? []).filter((lot) => `${lot.product.name} ${lot.batchNumber} ${lot.location.name}`.toLowerCase().includes(search.trim().toLowerCase())), [query.data, search]);
  const metrics = useMemo(() => ({ active: (query.data ?? []).filter((lot) => lot.status === "active" && lot.availableBaseQty > 0 && new Date(lot.expiresOn).getTime() >= now).length, expiring: (query.data ?? []).filter((lot) => lot.status === "active" && new Date(lot.expiresOn).getTime() >= now && new Date(lot.expiresOn).getTime() - now <= 30 * DAY).length, blocked: (query.data ?? []).filter((lot) => ["quarantined", "recalled"].includes(lot.status)).length, units: (query.data ?? []).filter((lot) => lot.status === "active" && new Date(lot.expiresOn).getTime() >= now).reduce((sum, lot) => sum + lot.availableBaseQty, 0) }), [query.data, now]);

  async function confirm(pin: string) {
    if (!action) return;
    setBusy(true); setError("");
    try {
      const updated = await changeInventoryLotStatus(action.lot.id, action.status, action.status === "active" ? "Released after owner review" : `${action.status} by owner from expiry control`, pin);
      const current = queryClient.getQueryData<InventoryLot[]>(["inventory-lots", locationId, status]) ?? [];
      const visible = status === "all" || updated.status === status ? current.map((lot) => lot.id === updated.id ? updated : lot) : current.filter((lot) => lot.id !== updated.id);
      queryClient.setQueryData(["inventory-lots", locationId, status], visible);
      cacheInventoryLotResource(listCacheKey, visible);
      void queryClient.invalidateQueries({ queryKey: ["inventory-lots"] });
      toast({ title: `Batch ${action.status}`, description: `${action.lot.product.name} · ${action.lot.batchNumber}` });
      setAction(null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("inventory.lots.updateFailed")); }
    finally { setBusy(false); }
  }

  const metricCards: Array<[LucideIcon, string, string | number, string]> = [
      [PackageSearch, "Saleable batches", metrics.active, "text-blue-700 bg-blue-50"],
      [CalendarClock, `Expiring in ${alerts.data?.thresholds.criticalDays ?? 30} days`, alerts.data?.buckets.critical.count ?? metrics.expiring, "text-amber-700 bg-amber-50"],
      [IndianRupee, "Value at risk", alerts.data ? `₹${Math.round(alerts.data.totalValueAtRisk).toLocaleString("en-IN")}` : "—", "text-amber-700 bg-amber-50"],
      [ShieldAlert, "Blocked batches", metrics.blocked, "text-rose-700 bg-rose-50"],
      [CheckCircle2, "Saleable base units", metrics.units.toLocaleString("en-IN"), "text-emerald-700 bg-emerald-50"],
  ];

  return <PageShell>
    <div className="mb-4"><h1 className="font-display text-2xl font-black text-[var(--brand-ink)]">{t("inventory.lots.eyebrow")}</h1><p className="mt-1 text-sm text-ink-muted">{t("inventory.lots.subtitle")}</p></div>
    {!isOnline && <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900" role="status" data-testid="inventory-lots-offline-readonly"><p className="font-black">{t("inventory.lots.offlineReadOnly")}</p><p className="mt-1 leading-5">{t("inventory.lots.offlineReadOnlyHelp")}</p></div>}
    <NearExpiryAlert className="mb-4" limit={6} />
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{metricCards.map(([Icon, label, value, tone]) => <div key={label} className="rounded-2xl border bg-white p-4 shadow-sm"><div className={cn("mb-3 grid h-9 w-9 place-items-center rounded-xl", tone)}><Icon size={17} /></div><p className="text-2xl font-black text-[var(--brand-ink)]">{value}</p><p className="text-xs font-semibold text-ink-muted">{label}</p></div>)}</div>
    <div className="mt-4 overflow-hidden rounded-2xl border bg-white shadow-sm"><div className="flex flex-col gap-3 border-b p-4 sm:flex-row"><Input value={search} onChange={(event) => setSearch(event.target.value)} aria-label={t("inventory.lots.search")} placeholder={t("inventory.lots.search")} className="sm:max-w-sm" /><select aria-label={t("inventory.col.status")} value={status} onChange={(event) => setStatus(event.target.value)} className="h-10 rounded-md border bg-white px-3 text-sm"><option value="all">{t("inventory.lots.allStatuses")}</option><option value="active">{t("inventory.status.active")}</option><option value="quarantined">{t("inventory.status.quarantined")}</option><option value="recalled">{t("inventory.status.recalled")}</option><option value="depleted">{t("inventory.status.depleted")}</option></select></div><div role="region" aria-label={t("inventory.lots.eyebrow")} tabIndex={0} className="overflow-x-auto"><table className="w-full min-w-[900px] text-left text-xs"><thead className="bg-[#f6f8fc] uppercase text-ink-muted"><tr>{["Product / batch", "Branch", "Expiry", "Available", "Status", "Control"].map((head) => <th key={head} className="px-4 py-3">{head}</th>)}</tr></thead><tbody className="divide-y">{query.isLoading ? <tr><td colSpan={6} className="p-10 text-center text-ink-muted">{t("inventory.lots.loading")}</td></tr> : rows.length === 0 ? <tr><td colSpan={6} className="p-10 text-center text-ink-muted">{t("inventory.lots.empty")}</td></tr> : rows.map((lot) => { const days = Math.ceil((new Date(lot.expiresOn).getTime() - now) / DAY); const risky = days <= 30; return <tr key={lot.id}><td className="px-4 py-3"><p className="font-bold text-[var(--brand-ink)]">{lot.product.name}</p><p className="font-mono text-[11px] text-ink-muted">{lot.batchNumber}</p></td><td className="px-4 py-3 font-semibold">{lot.location.name}</td><td className={cn("px-4 py-3 font-semibold", risky && "text-amber-700")}><p>{new Date(lot.expiresOn).toLocaleDateString("en-IN")}</p><p className="text-[10px]">{days < 0 ? `Expired ${Math.abs(days)}d ago` : `${days} days left`}</p></td><td className="px-4 py-3 font-black">{lot.availableBaseQty} {lot.product.baseUnit}</td><td className="px-4 py-3"><span className={cn("rounded-full px-2 py-1 font-bold capitalize", lot.status === "active" ? "bg-emerald-50 text-emerald-700" : lot.status === "depleted" ? "bg-slate-100 text-slate-600" : "bg-rose-50 text-rose-700")}>{lot.status}</span></td><td className="px-4 py-3"><div className="flex gap-2">{lot.status === "active" ? <><Button size="sm" variant="outline" disabled={!isOnline} className="h-8 text-amber-700" onClick={() => setAction({ lot, status: "quarantined" })}>{t("inventory.lots.quarantine")}</Button><Button size="sm" variant="outline" disabled={!isOnline} className="h-8 text-rose-700" onClick={() => setAction({ lot, status: "recalled" })}>{t("inventory.lots.recall")}</Button></> : ["quarantined", "recalled"].includes(lot.status) ? <Button size="sm" variant="outline" disabled={!isOnline} className="h-8" onClick={() => setAction({ lot, status: "active" })}>{t("inventory.lots.release")}</Button> : null}</div></td></tr>; })}</tbody></table></div></div>
    <div className="mt-4 flex gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"><AlertTriangle className="mt-0.5 shrink-0" size={16} /><p>{t("inventory.lots.fefoHelp")}</p></div>
    <OwnerPinModal open={Boolean(action && isOnline)} title={`${action?.status === "active" ? t("inventory.lots.release") : action?.status === "recalled" ? t("inventory.lots.recall") : t("inventory.lots.quarantine")} ${action?.lot.batchNumber ?? "batch"}`} description={t("inventory.lots.saleabilityHelp")} confirmLabel={t("inventory.lots.confirmControl")} loading={busy} error={error} onCancel={() => setAction(null)} onConfirm={({ ownerPin }) => { if (isOnline) void confirm(ownerPin); }} />
  </PageShell>;
}
