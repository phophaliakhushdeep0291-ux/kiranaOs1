import { apiRequest } from "@/lib/api/http";
import { useBusinessType } from "@/features/core/settings/business-types";
import { useAppLanguage, type Translate } from "@/features/core/settings/i18n";
import { ReportDataUnavailable } from "@/features/core/reports/ReportDataUnavailable";
import { LOCATION_CHANGED_EVENT } from "@/features/core/stores/location-context";
import { useDataExport } from "@/features/core/reports/DataExportProvider";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import {
  ArrowUpRight,
  CalendarDays,
  Download,
  Landmark,
  PackageOpen,
  RefreshCw,
  ReceiptText,
  Search,
  Smartphone,
  X,
  Wallet,
} from "lucide-react";
import { format } from "date-fns";
import { listExpenses } from "@/features/core/expenses/api";
import { buildMoneyStatement, loadMoneyStatementInput, type MoneyStatementDirection, type MoneyStatementMode, type MoneyStatementRow } from "@/features/core/money-statement/statement-data";
import { cn } from "@/lib/utils";
import { useReportView } from "@/lib/activity";

function statementSourceLabel(row: MoneyStatementRow, t: Translate) {
  return row.source === "Furniture payment" ? t("furniture.money.statement") : row.source === "Rental payment" ? t("rental.money.statement") : row.source;
}

type PeriodPreset = "today" | "week" | "month";

const CARD = "rounded-[18px] border border-[#e3eaf4] bg-white shadow-[0_10px_28px_rgba(26,57,112,0.055)]";

