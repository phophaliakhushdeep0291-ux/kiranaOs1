import { useEffect, useMemo, useState } from "react";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, CalendarDays, CalendarRange, Check, IndianRupee, Loader2, MapPin,
  Pencil, Phone, Plus, Search, Shirt, Trash2, Undo2, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { usePanelResize, PanelResizeHandle } from "@/hooks/use-panel-resize";
import { cn } from "@/lib/utils";
import { CHIP_TONES } from "@/lib/chip-tones";
import { useOfflineStatus } from "@/features/core/sync";
import { useListProducts } from "@/features/core/products/queries";
import {
  cancelRental, createRental, deleteRental, getRentalSummary,
  listRentals, markRentalPickedUp, markRentalReturned, settleRental, refundRental, updateRental,
} from "@/features/verticals/clothing/rentals/api";
import { RentalBookingPanel } from "@/features/verticals/clothing/rentals/components/RentalBookingPanel";
import type { RentalBooking, RentalBookingInput, RentalStatus } from "@/types/api";

function inr(n: number) {
  return `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function fmtDay(key?: string | null) {
  if (!key) return "—";
  const [y, m, d] = key.split("-").map(Number);
  if (!y || !m || !d) return key;
  return new Date(y, m - 1, d).toLocaleDateString("en-IN", { day: "2-digit", month: "short" });
}

function daysOut(booking: RentalBooking) {
  const start = Date.parse(`${booking.fromDateKey}T00:00:00`);
  const end = Date.parse(`${booking.toDateKey}T00:00:00`);
  if (Number.isNaN(start) || Number.isNaN(end)) return 1;
  return Math.max(1, Math.round((end - start) / 86_400_000) + 1);
}

const STATUS_CHIP: Record<RentalStatus, { label: string; tone: keyof typeof CHIP_TONES }> = {
  booked: { label: "Booked", tone: "blue" },
  picked_up: { label: "With customer", tone: "violet" },
  returned: { label: "Returned", tone: "green" },
  cancelled: { label: "Cancelled", tone: "gray" },
};

const FILTERS: Array<{ key: string; label: string }> = [
  { key: "open", label: "Open" },
  { key: "booked", label: "Booked" },
  { key: "picked_up", label: "With customer" },
  { key: "returned", label: "Returned" },
  { key: "cancelled", label: "Cancelled" },
  { key: "all", label: "All" },
];

export default function RentalsPage() {
  const { t } = useAppLanguage();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { isOnline } = useOfflineStatus();
  const [filter, setFilter] = useState("open");
  const [search, setSearch] = useState("");
  const [panelOpen, setPanelOpen] = useState(false);
  const [editing, setEditing] = useState<RentalBooking | null>(null);
  const [returning, setReturning] = useState<RentalBooking | null>(null);
  const [deleting, setDeleting] = useState<RentalBooking | null>(null);
  const [refunding, setRefunding] = useState<RentalBooking | null>(null);
  const [refundMode, setRefundMode] = useState("cash");
  const [refundReason, setRefundReason] = useState("");
  const [refundPin, setRefundPin] = useState("");
  const [collecting, setCollecting] = useState<RentalBooking | null>(null);
  const [collectionMode, setCollectionMode] = useState("cash");
  const [collectionReference, setCollectionReference] = useState("");
  const { width: panelWidth, isResizing, isDesktop, onResizeStart } = usePanelResize("kirana:rentals-panel-width", { defaultWidth: 480 });

  const bookingsQ = useQuery({ queryKey: ["rentals"], queryFn: () => listRentals() });
  const summaryQ = useQuery({ queryKey: ["rentals", "summary"], queryFn: getRentalSummary });

  /**
   * Pictures are read live off the catalogue rather than copied onto the
   * booking line.
   *
   * The line copies the garment's *name* on purpose, so an old booking keeps
   * saying what went out even after the product is renamed. An image is
   * different: `imageUrl` is often a data URL of a photo the shop took, and
   * duplicating that onto every line of every booking would put megabytes into
   * a table that is read on a counter tablet. A picture is also the one field
   * where the current one is what you want — if the shop replaces a blurry
   * photo, every booking should show the better one.
   */
  const productsQ = useListProducts({ limit: 500 });
  const imageFor = useMemo(
    () => new Map((productsQ.data ?? []).filter((p) => p.imageUrl).map((p) => [p.id, p.imageUrl as string])),
    [productsQ.data],
  );

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["rentals"] });
    // A booking changes what the storefront may show, so drop the catalogue too.
    void queryClient.invalidateQueries({ queryKey: ["products"] });
  };

  const offlineNotice = () => toast({
    title: "You're offline",
    description: "Bookings need a connection so two counters can't promise the same outfit. Reconnect and try again — your typed details stay in the form.",
    variant: "destructive",
  });

  function failure(title: string) {
    return (err: unknown) => {
      if (!isOnline) return offlineNotice();
      toast({ title, description: (err as { data?: { message?: string } })?.data?.message ?? "Try again", variant: "destructive" });
    };
  }

  const saveMut = useMutation({
    mutationFn: (vars: { id?: string; data: RentalBookingInput }) => (vars.id ? updateRental(vars.id, vars.data) : createRental(vars.data)),
    onSuccess: (booking) => {
      invalidate();
      setPanelOpen(false);
      setEditing(null);
      toast({ title: editing ? "Booking updated" : `Booking ${booking.bookingNumber} created` });
    },
    onError: failure("Could not save the booking"),
  });

  const pickupMut = useMutation({
    mutationFn: (id: string) => markRentalPickedUp(id),
    onSuccess: () => { invalidate(); toast({ title: "Marked as picked up" }); },
    onError: failure("Could not update"),
  });

  const returnMut = useMutation({
    mutationFn: (vars: { id: string; lateFee: number; damageCharge: number }) => markRentalReturned(vars.id, vars),
    onSuccess: () => { invalidate(); setReturning(null); toast({ title: "Returned — items free to rent again" }); },
    onError: failure("Could not close the booking"),
  });

  const cancelMut = useMutation({
    mutationFn: (id: string) => cancelRental(id),
    onSuccess: () => { invalidate(); toast({ title: "Booking cancelled" }); },
    onError: failure("Could not cancel"),
  });

  const collectMut = useMutation({
    mutationFn: (booking: RentalBooking) => settleRental(booking.id, {
      amount: booking.balanceDue, expectedAdvancePaid: booking.advancePaid,
      paymentMode: collectionMode, reference: collectionReference.trim() || undefined,
    }),
    onSuccess: () => { invalidate(); setCollecting(null); toast({ title: t("rental.collection.saved") }); },
    onError: failure(t("rental.collection.failed")),
  });

  const refundAmount = (booking: RentalBooking) => (booking.depositHeld ?? 0) + (booking.status === "cancelled" ? booking.advancePaid : 0);
  const refundMut = useMutation({
    mutationFn: (booking: RentalBooking) => refundRental(booking.id, { amount: refundAmount(booking), paymentMode: refundMode, reason: refundReason.trim() }, refundPin),
    onSuccess: () => { invalidate(); setRefunding(null); setRefundPin(""); toast({ title: t("rental.refund.saved") }); },
    onError: failure(t("rental.refund.failed")),
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => deleteRental(id),
    onSuccess: () => { invalidate(); setDeleting(null); toast({ title: "Booking moved to recycle bin" }); },
    onError: failure("Could not delete"),
  });

  const all = bookingsQ.data ?? [];
  const hasLegacy = all.some((booking) => booking.financialVersion !== 1);
  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return all
      .filter((b) => {
        if (filter === "all") return true;
        if (filter === "open") return b.status === "booked" || b.status === "picked_up";
        return b.status === filter;
      })
      .filter((b) => {
        if (!term) return true;
        return [b.customerName, b.customerPhone, b.bookingNumber, ...b.items.map((i) => i.name)]
          .join(" ").toLowerCase().includes(term);
      });
  }, [all, filter, search]);

  const summary = summaryQ.data;

  function openCreate() { setEditing(null); setPanelOpen(true); }
  function openEdit(booking: RentalBooking) { setEditing(booking); setPanelOpen(true); }

  return (
    <div
      className={cn("app-docked-page", isResizing ? "" : "transition-[padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]")}
      style={panelOpen && isDesktop ? { paddingRight: panelWidth + 24 } : undefined}
    >
      <div className="space-y-4">
        {!isOnline && (
          <div role="status" className="rounded-[12px] border border-amber-200 bg-amber-50 px-4 py-3 text-[12px] font-semibold text-amber-900">
            Showing the last bookings saved on this device. New bookings and returns need a connection, so the same outfit can never be promised twice.
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <Kpi icon={<Shirt size={16} />} label="Out with customers" value={String(summary?.outNow ?? 0)} tone="violet" />
          <Kpi icon={<CalendarDays size={16} />} label="Due back today" value={String(summary?.dueToday ?? 0)} tone="blue" />
          <Kpi icon={<AlertTriangle size={16} />} label="Overdue" value={String(summary?.overdue ?? 0)} tone={summary?.overdue ? "rose" : "green"} />
          <Kpi icon={<IndianRupee size={16} />} label="Yet to collect" value={inr(summary?.pendingCollection ?? 0)} tone="green" />
        </div>

        <div className="overflow-hidden rounded-[14px] border border-[#e6ecf4] bg-white shadow-[0_8px_24px_rgba(15,35,80,0.04)]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#eef2f8] px-5 py-3.5">
            <div>
              <h3 className="font-display text-[14px] font-black tracking-tight text-[var(--brand-ink)]">Rental bookings</h3>
              <p className="mt-0.5 text-[11.5px] text-ink-muted">
                A booked outfit is hidden from customers for its dates and comes back the day it is returned.
              </p>
            </div>
            <Button onClick={openCreate} style={{ background: "linear-gradient(180deg,var(--brand) 0%,var(--brand-strong) 100%)" }} className="h-11 lg:mouse:h-9 gap-2 rounded-[9px] font-bold text-white hover:opacity-95">
              <Plus size={15} /> New Booking
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b border-[#eef2f8] px-5 py-3">
            <div className="flex flex-wrap gap-1.5">
              {FILTERS.map((f) => (
                <button
                  key={f.key}
                  onClick={() => setFilter(f.key)}
                  className={cn(
                    "inline-flex h-11 items-center rounded-[8px] px-3 text-[11.5px] font-bold transition-colors lg:mouse:h-auto lg:mouse:px-2.5 lg:mouse:py-1.5",
                    filter === f.key ? "bg-[var(--brand)] text-white" : "bg-[#f1f5fa] text-[#52627e] hover:bg-[#e6ecf4]",
                  )}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <div className="relative ml-auto min-w-[200px] flex-1 sm:max-w-[280px]">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-icon" />
              <Input
                className="h-11 lg:mouse:h-9 pl-8"
                placeholder="Name, mobile, booking no."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          {bookingsQ.isLoading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-ink-muted"><Loader2 size={16} className="animate-spin" /> Loading…</div>
          ) : bookingsQ.isError ? (
            <div className="py-12 text-center text-[13px] text-rose-600">Couldn't load bookings. Check your connection.</div>
          ) : rows.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center">
              <span className="grid h-12 w-12 place-items-center rounded-full bg-[var(--brand-soft)] text-[var(--brand)]"><Shirt size={22} /></span>
              <p className="text-[13px] font-bold text-[var(--brand-ink)]">{all.length === 0 ? "No rentals booked yet" : "Nothing matches this filter"}</p>
              <p className="max-w-[380px] text-[12px] text-ink-muted">
                {all.length === 0
                  ? "Take a booking with the renter's name, address and mobile, and the dates the outfit is needed."
                  : "Try another status or clear the search."}
              </p>
            </div>
          ) : (
            <div className="app-table-scroll overflow-x-auto">
              <table className="trade-mobile-table w-full text-[13px]">
                <thead className="bg-[#f7f9fd] text-[11px] uppercase tracking-wide text-ink-muted">
                  <tr>
                    <th className="px-5 py-2.5 text-left font-bold">Renter</th>
                    <th className="px-5 py-2.5 text-left font-bold">Items</th>
                    <th className="px-5 py-2.5 text-left font-bold">Rented for</th>
                    <th className="px-5 py-2.5 text-left font-bold">Status</th>
                    <th className="px-5 py-2.5 text-right font-bold">Balance</th>
                    <th className="px-5 py-2.5 text-right font-bold">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((booking, i) => {
                    const chip = STATUS_CHIP[booking.status] ?? STATUS_CHIP.booked;
                    const open = booking.status === "booked" || booking.status === "picked_up";
                    return (
                      <tr key={booking.id} className={i < rows.length - 1 ? "border-b border-[#eef2f8]" : ""}>
                        <td data-label="Renter" className="px-5 py-3 align-top">
                          <p className="font-bold text-[var(--brand-ink)]">{booking.customerName}</p>
                          <p className="mt-0.5 flex items-center gap-1 text-[11.5px] text-[#52627e]"><Phone size={11} /> {booking.customerPhone || "—"}</p>
                          {booking.customerAddress && (
                            <p className="mt-0.5 flex max-w-[240px] items-start gap-1 text-[11px] text-ink-muted">
                              <MapPin size={11} className="mt-[2px] shrink-0" />
                              <span className="line-clamp-2">{booking.customerAddress}</span>
                            </p>
                          )}
                          <span className="mt-1 inline-block rounded-[5px] bg-[#f1f5fa] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#52627e]">{booking.bookingNumber}</span>
                        </td>
                        <td data-label="Items" className="px-5 py-3 align-top">
                          <ul className="space-y-1.5">
                            {booking.items.map((item, idx) => (
                              <li key={item.id ?? idx} className="flex items-center gap-2 text-[12px] text-[#344668]">
                                <GarmentThumb src={item.productId ? imageFor.get(item.productId) : null} alt={item.name} />
                                <span className="min-w-0">
                                  <span className="font-semibold">{item.qty}</span> × {item.name}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </td>
                        <td data-label="Rented for" className="px-5 py-3 align-top">
                          <p className="flex items-center gap-1.5 font-semibold text-[var(--brand-ink)]">
                            <CalendarRange size={13} className="text-[#8492ac]" />
                            {fmtDay(booking.fromDateKey)} – {fmtDay(booking.toDateKey)}
                          </p>
                          <p className="mt-0.5 text-[11px] text-ink-muted">{daysOut(booking)} day{daysOut(booking) === 1 ? "" : "s"}</p>
                        </td>
                        <td data-label="Status" className="px-5 py-3 align-top">
                          <span className={cn("rounded-[7px] px-2 py-[3px] text-[11px] font-bold", CHIP_TONES[chip.tone])}>{chip.label}</span>
                          {booking.isOverdue && (
                            <span className={cn("mt-1 block w-fit rounded-[7px] px-2 py-[3px] text-[11px] font-bold", CHIP_TONES.red)}>Overdue</span>
                          )}
                        </td>
                        <td data-label="Balance" className="px-5 py-3 text-right align-top">
                          <p className="font-bold text-[var(--brand-ink)]">{inr(booking.balanceDue)}</p>
                          {booking.depositAmount > 0 && <p className="mt-0.5 text-[11px] text-ink-muted">{inr(booking.depositHeld ?? booking.depositAmount)} {t(booking.financialVersion === 1 ? "rental.money.depositHeld" : "rental.money.depositUnverified")}</p>}
                        </td>
                        <td data-label="Actions" className="px-5 py-3 align-top">
                          <div className="flex flex-wrap items-center justify-end gap-2 lg:mouse:gap-1.5">
                            {booking.financialVersion === 1 && booking.status === "returned" && booking.balanceDue > 0 && (
                              <Button variant="outline" className="h-11 lg:mouse:h-8 gap-1.5 rounded-[8px] px-2.5 text-[11.5px] font-bold" disabled={!isOnline} onClick={() => { setCollecting(booking); setCollectionMode("cash"); setCollectionReference(""); }}>
                                <IndianRupee size={13} /> {t("rental.collection.action")}
                              </Button>
                            )}
                            {booking.financialVersion === 1 && ["returned", "cancelled"].includes(booking.status) && refundAmount(booking) > 0 && (
                              <Button variant="outline" className="h-11 gap-1.5 rounded-lg px-2.5 text-xs" disabled={!isOnline} onClick={() => { setRefunding(booking); setRefundMode("cash"); setRefundReason(""); setRefundPin(""); }}>
                                <Undo2 size={13} /> {t("rental.refund.action")}
                              </Button>
                            )}
                            {booking.financialVersion === 1 && booking.status === "booked" && (
                              <Button variant="outline" className="h-11 lg:mouse:h-8 gap-1.5 rounded-[8px] px-2.5 text-[11.5px] font-bold" disabled={pickupMut.isPending} onClick={() => pickupMut.mutate(booking.id)}>
                                <Check size={13} /> Picked up
                              </Button>
                            )}
                            {open && booking.financialVersion === 1 && (
                              <Button variant="outline" className="h-11 lg:mouse:h-8 gap-1.5 rounded-[8px] border-emerald-200 px-2.5 text-[11.5px] font-bold text-emerald-700 hover:bg-emerald-50" onClick={() => setReturning(booking)}>
                                <Undo2 size={13} /> Return
                              </Button>
                            )}
                            {open && booking.financialVersion === 1 && (
                              <button onClick={() => openEdit(booking)} className="grid h-11 w-11 place-items-center lg:mouse:h-8 lg:mouse:w-8 rounded-[8px] text-[#536583] hover:bg-[#eef2f8]" aria-label="Edit booking"><Pencil size={14} /></button>
                            )}
                            {booking.status === "booked" && booking.financialVersion === 1 && (
                              <button onClick={() => cancelMut.mutate(booking.id)} className="grid h-11 w-11 place-items-center lg:mouse:h-8 lg:mouse:w-8 rounded-[8px] text-[#536583] hover:bg-[#eef2f8]" aria-label="Cancel booking"><X size={15} /></button>
                            )}
                            {booking.financialVersion !== 1 && booking.status === "cancelled" && booking.depositAmount === 0 && booking.advancePaid === 0 && <button onClick={() => setDeleting(booking)} className="grid h-11 w-11 place-items-center lg:mouse:h-8 lg:mouse:w-8 rounded-[8px] text-rose-500 hover:bg-rose-50" aria-label="Delete booking"><Trash2 size={14} /></button>}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {hasLegacy && <p role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">{t("rental.money.legacy")}</p>}

      <Dialog open={Boolean(refunding)} onOpenChange={(open) => { if (!open && !refundMut.isPending) { setRefunding(null); setRefundPin(""); } }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>{t("rental.refund.action")}</DialogTitle></DialogHeader>
          <p>{refunding?.customerName} · {refunding?.bookingNumber}</p>
          <p className="text-xl font-bold">{inr(refunding ? refundAmount(refunding) : 0)}</p>
          <p className="text-sm text-muted-foreground">{t("rental.refund.help")}</p>
          <Label htmlFor="rental-refund-mode">{t("rental.collection.mode")}</Label>
          <select id="rental-refund-mode" className="h-11 rounded-md border bg-background px-3" value={refundMode} onChange={(event) => setRefundMode(event.target.value)} disabled={refundMut.isPending}>
            {(["cash", "upi", "bank", "card", "other"] as const).map((mode) => <option key={mode} value={mode}>{t(`rental.collection.${mode}`)}</option>)}
          </select>
          <Label htmlFor="rental-refund-reason">{t("rental.refund.reason")}</Label>
          <Input id="rental-refund-reason" value={refundReason} onChange={(event) => setRefundReason(event.target.value)} disabled={refundMut.isPending} />
          <Label htmlFor="rental-refund-pin">{t("rental.refund.pin")}</Label>
          <Input id="rental-refund-pin" type="password" inputMode="numeric" autoComplete="off" value={refundPin} onChange={(event) => setRefundPin(event.target.value)} disabled={refundMut.isPending} />
          <Button disabled={!isOnline || refundMut.isPending || !refundReason.trim() || !refundPin} onClick={() => refunding && refundMut.mutate(refunding)}>{t(refundMut.isPending ? "rental.collection.saving" : "rental.refund.confirm")}</Button>
        </DialogContent>
      </Dialog>

      <RentalBookingPanel
        open={panelOpen}
        editing={editing}
        saving={saveMut.isPending}
        width={panelWidth}
        onResizeStart={onResizeStart}
        onClose={() => { setPanelOpen(false); setEditing(null); }}
        onSubmit={(data) => saveMut.mutate({ id: editing?.id, data })}
      />

      <ReturnDialog
        key={returning?.id ?? "no-return"}
        booking={returning}
        saving={returnMut.isPending}
        onClose={() => setReturning(null)}
        onConfirm={(lateFee, damageCharge) => returning && returnMut.mutate({ id: returning.id, lateFee, damageCharge })}
      />

      <Dialog open={collecting !== null} onOpenChange={(open) => !open && !collectMut.isPending && setCollecting(null)}>
        <DialogContent className="max-w-[400px]">
          <DialogHeader><DialogTitle>{t("rental.collection.title")}</DialogTitle></DialogHeader>
          <p className="text-sm">{collecting?.bookingNumber} · {collecting?.customerName}</p>
          <p className="text-xl font-bold">{t("rental.collection.balance")}: {inr(collecting?.balanceDue ?? 0)}</p>
          <p className="text-sm text-muted-foreground">{t("rental.collection.help")}</p>
          <Label htmlFor="rental-collection-mode">{t("rental.collection.mode")}</Label>
          <select id="rental-collection-mode" className="h-11 rounded-md border bg-background px-3" value={collectionMode} onChange={(event) => setCollectionMode(event.target.value)} disabled={collectMut.isPending}>
            <option value="cash">{t("rental.collection.cash")}</option><option value="upi">{t("rental.collection.upi")}</option><option value="bank">{t("rental.collection.bank")}</option><option value="card">{t("rental.collection.card")}</option><option value="other">{t("rental.collection.other")}</option>
          </select>
          <Label htmlFor="rental-collection-reference">{t("rental.collection.reference")}</Label>
          <Input id="rental-collection-reference" maxLength={160} value={collectionReference} onChange={(event) => setCollectionReference(event.target.value)} disabled={collectMut.isPending} />
          <div className="flex gap-2">
            <Button variant="outline" disabled={collectMut.isPending} onClick={() => setCollecting(null)}>{t("rental.collection.cancel")}</Button>
            <Button disabled={!isOnline || collectMut.isPending} onClick={() => collecting && collectMut.mutate(collecting)}>{collectMut.isPending ? t("rental.collection.saving") : t("rental.collection.confirm")}</Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={deleting !== null} onOpenChange={(o) => !o && setDeleting(null)}>
        <DialogContent className="max-w-[380px]">
          <DialogHeader><DialogTitle className="font-display text-[16px] font-black text-[var(--brand-ink)]">Delete this booking?</DialogTitle></DialogHeader>
          <p className="text-[12px] text-[#52627e]">
            {deleting?.bookingNumber} for {deleting?.customerName} will move to the recycle bin, and its items become free to rent again.
          </p>
          <div className="flex gap-2.5 pt-2">
            <Button variant="outline" className="h-11 flex-1 rounded-[10px] font-bold" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button className="h-11 flex-1 gap-2 rounded-[10px] bg-rose-600 font-black text-white hover:bg-rose-700" disabled={deleteMut.isPending} onClick={() => deleting && deleteMut.mutate(deleting.id)}>
              {deleteMut.isPending ? <Loader2 size={15} className="animate-spin" /> : <Trash2 size={15} />} Delete
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ReturnDialog({ booking, saving, onClose, onConfirm }: {
  booking: RentalBooking | null;
  saving: boolean;
  onClose: () => void;
  onConfirm: (lateFee: number, damageCharge: number) => void;
}) {
  const { t } = useAppLanguage();
  const [lateFee, setLateFee] = useState("0");
  const [damageCharge, setDamageCharge] = useState("0");
  useEffect(() => { setLateFee("0"); setDamageCharge("0"); }, [booking?.id]);

  return (
    <Dialog
      open={booking !== null}
      onOpenChange={(open) => {
        if (open) return;
        setLateFee("0");
        setDamageCharge("0");
        onClose();
      }}
    >
      <DialogContent className="max-w-[400px]">
        <DialogHeader><DialogTitle className="font-display text-[16px] font-black text-[var(--brand-ink)]">Take the items back</DialogTitle></DialogHeader>
        {booking && (
          <div className="space-y-3">
            <div className="rounded-[10px] bg-[#f7f9fd] px-3.5 py-2.5 text-[12px] text-[#52627e]">
              <p className="font-bold text-[var(--brand-ink)]">{booking.customerName} · {booking.bookingNumber}</p>
              <p className="mt-0.5">{booking.items.map((i) => `${i.qty} × ${i.name}`).join(", ")}</p>
              <p className="mt-0.5">Due {fmtDay(booking.toDateKey)}{booking.isOverdue ? " · overdue" : ""}</p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="rental-return-late-fee" className="mb-1.5 block text-[12px] font-semibold text-[#45577a]">Late fee (₹)</Label>
                <Input id="rental-return-late-fee" className="h-10" type="number" min="0" step="0.01" value={lateFee} onChange={(e) => setLateFee(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="rental-return-damage" className="mb-1.5 block text-[12px] font-semibold text-[#45577a]">Damage charge (₹)</Label>
                <Input id="rental-return-damage" className="h-10" type="number" min="0" step="0.01" value={damageCharge} onChange={(e) => setDamageCharge(e.target.value)} />
              </div>
            </div>
            <p className="text-[11px] text-ink-muted">
              {t("rental.money.returnHelp")}
            </p>
            <div className="flex gap-2.5 pt-1">
              <Button variant="outline" className="h-11 flex-1 rounded-[10px] font-bold" onClick={onClose}>Cancel</Button>
              <Button
                className="h-11 flex-1 gap-2 rounded-[10px] bg-emerald-700 font-black text-white hover:bg-emerald-800"
                disabled={saving}
                onClick={() => onConfirm(Number(lateFee) || 0, Number(damageCharge) || 0)}
              >
                {saving ? <Loader2 size={15} className="animate-spin" /> : <Undo2 size={15} />} Mark returned
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The garment, so the counter hands over the right outfit.
 *
 * A rental is a specific physical piece leaving the shop for a run of days, and
 * "1 × Lehenga" on a list of forty bookings does not tell anyone which one. The
 * shirt outline stands in for a product with no photo yet, so the column keeps
 * its rhythm instead of collapsing on the rows that have none.
 */
function GarmentThumb({ src, alt }: { src?: string | null; alt: string }) {
  return (
    <span className="grid h-9 w-9 shrink-0 place-items-center overflow-hidden rounded-[8px] bg-[var(--brand-soft)] text-[var(--brand)]">
      {src
        ? <img src={src} alt={alt} loading="lazy" className="h-full w-full object-cover" />
        : <Shirt size={15} aria-hidden />}
    </span>
  );
}

function Kpi({ icon, label, value, tone }: {
  icon: React.ReactNode;
  label: string;
  value: string;
  tone: "blue" | "violet" | "green" | "rose";
}) {
  const ring =
    tone === "blue" ? "bg-[var(--brand-soft)] text-[var(--brand)]"
      : tone === "violet" ? "bg-violet-50 text-violet-600"
        : tone === "rose" ? "bg-rose-50 text-danger-ink"
          : "bg-emerald-50 text-success-ink";
  return (
    <div className="rounded-[14px] border border-[#e6ecf4] bg-white px-5 py-4 shadow-[0_8px_24px_rgba(15,35,80,0.04)]">
      <div className="flex items-center justify-between">
        <p className="text-[11px] font-semibold text-ink-muted">{label}</p>
        <span className={`grid h-11 w-11 place-items-center lg:mouse:h-8 lg:mouse:w-8 rounded-[9px] ${ring}`}>{icon}</span>
      </div>
      <p className="mt-1.5 truncate font-display text-[24px] font-black leading-none text-[var(--brand-ink)]">{value}</p>
    </div>
  );
}
