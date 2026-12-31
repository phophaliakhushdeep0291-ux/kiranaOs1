import { AppError } from "../../middleware/error.js";
import { toPaise } from "../../utils/money.js";

export function differentSaleError() {
  return new AppError(
    "This receipt ID already belongs to a different sale. Compare the items and payments before retrying.",
    409, "IDEMPOTENCY_KEY_REUSED",
  );
}

// A sale can be retried long after its sync events have expired. Compare the
// financial and stock facts on the posted receipt, never today's catalogue.
// Ignore generated IDs, row order, cashier notes and mutable product names.
function tenders(payments) {
  return payments.filter(p => p.mode !== "credit").map(p => {
    const intent = p.retailPaymentIntentId ?? p.retail_payment_intent_id ?? null;
    const reference = p.mode === "upi" && !intent
      ? p.upiReference ?? p.upi_reference ?? p.providerReference ?? null
      : null;
    return JSON.stringify([p.mode, toPaise(p.amount), intent, reference]);
  }).sort();
}

function optionCounts(options = []) {
  const counts = new Map();
  for (const option of options) {
    counts.set(option.optionId, (counts.get(option.optionId) ?? 0) + (option.quantity ?? 1));
  }
  return [...counts].map(pair => JSON.stringify(pair)).sort();
}

function lineKey(item) {
  return JSON.stringify([
    item.productId ?? null, item.productId ? null : item.name, item.quantity, item.enteredUnit,
    item.trackedUnitId ?? null, item.gstRate ?? 0, optionCounts(item.addons),
  ]);
}

function sameLine(item, saved) {
  // A local pack ID may have become a server ID. Its SKU remains stable.
  if (item.sellingUnitCode ? item.sellingUnitCode !== saved.sellingUnitCode
    : item.sellingUnitId && item.sellingUnitId !== saved.sellingUnitId) return false;
  // Configurable café lines are priced by the server using its own options.
  const rate = item.addons?.length && item.baseRatePerRateUnit != null
    ? item.baseRatePerRateUnit + saved.addons.reduce((sum, a) => sum + a.price * a.quantity, 0)
    : item.ratePerRateUnit;
  // The original posting capped a stale discount at the gross line total.
  const discount = Math.min(toPaise(item.lineDiscount ?? 0), toPaise(saved.lineTotal) + toPaise(saved.lineDiscount));
  return toPaise(rate) === toPaise(saved.ratePerRateUnit) && discount === toPaise(saved.lineDiscount);
}

function sameItems(items, savedItems) {
  if (items.length !== savedItems.length) return false;
  const groups = new Map();
  for (const saved of savedItems) {
    const key = lineKey(saved);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(saved);
  }
  // Consume explicit packs first. A line without a pack may have received a
  // server default, and must not take a later line's only matching pack.
  const explicit = item => Boolean(item.sellingUnitCode || item.sellingUnitId);
  for (const item of [...items].sort((a, b) => Number(explicit(b)) - Number(explicit(a)))) {
    const candidates = groups.get(lineKey(item));
    if (!candidates) return false;
    const index = candidates.findIndex(saved => sameLine(item, saved));
    if (index < 0) return false;
    candidates.splice(index, 1);
  }
  return true;
}

export function assertSaleReplay(saved, body, locationId = body.locationId) {
  if (!saved || !Array.isArray(saved.items) || !Array.isArray(saved.payments)) throw differentSaleError();
  const payments = body.payments ?? [];
  const credit = body.creditAmount != null ? toPaise(body.creditAmount)
    : payments.reduce((sum, p) => sum + (p.mode === "credit" ? toPaise(p.amount) : 0), 0);
  const requested = tenders(payments);
  const posted = tenders(saved.payments);
  if (saved.billType !== (body.billType ?? "normal_sale")
    || (locationId && locationId !== saved.locationId)
    || (body.customerId ?? null) !== saved.customerId
    || (body.gstMode ?? "inclusive") !== saved.gstMode
    || (body.offerId ?? null) !== saved.offerId
    || (body.loyaltyPointsToRedeem ?? 0) !== saved.loyaltyPointsRedeemed
    || toPaise(body.discount ?? 0) !== toPaise(saved.discount) - toPaise(saved.loyaltyDiscount)
    || toPaise(body.waivedAmount ?? 0) !== toPaise(saved.waivedAmount)
    || (body.actualAmount != null && toPaise(body.actualAmount) !== toPaise(saved.actualAmount))
    || (body.buyerPaidAmount != null && toPaise(body.buyerPaidAmount) !== toPaise(saved.buyerPaidAmount))
    || credit !== toPaise(saved.creditAmount)
    || requested.length !== posted.length || requested.some((value, i) => value !== posted[i])
    || !sameItems(body.items, saved.items)) throw differentSaleError();
}
