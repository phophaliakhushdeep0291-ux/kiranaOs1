import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { MessageCircle, Search } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/features/core/auth/useAuth";
import { fetchCurrentOffers } from "@/features/core/offers/api";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { useFeature } from "@/features/core/subscription/access";
import { assertCurrentOfflineScope, offlineDB } from "@/lib/offline/db";
import { loadAuthSession } from "@/lib/storage/auth-storage";
import { cn } from "@/lib/utils";
import type { Shop } from "@/types/api";
import type { CustomerWithLedger } from "../../customer-ledger-data";
import { defaultInviteNote, inviteLink, inviteRecipient, inviteText, lastPurchaseTimes, liveInviteCoupon, matchingInviteRecipients } from "../../customer-invite";

type Props = { className?: string } & (
  { customer: CustomerWithLedger; customers?: never } |
  { customers: CustomerWithLedger[]; customer?: never }
);

export function CustomerInvite({ customer, customers, className }: Props) {
  const { user, shop } = useAuth();
  const { t } = useAppLanguage();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  if (!shop?.id || !user || !["owner", "admin"].includes(user.role) || (user.shopId && user.shopId !== shop.id)) return null;
  const recipient = customer ?? (picked ? customers?.find(row => row.id === picked) : null);
  const market = shop.countryCode === "AE" ? "AE" : "IN";
  const phone = recipient && inviteRecipient(recipient, shop.id, market);
  function close() { setOpen(false); setPicked(null); }

  return (
    <Dialog open={open} onOpenChange={next => next ? setOpen(true) : close()}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" className={cn("rounded-xl border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100", className)}>
          <MessageCircle aria-hidden />{t("customers.invite.action")}
        </Button>
      </DialogTrigger>
      {open && <DialogContent key={shop.id} className="grid-cols-1 gap-3 p-4 sm:p-5">
        <DialogHeader className="pr-8 text-left">
          <DialogTitle className="flex items-center gap-2 text-base"><MessageCircle className="size-5 text-emerald-700" />{t("customers.invite.title")}</DialogTitle>
          <DialogDescription>{recipient ? t("customers.invite.manual") : t("customers.action.selectCustomer")}</DialogDescription>
        </DialogHeader>
        {recipient ? <>
          <div className="flex items-center justify-between gap-2 rounded-xl bg-slate-50 px-3 py-2">
            <div className="min-w-0"><p className="truncate text-sm font-bold">{recipient.name}</p>
              <p className="text-xs text-slate-600">{phone ? "+" + phone : t("customers.invite.invalid")}</p>
            </div>
            {customers && <Button variant="link" size="sm" onClick={() => setPicked(null)}>{t("billing.summary.change")}</Button>}
          </div>
          {phone && <InviteComposer key={JSON.stringify([user.id, recipient.id, phone])} phone={phone} userId={user.id} shop={shop} name={recipient.name} close={close} />}
        </> : customers && <InvitePicker customers={customers} shop={shop} pick={setPicked} />}
      </DialogContent>}
    </Dialog>
  );
}

