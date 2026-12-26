import { isMergedBillTwin } from "@/features/core/sync/bill-reconciliation";
import { MARKETS, normalizeUaeMobile, type MarketCode } from "@/lib/market";
import { formatMoney } from "@/lib/money";
import { customerIdentityGraph, customerReadIdentityKeys, customerReference } from "@/lib/offline/read-indexes";
import type { Offer } from "@/types/api";
import type { CustomerWithLedger } from "./customer-ledger-data";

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

export function liveInviteCoupon(offer: Offer, shopId: string, now: number): boolean {
  return offer.shopId === shopId && offer.active && !offer.deletedAt && offer.scope === "all" &&
    Boolean(offer.code?.trim()) && !/[\r\n]/.test(offer.code ?? "") &&
    Number.isFinite(offer.value) && offer.value > 0 &&
    (offer.type === "flat" || (offer.type === "percentage" && offer.value <= 100)) &&
    (!offer.validFrom || Date.parse(offer.validFrom) <= now) &&
    (!offer.validTo || Date.parse(offer.validTo) > now) &&
    (!offer.usageLimit || offer.usedCount < offer.usageLimit);
}

export function defaultInviteNote(language: Language): string {
  return language === "hi"
    ? "आपका साथ हमारे लिए बहुत मायने रखता है। जब भी फ़ुर्सत मिले, ज़रूर आइए। आपसे फिर मिलकर खुशी होगी! 😊"
    : "Thank you for shopping with us. We'd love to see you again whenever you're nearby! 😊";
}

export function inviteText(input: {
  name: string; shop: string; market: MarketCode; language: Language; note: string; coupon?: Offer;
}) {
  const { name, shop, market, language, note, coupon } = input;
  const hi = language === "hi";
  const clean = (text: string) => text.replace(/\s+/g, " ").trim();
  const greeting = hi ? `नमस्ते ${clean(name)} जी! ${clean(shop)} की ओर से एक छोटा सा संदेश।`
    : `Hi ${clean(name)}! It's ${clean(shop)} here.`;
  const paragraphs = [greeting, note.trim()];
  if (coupon) {
    const money = (n: number) => formatMoney(n, MARKETS[market].currencyCode);
    const amount = coupon.type === "flat" ? money(coupon.value) : coupon.value + "%";
    const cappedByBill = coupon.type === "flat" && coupon.minBillAmount < coupon.value;
    const details = [hi
      ? `अगली खरीदारी पर ${amount}${cappedByBill ? " तक" : ""} की छूट के लिए बिल बनवाते समय कोड ${coupon.code} दिखाएँ।`
      : `Show code ${coupon.code} at checkout for ${cappedByBill ? "up to " : ""}${amount} off your next purchase.`];
    if (coupon.minBillAmount > 0) details.push(hi
      ? `न्यूनतम खरीदारी ${money(coupon.minBillAmount)}।` : `Minimum spend ${money(coupon.minBillAmount)}.`);
    if (coupon.type === "percentage" && coupon.maxDiscount > 0) details.push(hi
      ? `अधिकतम छूट ${money(coupon.maxDiscount)}।` : `Maximum discount ${money(coupon.maxDiscount)}.`);
    if (coupon.validTo) {
      const end = new Date(coupon.validTo).toLocaleString(hi ? "hi-IN" : MARKETS[market].locale, {
        day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
        timeZoneName: "short", timeZone: MARKETS[market].timeZone,
      });
      details.push(hi ? `${end} से पहले इस्तेमाल करें।` : `Use before ${end}.`);
    }
    if (coupon.usageLimit > 0) details.push(hi ? "सीमित कूपन उपलब्ध हैं।" : "Subject to availability.");
    paragraphs.push(details.join(" "));
  }
  paragraphs.push(hi ? "ऐसे संदेश बंद करने के लिए STOP लिखें।" : "Reply STOP to opt out.");
  return paragraphs.join("\n\n");
}

export function inviteLink(number: string | null, text: string, consent: boolean): string | null {
  if (!consent || !number || !/^(?:91[6-9]\d{9}|9715[024568]\d{7})$/.test(number) || !text.trim()) return null;
  return `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
}
