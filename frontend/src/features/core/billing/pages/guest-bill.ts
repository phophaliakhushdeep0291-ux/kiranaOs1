import { cartItemKey, type HeldBill, type CartItem } from "./billing-types";
import { billingDraftFromHeldBill, upsertOpenBill, wouldEvictOpenBill } from "./open-bills";

// A guest pays on a fresh check. Leave the rest on the original table,
// including its kitchen ticket identity and any earlier split quantities.
export function canSplitGuestBill(source: HeldBill) {
  return !source.sourceOrderId && !source.sourceOrderFingerprint && !source.handoffSource
    && !source.appliedOffer && !source.discount && !source.allowAdvancePayment
    && !source.paidAmount && !source.splitCashAmount && !source.splitUpiAmount && !source.upiReference
    && (!source.paymentMode || source.paymentMode === "cash")
    && (!source.selectedCustomerId || source.selectedCustomerId === "walk_in")
    && (!source.billType || source.billType === "normal_sale")
    && !!source.cart?.every(line => !line.guestOrderId && !line.guestSnapshot && !line.guestOrderLineId
      && !line.lineDiscount && Number.isSafeInteger(line.quantity) && line.quantity > 0);
}

export function splitGuestBill(held: HeldBill[], source: HeldBill, quantities: number[], id: string, label: string, restLabel: string) {
  const cart = source.cart ?? [];
  if (!canSplitGuestBill(source) || !id || id === source.id || held.some(bill => bill.id === id)
      || cart.length !== quantities.length || wouldEvictOpenBill(held, source)) return null;
  const guest: CartItem[] = [];
  const rest: CartItem[] = [];
  const moved = { ...(source.billingSlotValues?.splitQuantities as Record<string, number> | undefined) };
  for (const [i, line] of cart.entries()) {
    const take = quantities[i];
    if (!Number.isSafeInteger(take) || take < 0 || take > line.quantity) return null;
    if (take) {
      guest.push({ ...line, quantity: take });
      if (source.tableId) {
        const key = cartItemKey(line);
        moved[key] = (moved[key] ?? 0) + take;
      }
    }
    if (line.quantity > take) rest.push({ ...line, quantity: line.quantity - take });
  }
  if (!guest.length || !rest.length) return null;
  const active: HeldBill = { id, label, customerName: label, cart: guest, createdAt: new Date().toISOString(), selectedCustomerId: "walk_in" };
  const remainder = { ...source, label: restLabel, cart: rest,
    billingSlotValues: source.tableId ? { ...source.billingSlotValues, splitQuantities: moved } : source.billingSlotValues };
  return { active, snapshot: { heldBills: upsertOpenBill(held, remainder), activeDraft: billingDraftFromHeldBill(active) } };
}