export function InvitePicker({ customers, shop, pick }: { customers: CustomerWithLedger[]; shop: Shop; pick: (id: string) => void }) {
  const { t } = useAppLanguage();
  const [search, setSearch] = useState("");
  const [days, setDays] = useState(0);
  const [limit, setLimit] = useState(30);
  const history = useQuery({
    queryKey: ["invite-purchase-times", shop.id],
    enabled: days > 0, networkMode: "always", retry: false, gcTime: 0,
    queryFn: async () => {
      const scope = { tenant_id: shop.id, store_id: shop.id };
      assertCurrentOfflineScope(scope);
      const [bills, mappings] = await Promise.all([
        offlineDB.getAll<Record<string, unknown>>("bills"),
        offlineDB.getAll<Record<string, unknown>>("id_mappings"),
      ]);
      assertCurrentOfflineScope(scope);
      return lastPurchaseTimes(customers, bills, mappings);
    },
  });
  const matches = useMemo(() => matchingInviteRecipients({
    customers, shopId: shop.id, market: shop.countryCode === "AE" ? "AE" : "IN",
    history: history.data, search, days, now: Date.now(),
  }), [customers, history.data, days, search, shop.id, shop.countryCode]);
  return <>
    <div className="relative">
      <Search className="absolute left-3 top-3 size-4 text-slate-500" />
      <Input type="search" value={search} className="h-11 pl-9" placeholder={t("customers.searchShort")} aria-label={t("customers.searchShort")}
        onChange={e => { setSearch(e.target.value); setLimit(30); }} />
    </div>
    <fieldset>
      <legend className="mb-2 text-xs font-semibold text-slate-600">{t("customers.invite.since")}</legend>
      <div className="flex flex-wrap gap-1.5">
        {[0, 30, 60, 90].map(n => <button type="button" key={n} aria-pressed={days === n}
          className={cn("min-h-10 rounded-full px-3 text-xs font-semibold", n === days ? "bg-primary text-primary-foreground" : "bg-slate-100 text-slate-700")}
          onClick={() => { setDays(n); setLimit(30); }}>
          {n ? t("customers.invite.days", { days: n }) : t("customers.filter.allCustomers")}
        </button>)}
      </div>
    </fieldset>
    <div className="max-h-[45dvh] divide-y overflow-y-auto rounded-xl border">
      {days > 0 && history.isError ? <p role="alert" className="p-4 text-sm">{t("customers.invite.historyError")}</p>
        : days > 0 && history.isPending ? <p role="status" className="p-4 text-sm">{t("customers.list.loadingCustomers")}</p>
        : !matches.length ? <p className="p-4 text-sm">{t("customers.list.none")}</p>
        : matches.slice(0, limit).map(({ row, number, age }) =>
          <button type="button" className="flex w-full items-center gap-3 p-3 text-left hover:bg-slate-50" key={row.id} onClick={() => pick(row.id)}>
            <span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold">{row.name}</span>
              <span className="text-xs text-slate-500">+{number}</span></span>
            {days > 0 && age !== null && <span className="text-xs text-slate-600">{t("customers.invite.ago", { days: age })}</span>}
          </button>)}
      {matches.length > limit && <Button variant="link" className="w-full" onClick={() => setLimit(limit + 30)}>{t("customers.invite.more")}</Button>}
    </div>
  </>;
}