function money(value: number) {
  return `₹${value.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function todayKey() {
  return format(new Date(), "yyyy-MM-dd");
}

function presetRange(preset: PeriodPreset) {
  const now = new Date();
  const to = format(now, "yyyy-MM-dd");
  if (preset === "today") return { from: to, to };
  if (preset === "month") return { from: format(new Date(now.getFullYear(), now.getMonth(), 1), "yyyy-MM-dd"), to };
  const from = new Date(now);
  from.setDate(now.getDate() - 6);
  return { from: format(from, "yyyy-MM-dd"), to };
}

function csvEscape(value: unknown) {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function downloadCsv(rows: MoneyStatementRow[]) {
  const header = ["Date", "Time", "Party", "Mobile", "Source", "Reference", "Mode", "Direction", "Amount", "Status"];
  const body = rows.map((row) => [
    row.dateLabel,
    row.timeLabel,
    row.partyName,
    row.partyMobile ?? "",
    row.source,
    row.reference,
    row.mode.toUpperCase(),
    row.direction === "in" ? "Received" : "Paid",
    row.amount,
    row.status ?? "",
  ]);
  const csv = [header, ...body].map((line) => line.map(csvEscape).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `money-statement-${todayKey()}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

export default function MoneyStatementPage() {
  const { businessType } = useBusinessType();
  const { t } = useAppLanguage();
  const requestExport = useDataExport();
  useReportView("money_statement", "Money statement");
  const [preset, setPreset] = useState<PeriodPreset>("today");
  const [range, setRange] = useState(() => presetRange("today"));
  const [mode, setMode] = useState<MoneyStatementMode | "all">(() => {
    const value = new URLSearchParams(window.location.search).get("mode");
    return value === "cash" || value === "upi" || value === "bank" ? value : "all";
  });
  const [direction, setDirection] = useState<MoneyStatementDirection | "all">("all");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [input, setInput] = useState<Awaited<ReturnType<typeof loadMoneyStatementInput>> | null>(null);
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);

  const generation = useRef(0);
  const [readError, setReadError] = useState(false);
  const refresh = useCallback(() => {
    const request = ++generation.current;
    setLoading(true);
    void Promise.all([
      loadMoneyStatementInput(),
      listExpenses({ from: range.from, to: range.to }),
      businessType === "clothing" ? apiRequest<Record<string, unknown>[]>(`/rentals/payments?from=${range.from}&to=${range.to}`, { cache: "no-store" }) : [],
      businessType === "furniture" ? apiRequest<Record<string, unknown>[]>(`/furniture-orders/payments?from=${range.from}&to=${range.to}`, { cache: "no-store" }) : [],
    ]).then(([localInput, expenses, rentalPayments, furniturePayments]) => {
      if (request !== generation.current) return;
      setInput({ ...localInput, expenses: expenses as unknown as Record<string, unknown>[], rentalPayments, furniturePayments });
      setReadError(false);
    }).catch(() => { if (request === generation.current) setReadError(true); })
      .finally(() => { if (request === generation.current) setLoading(false); });
  }, [range.from, range.to, businessType]);

  useEffect(() => {
    refresh();
    const events = ["kirana:local-data-changed", "kirana:sync-queue-updated", LOCATION_CHANGED_EVENT];
    for (const event of events) window.addEventListener(event, refresh);
    return () => {
      generation.current += 1;
      for (const event of events) window.removeEventListener(event, refresh);
    };
  }, [refresh]);

  const statement = useMemo(
    () => buildMoneyStatement(input ?? {}, { ...range, mode, direction, search }),
    [input, range, mode, direction, search],
  );
  const summaryStatement = useMemo(
    () => buildMoneyStatement(input ?? {}, { ...range, mode: "all", direction, search }),
    [input, range, direction, search],
  );
  const summaryTotals = summaryStatement.totals;
  const selectedRow = useMemo(
    () => statement.rows.find((row) => row.id === selectedRowId) ?? null,
    [statement.rows, selectedRowId],
  );

  useEffect(() => {
    if (selectedRowId && !selectedRow) setSelectedRowId(null);
  }, [selectedRow, selectedRowId]);

  const modeCards = [
    {
      label: "Cash Balance",
      sub: `${money(summaryTotals.cashIn)} received · ${money(summaryTotals.cashOut)} paid`,
      value: summaryTotals.cashNet,
      icon: <Wallet size={18} />,
      href: "/money-statement?mode=cash",
      color: "#18ad50",
      bg: "border-[#c8f1d5] bg-[#e7faee] text-[var(--success-ink)] shadow-[0_0_0_4px_rgba(17,168,75,0.035),0_10px_26px_rgba(17,168,75,0.20)]",
    },
    {
      label: "UPI Balance",
      sub: `${money(summaryTotals.upiIn)} received · ${money(summaryTotals.upiOut)} paid`,
      value: summaryTotals.upiNet,
      icon: <Smartphone size={18} />,
      href: "/money-statement?mode=upi",
      color: "#7047eb",
      bg: "border-[#ddd3ff] bg-[#f0ebff] text-[#7047eb] shadow-[0_0_0_4px_rgba(112,71,235,0.035),0_10px_26px_rgba(112,71,235,0.20)]",
    },
    {
      label: "Bank Balance",
      sub: `${money(summaryTotals.bankIn)} received · ${money(summaryTotals.bankOut)} paid`,
      value: summaryTotals.bankNet,
      icon: <Landmark size={18} />,
      href: "/money-statement?mode=bank",
      color: "var(--brand)",
      bg: "border-[var(--brand-border)] bg-[#eaf2ff] text-[var(--brand)] shadow-[0_0_0_4px_rgba(7,95,255,0.035),0_10px_26px_rgba(7,95,255,0.20)]",
    },
    {
      label: "Total Net",
      sub: `${money(summaryTotals.totalIn)} in · ${money(summaryTotals.totalOut)} out`,
      value: summaryTotals.totalNet,
      icon: <ArrowUpRight size={18} />,
      href: "/money-statement",
      color: "#f39a0b",
      bg: "border-[#ffdca8] bg-[#fff2df] text-warning-ink shadow-[0_0_0_4px_rgba(255,133,0,0.035),0_10px_26px_rgba(255,133,0,0.20)]",
    },
  ];

  const setPresetRange = (next: PeriodPreset) => {
    setPreset(next);
    setRange(presetRange(next));
  };

  if (readError || !input || loading) return <ReportDataUnavailable checking={!readError && loading} onRetry={refresh} />;

  return (
    <div className="min-h-full bg-white p-4 font-sans sm:p-5 2xl:p-6">
      <div className="mx-auto flex w-full max-w-[1680px] flex-col gap-4">
        <section className="grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-4">
          {modeCards.map((card) => (
            <Link
              key={card.label}
              href={card.href}
              onClick={() => {
                if (card.label.startsWith("Cash")) setMode("cash");
                else if (card.label.startsWith("UPI")) setMode("upi");
                else if (card.label.startsWith("Bank")) setMode("bank");
                else setMode("all");
              }}
              className={cn(CARD, "block min-w-0 p-3 transition hover:-translate-y-0.5 hover:border-[#cbd8e8] hover:shadow-[0_14px_34px_rgba(32,55,92,0.08)] sm:p-4")}
            >
              <div className="flex items-start justify-between gap-1 sm:gap-3">
                <div className={cn("grid h-8 w-8 place-items-center rounded-[10px] border sm:h-11 sm:w-11", card.bg)}>{card.icon}</div>
                <span className={cn("rounded-full px-2 py-1 text-[10px] font-black sm:text-[11px]", card.value >= 0 ? "bg-[#e8f9ee] text-[var(--success-ink)]" : "bg-[#ffecef] text-[#be123c]")}>
                  {card.value >= 0 ? "Net +" : "Net -"}
                </span>
              </div>
              <p className="mt-2 text-[12px] font-bold text-[#62708a]">{card.label}</p>
              <p className="mt-1 break-words font-display text-[22px] font-black tracking-tight text-[#071333] sm:text-[25px]">{money(card.value)}</p>
              <p className="mt-2 text-[11px] font-semibold text-ink-muted">{card.sub}</p>
            </Link>
          ))}
        </section>

        <section className={cn(CARD, "p-3 sm:p-4")}>
          <div className="grid gap-3 lg:grid-cols-[1fr_auto_auto_auto]">
            <label className="flex min-h-11 items-center gap-2 rounded-[12px] border border-[#dbe4f0] bg-white px-3 text-[#62708a] focus-within:border-[var(--brand)] focus-within:ring-4 focus-within:ring-[var(--brand)]/10">
              <Search size={17} />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search name, mobile or bill no"
                className="min-w-0 flex-1 bg-transparent text-[13px] font-semibold text-[var(--brand-ink)] outline-none placeholder:text-ink-muted"
              />
            </label>
            <div className="flex flex-wrap gap-2">
              {(["today", "week", "month"] as PeriodPreset[]).map((item) => (
                <button
                  key={item}
                  type="button"
                  onClick={() => setPresetRange(item)}
                  className={cn("h-11 rounded-[12px] border px-4 text-[12px] font-black capitalize transition", preset === item ? "border-[var(--brand)] bg-[var(--brand)] text-white shadow-[0_10px_22px_rgba(7,95,255,0.20)]" : "border-[#dbe4f0] bg-white text-[var(--brand-ink)] hover:border-[#b9c8dd]")}
                >
                  {item}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2 sm:flex">
              <input type="date" aria-label="From date" value={range.from} onChange={(event) => { setPreset("week"); setRange((old) => ({ ...old, from: event.target.value })); }} className="h-11 rounded-[12px] border border-[#dbe4f0] bg-white px-3 text-[12px] font-bold text-[var(--brand-ink)]" />
              <input type="date" aria-label="To date" value={range.to} onChange={(event) => { setPreset("week"); setRange((old) => ({ ...old, to: event.target.value })); }} className="h-11 rounded-[12px] border border-[#dbe4f0] bg-white px-3 text-[12px] font-bold text-[var(--brand-ink)]" />
            </div>
            <button
              type="button"
              onClick={refresh}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-[12px] border border-[#dbe4f0] bg-white px-4 text-[12px] font-black text-[var(--brand-ink)] hover:border-[#b9c8dd]"
            >
              <RefreshCw size={15} className={loading ? "animate-spin" : undefined} /> Refresh
            </button>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap gap-2">
                {(["all", "cash", "upi", "bank"] as Array<MoneyStatementMode | "all">).map((item) => (
                  <button key={item} type="button" onClick={() => setMode(item)} className={cn("h-11 rounded-[10px] border px-3 text-[11px] font-black uppercase lg:mouse:h-auto lg:mouse:py-2", mode === item ? "border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]" : "border-[#dbe4f0] bg-white text-[#405273]")}>{item}</button>
                ))}
              </div>
              <span className="mx-1 hidden h-8 w-px rounded-full bg-[#d6e0ee] sm:block" aria-hidden="true" />
              <div className="flex flex-wrap gap-2 border-l border-[#d6e0ee] pl-3 sm:border-l-0 sm:pl-0">
                {(["all", "in", "out"] as Array<MoneyStatementDirection | "all">).map((item) => (
                  <button key={item} type="button" onClick={() => setDirection(item)} className={cn("h-11 rounded-[10px] border px-3 text-[11px] font-black uppercase lg:mouse:h-auto lg:mouse:py-2", direction === item ? "border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]" : "border-[#dbe4f0] bg-white text-[#405273]")}>{item === "in" ? "Received" : item === "out" ? "Paid" : "All flow"}</button>
                ))}
              </div>
            </div>
            <button
              type="button"
              onClick={() => requestExport({ reportType: "money_statement", format: "csv", rowCount: statement.rows.length }, () => downloadCsv(statement.rows))}
              disabled={statement.rows.length === 0}
              className="inline-flex h-11 items-center gap-2 rounded-[11px] bg-[var(--brand)] px-4 text-[12px] font-black text-white shadow-[0_12px_24px_rgba(7,95,255,0.22)] disabled:opacity-50 lg:mouse:h-10"
            >
              <Download size={15} /> Export
            </button>
          </div>
        </section>

        <section className={cn(CARD, "overflow-hidden")}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e7edf5] px-4 py-4">
            <div>
              <h2 className="font-display text-[19px] font-black text-[#071333]">Cash, UPI & Bank Statement</h2>
              <p className="mt-1 text-[12px] font-semibold text-ink-muted">Every received and paid entry with date, time, party, and payment mode.</p>
            </div>
            <span className="inline-flex items-center gap-2 rounded-full bg-[#f3f7fc] px-3 py-1.5 text-[11px] font-black text-[#405273]">
              <CalendarDays size={14} /> {statement.totals.rows} rows
            </span>
          </div>

          <div className="hidden overflow-x-auto lg:block">
            <table className="w-full min-w-[980px] text-left">
              <thead>
                <tr className="border-b border-[#e7edf5] bg-[#f8fbff] text-[11px] font-black uppercase text-[#66758c]">
                  <th className="px-4 py-3">Date / Time</th>
                  <th className="px-4 py-3">Who</th>
                  <th className="px-4 py-3">Reference</th>
                  <th className="px-4 py-3">Mode</th>
                  <th className="px-4 py-3 text-right">Received</th>
                  <th className="px-4 py-3 text-right">Paid</th>
                  <th className="px-4 py-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#edf2f8]">
                {statement.rows.map((row) => (
                  <tr
                    key={row.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedRowId(row.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setSelectedRowId(row.id);
                      }
                    }}
                    className="cursor-pointer text-[12px] font-semibold text-[#253854] outline-none transition-colors hover:bg-[#fbfdff] focus-visible:bg-[var(--brand-soft)]"
                  >
                    <td className="px-4 py-3">
                      <p className="font-black text-[var(--brand-ink)]">{row.dateLabel}</p>
                      <p className="text-[11px] text-ink-muted">{row.timeLabel}</p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-black text-[var(--brand-ink)]">{row.partyName}</p>
                      {row.partyMobile && <p className="text-[11px] text-ink-muted">{row.partyMobile}</p>}
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-black text-[var(--brand-ink)]">{statementSourceLabel(row, t)}</p>
                      <p className="text-[11px] text-ink-muted">{row.reference}</p>
                    </td>
                    <td className="px-4 py-3"><ModeBadge mode={row.mode} /></td>
                    <td className="px-4 py-3 text-right font-black text-[var(--success-ink)]">{row.direction === "in" ? money(row.amount) : "-"}</td>
                    <td className="px-4 py-3 text-right font-black text-danger-ink">{row.direction === "out" ? money(row.amount) : "-"}</td>
                    <td className="px-4 py-3"><span className="rounded-full bg-[#f3f7fc] px-2 py-1 text-[10px] font-black uppercase text-[#62708a]">{row.status || "posted"}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="divide-y divide-[#edf2f8] lg:hidden">
            {statement.rows.map((row) => (
              <button key={row.id} type="button" onClick={() => setSelectedRowId(row.id)} className="w-full p-4 text-left transition-colors active:bg-[#f5f9ff]">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-[14px] font-black text-[var(--brand-ink)]">{row.partyName}</p>
                    <p className="mt-1 text-[11px] font-semibold text-ink-muted">{row.dateLabel} · {row.timeLabel}</p>
                  </div>
                  <p className={cn("text-[17px] font-black", row.direction === "in" ? "text-[var(--success-ink)]" : "text-danger-ink")}>
                    {row.direction === "in" ? "+" : "-"}{money(row.amount)}
                  </p>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <ModeBadge mode={row.mode} />
                  <span className="rounded-full bg-[#f3f7fc] px-2 py-1 text-[10px] font-black text-[#62708a]">{statementSourceLabel(row, t)}</span>
                  <span className="text-[11px] font-semibold text-ink-muted">{row.reference}</span>
                </div>
              </button>
            ))}
          </div>

          {statement.rows.length === 0 && (
            <div className="grid min-h-[260px] place-items-center px-4 py-10 text-center">
              <div>
                <div className="mx-auto grid h-14 w-14 place-items-center rounded-[16px] bg-[var(--brand-soft)] text-[var(--brand)]"><Landmark size={24} /></div>
                <p className="mt-4 text-[17px] font-black text-[var(--brand-ink)]">No money movement found</p>
                <p className="mt-1 text-[12px] font-semibold text-ink-muted">Try a different date, mode, or search term.</p>
              </div>
            </div>
          )}
        </section>
      </div>
      {selectedRow && <MoneyStatementDetailPanel row={selectedRow} onClose={() => setSelectedRowId(null)} />}
    </div>
  );
}

function ModeBadge({ mode }: { mode: MoneyStatementMode }) {
  const styles = {
    cash: "border-[#c8f1d5] bg-[#e7faee] text-[var(--success-ink)]",
    upi: "border-[#ddd3ff] bg-[#f0ebff] text-[#7047eb]",
    bank: "border-[var(--brand-border)] bg-[#eaf2ff] text-[var(--brand)]",
  }[mode];
  return <span className={cn("inline-flex rounded-full border px-2.5 py-1 text-[10px] font-black uppercase", styles)}>{mode}</span>;
}

function DetailMetric({ label, value, tone = "default" }: { label: string; value?: number; tone?: "default" | "in" | "out" }) {
  return (
    <div className="rounded-[14px] border border-[#e3eaf4] bg-[#fbfdff] p-3">
      <p className="text-[10px] font-black uppercase tracking-[0.04em] text-ink-muted">{label}</p>
      <p className={cn("mt-1 font-display text-[18px] font-black", tone === "in" ? "text-[var(--success-ink)]" : tone === "out" ? "text-danger-ink" : "text-[#071333]")}>
        {typeof value === "number" ? money(value) : "-"}
      </p>
    </div>
  );
}

function MoneyStatementDetailPanel({ row, onClose }: { row: MoneyStatementRow; onClose: () => void }) {
  const { t } = useAppLanguage();
  const detail = row.detail;
  const items = detail?.items ?? [];

  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center bg-[#071333]/45 px-3 py-3 backdrop-blur-sm sm:items-center sm:p-6" onClick={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Money movement details"
        onClick={(event) => event.stopPropagation()}
        className="max-h-[92vh] w-full max-w-[820px] overflow-hidden rounded-[22px] border border-[#dfe8f5] bg-white shadow-[0_24px_70px_rgba(7,19,51,0.22)]"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#e7edf5] px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="grid h-10 w-10 place-items-center rounded-[12px] border border-[var(--brand-border)] bg-[#eaf2ff] text-[var(--brand)]">
                <ReceiptText size={18} />
              </span>
              <div>
                <h3 className="font-display text-[20px] font-black text-[#071333]">{detail?.title ?? statementSourceLabel(row, t)}</h3>
                <p className="text-[12px] font-semibold text-ink-muted">{row.dateLabel} at {row.timeLabel}</p>
              </div>
            </div>
          </div>
          <button type="button" onClick={onClose} className="grid h-10 w-10 shrink-0 place-items-center rounded-[12px] border border-[#dfe8f5] text-[#405273] transition-colors hover:bg-[#f5f9ff]">
            <X size={17} />
          </button>
        </div>

        <div className="max-h-[calc(92vh-76px)] overflow-y-auto p-5">
          <div className="grid gap-3 sm:grid-cols-[1.2fr_0.8fr]">
            <div className="rounded-[16px] border border-[#e3eaf4] bg-white p-4">
              <p className="text-[10px] font-black uppercase tracking-[0.04em] text-ink-muted">Party</p>
              <p className="mt-1 font-display text-[19px] font-black text-[#071333]">{row.partyName}</p>
              {row.partyMobile && <p className="mt-1 text-[12px] font-semibold text-ink-muted">{row.partyMobile}</p>}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <ModeBadge mode={row.mode} />
                <span className="rounded-full bg-[#f3f7fc] px-2.5 py-1 text-[10px] font-black uppercase text-[#62708a]">{row.status || "posted"}</span>
                <span className={cn("rounded-full px-2.5 py-1 text-[10px] font-black uppercase", row.direction === "in" ? "bg-[#e8f9ee] text-[var(--success-ink)]" : "bg-[#ffecef] text-danger-ink")}>
                  {row.direction === "in" ? "Received" : "Paid"}
                </span>
              </div>
            </div>

            <div className="rounded-[16px] border border-[#e3eaf4] bg-white p-4">
              <p className="text-[10px] font-black uppercase tracking-[0.04em] text-ink-muted">Reference</p>
              <p className="mt-1 font-display text-[18px] font-black text-[#071333]">{detail?.billNo || row.reference}</p>
              <p className="mt-1 text-[12px] font-semibold text-ink-muted">{statementSourceLabel(row, t)}</p>
              {detail?.paymentId && <p className="mt-2 break-all text-[11px] font-semibold text-ink-muted">Payment ID: {detail.paymentId}</p>}
            </div>
          </div>

          <div className="mt-3 grid gap-3 sm:grid-cols-4">
            <DetailMetric label="Bill Total" value={detail?.total} />
            <DetailMetric label="Paid" value={detail?.paid ?? row.amount} tone={row.direction === "in" ? "in" : "out"} />
            <DetailMetric label="Due" value={detail?.due} tone="out" />
            <DetailMetric label="This Entry" value={row.amount} tone={row.direction === "in" ? "in" : "out"} />
          </div>

          {typeof detail?.discount === "number" && detail.discount > 0 && (
            <div className="mt-3 rounded-[14px] border border-[#e3eaf4] bg-[#fbfdff] px-4 py-3 text-[12px] font-bold text-[#405273]">
              Subtotal {money(detail.subtotal ?? 0)} · Discount {money(detail.discount)}
            </div>
          )}

          <div className="mt-4 overflow-hidden rounded-[16px] border border-[#e3eaf4] bg-white">
            <div className="flex items-center justify-between gap-3 border-b border-[#e7edf5] px-4 py-3">
              <div>
                <h4 className="font-display text-[16px] font-black text-[#071333]">Items / purpose</h4>
                <p className="text-[11px] font-semibold text-ink-muted">What this payment belongs to.</p>
              </div>
              <span className="rounded-full bg-[#f3f7fc] px-2.5 py-1 text-[10px] font-black text-[#62708a]">{items.length} items</span>
            </div>

            {items.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[620px] text-left">
                  <thead>
                    <tr className="border-b border-[#edf2f8] bg-[#f8fbff] text-[10px] font-black uppercase text-[#66758c]">
                      <th className="px-4 py-3">Item</th>
                      <th className="px-4 py-3 text-right">Qty</th>
                      <th className="px-4 py-3 text-right">Rate</th>
                      <th className="px-4 py-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#edf2f8]">
                    {items.map((item) => (
                      <tr key={item.id} className="text-[12px] font-semibold text-[#253854]">
                        <td className="px-4 py-3 font-black text-[var(--brand-ink)]">{item.name}</td>
                        <td className="px-4 py-3 text-right">{item.quantity} {item.unit ?? ""}</td>
                        <td className="px-4 py-3 text-right">{money(item.rate)}</td>
                        <td className="px-4 py-3 text-right font-black">{money(item.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="grid min-h-[150px] place-items-center px-4 py-6 text-center">
                <div>
                  <div className="mx-auto grid h-12 w-12 place-items-center rounded-[14px] bg-[#f3f7fc] text-[#62708a]">
                    <PackageOpen size={21} />
                  </div>
                  <p className="mt-3 text-[13px] font-black text-[var(--brand-ink)]">
                    {detail?.kind === "udhar-payment" ? "Payment against outstanding udhar" : "No item rows found"}
                  </p>
                  <p className="mt-1 text-[11px] font-semibold text-ink-muted">{detail?.note || row.note || "This entry has no item-level details saved locally."}</p>
                </div>
              </div>
            )}
          </div>

          {(detail?.note || row.note) && items.length > 0 && (
            <div className="mt-3 rounded-[14px] border border-[#e3eaf4] bg-[#fbfdff] px-4 py-3">
              <p className="text-[10px] font-black uppercase tracking-[0.04em] text-ink-muted">Note</p>
              <p className="mt-1 text-[12px] font-semibold text-[#405273]">{detail?.note || row.note}</p>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
