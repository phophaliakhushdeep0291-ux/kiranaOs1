import { describe, expect, it } from "vitest";
import { userSafeSyncReason } from "@/features/core/sync/sync-reason";

/**
 * The reason on a change the server refused.
 *
 * A permanently-parked row waits for a person, so the line it shows them is the
 * whole intervention. The generic fallback says "Something went wrong while
 * backing this up. Please try sync again." — which is sound advice for a network
 * blip and useless for a rejection, because the same bytes will be refused every
 * time. So the rule is: show the server's sentence when it is one, and fall back
 * only when what arrived is machine output.
 */

const FALLBACK = "Something went wrong while backing this up. Please try sync again.";
const t = ((key: string) => (key === "sync.reason.fallback" ? FALLBACK : `<${key}>`)) as never;

describe("the reason shown for a refused change", () => {
  it("shows which field the server rejected", () => {
    // What the offline queue now writes. Before, the word "validation" alone
    // sent this to the fallback and the owner was told to try again forever.
    expect(userSafeSyncReason(t, "This change was rejected: items[0].enteredUnit is required"))
      .toBe("This change was rejected: items[0].enteredUnit is required");
    expect(userSafeSyncReason(t, "Validation failed: defaultPricePerRateUnit is required"))
      .toBe("Validation failed: defaultPricePerRateUnit is required");
  });

  it("still hides a raw ZodError dump", () => {
    const dump = JSON.stringify([{ code: "invalid_type", path: ["items", 0, "enteredUnit"], message: "Required" }]);
    expect(userSafeSyncReason(t, dump)).toBe(FALLBACK);
    expect(userSafeSyncReason(t, '{"code":"invalid_type","path":["mobile"]}')).toBe(FALLBACK);
    // Zod issue CODES only ever appear in such a dump, never in a formatted line.
    expect(userSafeSyncReason(t, "invalid_string at mobile")).toBe(FALLBACK);
    // A dump whose text happens to name a subject with its own wording gets that
    // wording rather than the generic line. Either way the owner never sees JSON.
    expect(userSafeSyncReason(t, '{"code":"too_small","path":["amount"]}')).toBe("<sync.reason.ledger>");
  });

  it("keeps the friendlier wording for the cases that have their own", () => {
    expect(userSafeSyncReason(t, "purchaseHistoryId missing")).toBe("<sync.reason.purchase>");
    expect(userSafeSyncReason(t, "Udhar payment could not be backed up")).toBe("<sync.reason.payment>");
    expect(userSafeSyncReason(t, "Server changed this record")).toBe("<sync.reason.changedElsewhere>");
  });

  it.each([
    "Payment ₹80 exceeds outstanding udhar ₹20",
    "UDHAR_PAYMENT_EXCEEDS_OUTSTANDING",
    "Supplier payment exceeds purchase due (20)",
    "PAYMENT_EXCEEDS_DUE",
  ])("explains an excess payment without advising another retry: %s", (reason) => {
    expect(userSafeSyncReason(t, reason)).toBe("<sync.reason.paymentExceedsDue>");
  });

  it.each([
    ["PURCHASE_BILL_CHANGED", "Not saved: this bill is now ₹1000 with ₹250 paid and ₹750 due. Make the change on a counter that shows these figures."],
    ["PURCHASE_BILL_INCOMPLETE", "Not saved: the amounts sent do not add up. This bill is ₹1000 with ₹250 paid and ₹750 due. Enter the total and the paid amount together."],
    ["PURCHASE_PAID_BELOW_PAYMENTS", "Not saved: ₹250 paid later is recorded on this bill, so paid cannot be less. If it is wrong, reverse it in the bill's Pay screen first."],
    ["PURCHASE_BILL_UNCLEAR", "This change names more than one purchase, so it is not clear which purchase to change. Check the purchase bills, then make the change again."],
    ["PURCHASE_BILL_NOT_FOUND", "This change names a purchase that this shop does not have. Check the purchase bills, then make the change again."],
    // Longer than the 160 characters allowed to a sentence without a known code.
    ["PURCHASE_STOCK_LINK_UNCLEAR", "This older purchase does not record which stock it added, so its quantity cannot be changed here. Correct the stock from Inventory. Check the purchase bills, then make the change again."],
    ["SUPPLIER_PAYMENT_PURCHASE_UNCLEAR", "This payment names more than one purchase, so it is not clear which purchase was paid. Check the purchase bills, then record the payment again."],
    ["SUPPLIER_PAYMENT_PURCHASE_NOT_FOUND", "This payment names a purchase that this shop does not have. Check the purchase bills, then record the payment again."],
    ["SUPPLIER_PAYMENT_DUPLICATED", "This supplier payment is already recorded more than once. Review the purchase's payment history."],
    ["SUPPLIER_PAYMENT_BALANCE_CHANGED", "Purchase balance changed. Refresh before recording payment."],
    ["PAYMENT_ALREADY_REVERSED", "Supplier payment is already reversed"],
    ["IDEMPOTENCY_KEY_REUSED", "This supplier payment was already recorded with different details"],
  ])("shows the server's own reason for %s", (code, reason) => {
    expect(userSafeSyncReason(t, reason, undefined, code)).toBe(reason);
  });

  it("goes by the code, and not every code is leave to show anything", () => {
    expect(userSafeSyncReason(t, "This change names a purchase that this shop does not have.")).toBe("<sync.reason.purchase>");
    expect(userSafeSyncReason(t, "purchaseHistoryId missing", undefined, "INVALID_EVENT")).toBe("<sync.reason.purchase>");
    expect(userSafeSyncReason(t, "", undefined, "PURCHASE_BILL_CHANGED")).toBe(FALLBACK);
    expect(userSafeSyncReason(t, "Supplier payment exceeds purchase due (20)", undefined, "PAYMENT_EXCEEDS_DUE")).toBe("<sync.reason.paymentExceedsDue>");
  });

  it("falls back on nothing to say, and on an essay", () => {
    expect(userSafeSyncReason(t, "")).toBe(FALLBACK);
    expect(userSafeSyncReason(t, null)).toBe(FALLBACK);
    expect(userSafeSyncReason(t, undefined)).toBe(FALLBACK);
    // A wall of text on a counter screen is no more readable than JSON.
    expect(userSafeSyncReason(t, "x".repeat(161))).toBe(FALLBACK);
    expect(userSafeSyncReason(t, "x".repeat(160))).toBe("x".repeat(160));
  });

  it("honours a caller's own fallback", () => {
    expect(userSafeSyncReason(t, "", "Nothing recorded")).toBe("Nothing recorded");
  });
});
