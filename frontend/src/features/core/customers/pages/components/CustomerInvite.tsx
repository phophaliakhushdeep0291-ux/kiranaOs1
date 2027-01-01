import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { MessageCircle, Search } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/features/core/auth/useAuth";
import { isMergedBillTwin } from "@/features/core/sync/bill-reconciliation";
import { normalizeUaeMobile, type MarketCode } from "@/lib/market";
import { customerIdentityGraph, customerReadIdentityKeys, customerReference } from "@/lib/offline/read-indexes";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { useFeature } from "@/features/core/subscription/access";
import { assertCurrentOfflineScope, offlineDB } from "@/lib/offline/db";
import { loadAuthSession } from "@/lib/storage/auth-storage";
import { cn } from "@/lib/utils";
import type { Shop } from "@/types/api";
import type { CustomerWithLedger } from "../../customer-ledger-data";

type Row = Record<string, unknown>;
type Language = "hi" | "en";

export function inviteNumber(mobile: string | null | undefined, market: MarketCode): string | null {
  if (typeof mobile !== "string") return null;
  const digits = mobile.replace(/[\s()-]/g, "");
  if (market === "AE") return normalizeUaeMobile(digits)?.slice(1) ?? null;
  // Never strip an arbitrary country prefix or fall back to the WhatsApp contact picker.
  const match = /^(?:0|\+?91|0091)?([6-9]\d{9})$/.exec(digits);
  return match ? "91" + match[1] : null;
}

export function inviteRecipient(customer: CustomerWithLedger, shopId: string, market: MarketCode) {
  if (customer.deletedAt || customer.deleted_at || customer.ledger_only ||
      [customer.shopId, customer.tenant_id, customer.store_id].some(id => id && id !== shopId)) return null;
  return inviteNumber(customer.mobile, market);
}

// Credit-ledger activity misses cash purchases. Read the shop's own bills only
// when the merchant asks for inactivity filtering, once for the whole list.
export function lastPurchaseTimes(customers: CustomerWithLedger[], bills: Row[], mappings: Row[]) {
  const expand = customerIdentityGraph(mappings);
  const latest = new Map<string, number>();
  for (const row of bills) {
    const id = customerReference(row);
    if (!id || row.deleted_at || row.deletedAt || isMergedBillTwin(row) ||
        /cancel|void|draft/i.test(String(row.status)) ||
        /return|refund/i.test(String(row.billType ?? row.bill_type)) ||
        String(row.sync_status ?? row.syncStatus).toLowerCase() === "conflict") continue;
    const time = Date.parse(String(row.businessDate ?? row.business_date ?? row.createdAt ?? row.created_at));
    if (Number.isFinite(time) && time > (latest.get(id) ?? 0)) latest.set(id, time);
  }
  const result = new Map<string, number>();
  for (const customer of customers) {
    for (const id of expand(customerReadIdentityKeys(customer))) {
      const date = latest.get(id);
      if (date && date > (result.get(customer.id) ?? 0)) result.set(customer.id, date);
    }
  }
  return result;
}

export function matchingInviteRecipients(input: {
  customers: CustomerWithLedger[]; shopId: string; market: MarketCode; history?: Map<string, number>;
  search: string; days: number; now: number;
}) {
  const { customers, shopId, market, history, search, days, now } = input;
  const query = search.trim().toLowerCase();
  const digits = query.replace(/[+\s()-]/g, "");
  return customers.flatMap(row => {
    const number = inviteRecipient(row, shopId, market);
    if (!number || !(row.name.toLowerCase().includes(query) || (digits && number.includes(digits)))) return [];
    const last = history?.get(row.id);
    const age = last ? Math.floor((now - last) / 86_400_000) : null;
    if (days && (age === null || age < days)) return [];
    return [{ row, number, age }];
  }).sort((a, b) => days ? Number(b.age) - Number(a.age) : a.row.name.localeCompare(b.row.name));
}

export function defaultInviteNote(language: Language): string {
  return language === "hi"
    ? "आपका साथ हमारे लिए बहुत मायने रखता है। जब भी फ़ुर्सत मिले, ज़रूर आइए। आपसे फिर मिलकर खुशी होगी! 😊"
    : "Thank you for shopping with us. We'd love to see you again whenever you're nearby! 😊";
}

export function inviteText(input: {
  name: string; shop: string; language: Language; note: string; terms?: string;
}) {
  const { name, shop, language, note, terms } = input;
  const hi = language === "hi";
  const clean = (text: string) => text.replace(/\s+/g, " ").trim();
  const greeting = hi ? `नमस्ते ${clean(name)} जी! ${clean(shop)} की ओर से एक छोटा सा संदेश।`
    : `Hi ${clean(name)}! It's ${clean(shop)} here.`;
  const paragraphs = [greeting, note.trim()];
  if (terms) paragraphs.push(terms);
  paragraphs.push(hi ? "ऐसे संदेश बंद करने के लिए STOP लिखें।" : "Reply STOP to opt out.");
  return paragraphs.join("\n\n");
}

export function inviteLink(number: string | null, text: string, consent: boolean): string | null {
  if (!consent || !number || !/^(?:91[6-9]\d{9}|9715[024568]\d{7})$/.test(number) || !text.trim()) return null;
  return `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
}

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
  const market = shop.countryCode === "AE" ? "AE" : "IN";
  const offers = useQuery({
    queryKey: ["invite-offers", shop.id, market],
    queryFn: async () => (await import("../../customer-invite")).inviteCoupons(shop.id, market),
    enabled: pricing.allowed, retry: false, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const now = Date.now();
  const unavailable = offers.isError || offers.isPaused;
  const coupons = unavailable || !pricing.allowed ? [] : (offers.data ?? []).filter(o =>
    o.shopId === shop.id && (!o.validTo || Date.parse(o.validTo) > now));
  const coupon = coupons.find(o => o.id === couponId);
  const message = inviteText({ shop: shop.name, name, language: lang, note: notes[lang], terms: coupon?.terms[lang] });
  const needsRefresh = Boolean(couponId && (stale || !coupon));
  function openWhatsApp() {
    const session = loadAuthSession();
    if (session.shop?.id !== shop.id || session.user?.id !== userId ||
        (session.user.shopId && session.user.shopId !== shop.id) || !["owner", "admin"].includes(session.user.role)) return close();
    if (couponId && (!coupon || needsRefresh || offers.isFetching ||
        (coupon.validTo && Date.parse(coupon.validTo) <= Date.now()) || Date.now() - offers.dataUpdatedAt > 60_000)) {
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
