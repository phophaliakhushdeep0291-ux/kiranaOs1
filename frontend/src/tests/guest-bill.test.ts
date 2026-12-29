import { expect, it, vi } from "vitest";
import { splitGuestBill } from "@/features/core/billing/pages/guest-bill";
import { commitBillingWorkspace } from "@/features/core/billing/pages/billing-workspace";
import { canDetachGuest, registerSettleCheck, resetSettleChecks } from "@/features/core/billing/settle-checks";
import type { HeldBill, CartItem } from "@/features/core/billing/pages/billing-types";
import { buildKotTicket, pendingKotLines, cartRunningTotal } from "@/features/verticals/restaurant/service/table-store";

const cart = [
  { product: { id: "tea", name: "Chai" }, quantity: 2, rate: 50, unit: "cup", note: "no sugar" },
  { product: { id: "sandwich", name: "Sandwich" }, quantity: 1, rate: 150, unit: "piece" },
] as CartItem[];
const source: HeldBill = { id: "original", tableId: "T1", label: "Table one", createdAt: new Date().toISOString(), cart };
const split = (qty: number[], bill = source, held = [source]) => splitGuestBill(held, bill, qty, "new", "Guest", "Rest");

it("preserves the original table and independently charges the selected quantities", () => {
  const { active, snapshot } = split([1, 1])!;
  expect(active.tableId).toBeUndefined();
  expect(snapshot.activeDraft.activeBillId).toBe("new");
  expect(active.cart![0].note).toBe("no sugar");
  expect(cartRunningTotal(active.cart)).toBe(200);
  expect(snapshot.heldBills).toHaveLength(1);
  expect(snapshot.heldBills[0]).toMatchObject({ id: "original", tableId: "T1" });
  expect(cartRunningTotal(snapshot.heldBills[0].cart)).toBe(50);
  expect(cartRunningTotal(cart)).toBe(250);
});

it("does not refire prepared food or suppress the next identical tea", () => {
  const table = { id: "T1", name: "T1", seats: 4, section: "Dining" };
  const tickets = [buildKotTicket(table, source.id, pendingKotLines(cart, []), [])];
  const remaining = split([1, 1])!.snapshot.heldBills[0];
  const moved = remaining.billingSlotValues!.splitQuantities;
  expect(pendingKotLines(remaining.cart, tickets, moved)).toEqual([]);
  expect(pendingKotLines([{ ...cart[0], quantity: 2 }], tickets, moved).map(line => line.qty)).toEqual([1]);
});

it("refuses invalid portions, discounts, linked orders, money in progress and over-capacity splits", () => {
  for (const qty of [[0,0], [2,1], [-1,1], [3,0], [0.5,1], [1], [NaN,1]]) expect(split(qty)).toBeNull();
  for (const fields of [{ discount: 15 }, { sourceOrderId: "qr" }, { paidAmount: 10 }, { cart: [{ ...cart[0], guestSnapshot: true }, cart[1]] }]) {
    expect(split([1,0], { ...source, ...fields })).toBeNull();
  }
  expect(split([1,0], source, Array.from({ length: 10 }, (_, i) => ({ ...source, id: String(i) })))).toBeNull();
});

it("requires kitchen confirmation before detaching a seated guest", async () => {
  resetSettleChecks();
  const context = { billId: "B", tableId: "T1", cart, online: true };
  expect(await canDetachGuest(context)).toBe(false);
  expect(await canDetachGuest({ ...context, tableId: undefined })).toBe(true);
  registerSettleCheck({ id: "kitchen", requiredForSplit: true, run: async () => null });
  expect(await canDetachGuest({ ...context, online: false })).toBe(false);
  expect(await canDetachGuest(context)).toBe(true);
  resetSettleChecks();
});

it("never switches the screen to the guest if storage failed", async () => {
  const apply = vi.fn();
  await expect(commitBillingWorkspace({ transaction: async () => { throw Error("full"); } },
    split([1, 1])!.snapshot, apply)).rejects.toThrow("full");
  expect(apply).not.toHaveBeenCalled();
});
