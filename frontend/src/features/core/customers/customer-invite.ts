// Load these offer rules and translations only when the shop requests live coupons.
import { MARKETS, type MarketCode } from "@/lib/market";
import { formatMoney } from "@/lib/money";
import type { Offer } from "@/types/api";
import { fetchCurrentOffers } from "@/features/core/offers/api";

export function liveInviteCoupon(offer: Offer, shopId: string, now: number): boolean {
  return offer.shopId === shopId && offer.active && !offer.deletedAt && offer.scope === "all" &&
    Boolean(offer.code?.trim()) && !/[\r\n]/.test(offer.code ?? "") &&
    Number.isFinite(offer.value) && offer.value > 0 &&
    (offer.type === "flat" || (offer.type === "percentage" && offer.value <= 100)) &&
    (!offer.validFrom || Date.parse(offer.validFrom) <= now) &&
    (!offer.validTo || Date.parse(offer.validTo) > now) &&
    (!offer.usageLimit || offer.usedCount < offer.usageLimit);
}

export function couponTerms(coupon: Offer, market: MarketCode, language: "hi" | "en") {
  const hi = language === "hi";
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
  return details.join(" ");
}

export async function inviteCoupons(shopId: string, market: MarketCode) {
  const offers = await fetchCurrentOffers();
  const now = Date.now();
  return offers.filter(offer => liveInviteCoupon(offer, shopId, now)).map(offer => ({
    id: offer.id, code: offer.code, title: offer.title, shopId, validTo: offer.validTo,
    terms: { en: couponTerms(offer, market, "en"), hi: couponTerms(offer, market, "hi") },
  }));
}