export function InviteComposer({ shop, userId, phone, name, close }: { shop: Shop; userId: string; phone: string; name: string; close: () => void }) {
  const { t, language } = useAppLanguage();
  const [lang, setLang] = useState<"en" | "hi">(language === "hi" ? "hi" : "en");
  const [notes, setNotes] = useState(() => ({ hi: defaultInviteNote("hi"), en: defaultInviteNote("en") }));
  const [consent, setConsent] = useState(false);
  const [couponId, setCouponId] = useState("");
  const [stale, setStale] = useState(false);
  const pricing = useFeature("dynamic_customer_pricing");
  const offers = useQuery({
    queryKey: ["invite-offers", shop.id], queryFn: fetchCurrentOffers,
    enabled: pricing.allowed, retry: false, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const now = Date.now();
  const unavailable = offers.isError || offers.isPaused;
  const coupons = unavailable || !pricing.allowed ? [] : (offers.data ?? []).filter(o => liveInviteCoupon(o, shop.id, now));
  const coupon = coupons.find(o => o.id === couponId);
  const market = shop.countryCode === "AE" ? "AE" : "IN";
  const message = inviteText({ shop: shop.name, name, market, language: lang, note: notes[lang], coupon });
  const needsRefresh = Boolean(couponId && (stale || !coupon));
  function openWhatsApp() {
    const session = loadAuthSession();
    if (session.shop?.id !== shop.id || session.user?.id !== userId ||
        (session.user.shopId && session.user.shopId !== shop.id) || !["owner", "admin"].includes(session.user.role)) return close();
    if (couponId && (!coupon || needsRefresh || offers.isFetching ||
        !liveInviteCoupon(coupon, shop.id, Date.now()) || Date.now() - offers.dataUpdatedAt > 60_000)) {
      setStale(true);
      return;
    }
    const url = inviteLink(phone, message, consent);
    if (url && notes[lang].trim()) {
      window.open(url, "_blank", "noopener,noreferrer");
      close();
    }
  }
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm font-semibold">{t("settings.language")}</span>
      <div className="flex rounded-xl bg-slate-100 p-1">
        {(["hi", "en"] as const).map(code => <button type="button" key={code} aria-pressed={lang === code}
          onClick={() => setLang(code)} className={cn("min-h-9 rounded-lg px-4 text-sm", lang === code && "bg-white font-semibold text-primary shadow-sm")}>
          {t(code === "hi" ? "settings.advanced.languageHindi" : "settings.advanced.languageEnglish")}
        </button>)}
      </div>
    </div>
    <label className="grid grid-cols-1 gap-1 text-sm font-semibold">{t("customers.invite.note")}
      <Textarea className="resize-y font-normal" rows={3} maxLength={350} lang={lang} value={notes[lang]}
        onChange={e => setNotes({ ...notes, [lang]: e.target.value })} />
    </label>
    {!pricing.loading && !pricing.allowed && !couponId && <p className="text-xs text-muted-foreground">{t("customers.invite.plan")}</p>}
    {(pricing.allowed || couponId) && <div className="space-y-1 text-xs">
      <label className="flex flex-wrap items-center gap-2 font-semibold">
        {t("billing.summary.couponFallbackTitle")}
        <select value={couponId} onChange={e => { setCouponId(e.target.value); setStale(false); }}
          className="h-11 min-w-0 flex-1 rounded-lg border bg-white px-2 text-sm" disabled={offers.isFetching}>
          <option value="">{offers.isFetching ? t("customers.invite.loading") : t("customers.invite.none")}</option>
          {couponId && !coupon && <option value={couponId} disabled>{t("customers.invite.expired")}</option>}
          {coupons.map(o => <option key={o.id} value={o.id}>{o.code} · {o.title}</option>)}
        </select>
      </label>
      {(unavailable || needsRefresh) ? <div role="alert" className="flex items-center gap-2 text-amber-800">
        {needsRefresh ? t("customers.invite.expired") : t("customers.invite.unavailable")}
        <Button size="sm" variant="link" disabled={offers.isFetching} onClick={() => {
          setCouponId(""); setStale(false); void offers.refetch();
        }}>{t("sync.attention.retry")}</Button>
      </div> : !offers.isFetching && !coupons.length && <p className="py-1 text-muted-foreground">
        {t("customers.invite.noCoupons")} <Link href="/offers" className="font-semibold text-primary underline">{t("customers.invite.manage")}</Link>
      </p>}
    </div>}
    <section className="rounded-xl bg-emerald-50 p-3">
      <h3 className="mb-1 text-xs font-bold text-emerald-800">{t("customers.invite.preview")}</h3>
      <p lang={lang} className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm leading-5 text-slate-800">{message}</p>
    </section>
    <label className="flex cursor-pointer items-start gap-2 text-xs leading-5 text-slate-700">
      <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-emerald-700" checked={consent}
        onChange={e => setConsent(e.target.checked)} />{t("customers.invite.permission")}
    </label>
    <Button type="button" onClick={openWhatsApp} disabled={!consent || !notes[lang].trim() || needsRefresh || Boolean(couponId && offers.isFetching)}
      className="w-full rounded-xl border-emerald-700 bg-emerald-700 text-white hover:bg-emerald-800">
      <MessageCircle />{t("customers.invite.open")}
    </Button>
  </>;
}
