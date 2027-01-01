import { useState, useRef, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiRequest, ApiClientError } from "@/lib/api/http";
import { formatMoney } from "@/lib/money";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { getActiveLocationId, LOCATION_CHANGED_EVENT } from "@/features/core/stores/location-context";
import { createOutboxId } from "@/features/core/sync/outbox";
import { useAuth } from "@/features/core/auth/useAuth";

interface Session { id: string; cashierName: string; openedAt: string }
interface DrawerState {
  occupied: boolean;
  current: (Session & { openingPaise: number; salesPaise: number }) | null;
  history: (Session & { closedAt: string; expectedPaise: number; countedPaise: number; variancePaise: number;
    lateDeltaPaise: number; deviceId: string; note: string })[];
}
const path = "/reports/drawer-sessions";
const money = (paise: number) => formatMoney(paise / 100);
const stamp = (time: string) => new Date(time).toLocaleString("en-IN", { dateStyle: "short", timeStyle: "short" });

function parseCash(input: string) {
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(input.trim())) return null;
  const amount = Math.round(Number(input) * 100);
  return amount <= 2_000_000_000 ? amount : null;
}

export function DrawerSessions() {
  const { shop, user } = useAuth();
  const [location, setLocation] = useState(getActiveLocationId);
  useEffect(() => {
    const update = () => setLocation(getActiveLocationId());
    window.addEventListener(LOCATION_CHANGED_EVENT, update);
    return () => window.removeEventListener(LOCATION_CHANGED_EVENT, update);
  }, []);
  const scope = JSON.stringify([shop?.id, location, user?.id]);
  return location === "all" ? null : <DrawerPanel key={scope} scope={scope} />;
}

function DrawerPanel({ scope }: { scope: string }) {
  const { t } = useAppLanguage();
  const { data, isFetching, refetch, isError } = useQuery({
    queryKey: ["cashier-drawer", scope], queryFn: () => apiRequest<DrawerState>(path, { cache: "no-store" }),
    retry: false, staleTime: 0, networkMode: "always", refetchOnMount: "always",
  });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const openKey = useRef("");
  const current = data?.current;
  const [draft, setDraft] = useState({ amount: "", cashIn: "0", cashOut: "0", note: "" });
  useEffect(() => {
    setDraft({ amount: "", cashIn: "0", cashOut: "0", note: "" });
    openKey.current = "";
  }, [current?.id]);
  const amount = parseCash(draft.amount);
  const cashIn = parseCash(draft.cashIn);
  const cashOut = parseCash(draft.cashOut);
  const expected = current && cashIn !== null && cashOut !== null
    ? current.openingPaise + current.salesPaise + cashIn - cashOut : null;
  const disabled = isFetching || busy || amount === null || cashIn === null || cashOut === null;

  async function submit() {
    if (disabled || lock.current || !data || data.occupied || isError) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (!openKey.current) openKey.current = createOutboxId("drawer");
      const body = current ? { countedPaise: amount, otherInPaise: cashIn, otherOutPaise: cashOut,
        salesPaise: current.salesPaise, note: draft.note } : { requestId: openKey.current, openingPaise: amount };
      await apiRequest(current ? path + "/" + current.id + "/close" : path, { method: "POST", body: JSON.stringify(body) });
    } catch (e) {
      setError(t(e instanceof ApiClientError && e.status === 409 ? "drawer.changed" : "drawer.failed"));
    } finally {
      await refetch();
      lock.current = false;
      setBusy(false);
    }
  }

  const field = (key: "amount" | "cashIn" | "cashOut", label: string) =>
    <label className="grid gap-1 text-sm font-medium">{label}
      <Input inputMode="decimal" disabled={busy} value={draft[key]} placeholder="0.00"
        aria-invalid={draft[key] !== "" && parseCash(draft[key]) === null}
        onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
    </label>;

  return <section className="space-y-3 rounded-2xl border bg-card p-4 shadow-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-bold">{t("drawer.title")}</h2>
      <Button variant="outline" disabled={isFetching || busy} onClick={() => { setError(""); void refetch(); }}>{t("drawer.refresh")}</Button>
    </div>
    {isError ? <p role="alert">{t("drawer.offline")}</p> : !data ? <p role="status">{t("drawer.loading")}</p>
    : data.occupied ? <p>{t("drawer.occupied")}</p> : <>
      <p className="text-sm text-muted-foreground">{t("drawer.help")}</p>
      {current && <div className="space-y-1 text-sm">
        <p className="font-semibold">{current.cashierName} · {stamp(current.openedAt)}</p>
        <p>{t("drawer.opening")} {money(current.openingPaise)} · {t("drawer.sales")} {money(current.salesPaise)}</p>
      </div>}
      <div className="grid gap-3 sm:grid-cols-3">
        {current && field("cashIn", t("drawer.in"))}
        {current && field("cashOut", t("drawer.out"))}
        {field("amount", t(current ? "drawer.count" : "drawer.opening"))}
      </div>
      {current && <label className="grid gap-1 text-sm">{t("drawer.note")}
        <Input maxLength={300} disabled={busy} value={draft.note} onChange={event => setDraft({ ...draft, note: event.target.value })} />
      </label>}
      {expected !== null && <p aria-live="polite" className="font-semibold">{t("drawer.expected")} {money(expected)}
        {amount !== null && <span> · {t("drawer.variance")} {money(amount - expected)}</span>}</p>}
      <Button disabled={disabled} onClick={() => void submit()}>{t(current ? "drawer.close" : "drawer.open")}</Button>
    </>}
    {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    {!!data?.history.length && <details>
      <summary className="cursor-pointer py-2 font-semibold">{t("drawer.history")}</summary>
      <ul className="divide-y">{data.history.map(row =>
        <li key={row.id} className="space-y-1 break-words py-3 text-sm">
          <strong>{row.cashierName} · {row.deviceId}</strong>
          <p>{stamp(row.openedAt)} – {stamp(row.closedAt)}</p>
          <p>{t("drawer.expected")} {money(row.expectedPaise)} · {t("drawer.count")} {money(row.countedPaise)}
            <strong> · {t("drawer.variance")} {money(row.variancePaise)}</strong></p>
          {row.note && <p>{row.note}</p>}
          {row.lateDeltaPaise !== 0 && <p className="font-semibold text-amber-800">{t("drawer.late")} {money(row.lateDeltaPaise)}</p>}
        </li>)}</ul>
    </details>}
  </section>;
}
