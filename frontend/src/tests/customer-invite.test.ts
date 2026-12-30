import { describe, expect, it, vi } from "vitest";
import type { CustomerWithLedger } from "@/features/core/customers/customer-ledger-data";
import type { Offer } from "@/types/api";
import {
  defaultInviteNote, inviteLink, inviteNumber, inviteRecipient, inviteText, lastPurchaseTimes, matchingInviteRecipients,
} from "@/features/core/customers/pages/components/CustomerInvite";
import { couponTerms, inviteCoupons, liveInviteCoupon } from "@/features/core/customers/customer-invite";

import { fetchCurrentOffers } from "@/features/core/offers/api";

vi.mock("@/features/core/offers/api", () => ({ fetchCurrentOffers: vi.fn() }));

const customer = { id: "local", mobile: "9876543210", shopId: "shop", ledgerBalance: 0 } as CustomerWithLedger;
const offer: Offer = {
  id: "promo", shopId: "shop", active: true, title: "Welcome back", code: "WELCOME10",
  type: "percentage", value: 10, minBillAmount: 500, maxDiscount: 150, scope: "all",
  usageLimit: 2, usedCount: 1, validFrom: "2026-12-01T00:00:00Z", validTo: "2027-01-01T00:00:00Z",
};
const inputs = { name: "Riya", shop: "A & B", language: "en", market: "IN", note: defaultInviteNote("en") } as const;

describe("WhatsApp customer invitations", () => {
  it("allows a paid-up customer and normalizes only the shop market's mobile numbers", () => {
    expect(inviteRecipient(customer, "shop", "IN")).toBe("919876543210");
    expect(inviteNumber("+91 98765-43210", "IN")).toBe("919876543210");
    expect(inviteNumber("050 123 4567", "AE")).toBe("971501234567");
    expect(inviteNumber("+971501234567", "IN")).toBeNull();
    expect(inviteNumber("9876543210", "AE")).toBeNull();
    for (const number of [null, "123", "1234567890", "+1 9876543210", "9876543210?text=x"]) {
      expect(inviteNumber(number, "IN")).toBeNull();
    }
  });

  it("excludes removed, synthetic and other-shop contacts", () => {
    for (const flags of [{ deleted_at: "yesterday" }, { deletedAt: "yesterday" }, { ledger_only: true },
      { shopId: "other" }, { tenant_id: "other" }, { store_id: "other" }]) {
      expect(inviteRecipient({ ...customer, ...flags }, "shop", "IN")).toBeNull();
    }
  });

  it("uses the latest real sale across offline and synced customer IDs, leaving unknown history out", () => {
    const excluded = [{ status: "CANCELLED" }, { status: "draft" }, { bill_type: "sales_return" },
      { deleted_at: "now" }, { syncStatus: "conflict" }, { merged_into_id: "other" }];
    const result = lastPurchaseTimes([customer, { ...customer, id: "unknown" }], [
      { id: "sale", merged_into_id: "sale", customer_id: "remote", business_date: "2026-11-03", paymentMode: "cash", sync_status: "pending" },
      { customerId: "local", createdAt: "2026-09-15", paymentMode: "udhar" },
      ...excluded.map(flags => ({ ...flags, customerId: "local", createdAt: "2026-12-25" })),
      { customerId: "unknown", createdAt: "invalid" },
    ], [
      { entity_type: "customer", local_id: "local", server_id: "remote" },
      { entity_type: "bill", local_id: "unknown", server_id: "remote" },
    ]);
    expect([...result]).toEqual([["local", Date.parse("2026-11-03")]]);
  });

  it("includes exact thresholds, excludes recent and unknown buyers, and supports name or phone search", () => {
    const now = Date.parse("2026-12-27");
    const customers = ["Riya", "Ali", "Sam", "Neha", "Raj"].map((name, id) => ({
      ...customer, id: String(id), name, mobile: "900000000" + id,
    }));
    const history = new Map([29, 30, 60, 90].map((n, i) => [String(i), now - n * 86_400_000]));
    const names = (days: number, search = "") => matchingInviteRecipients({
      customers, shopId: "shop", market: "IN", history, days, now, search,
    }).map(({ row }) => row.name);
    expect(names(30)).toEqual(["Neha", "Sam", "Ali"]);
    expect(names(60)).toEqual(["Neha", "Sam"]);
    expect(names(90)).toEqual(["Neha"]);
    expect(names(30, "sam")).toEqual(["Sam"]);
    expect(names(0, "+91 9000 000004")).toEqual(["Raj"]);
  });

  it("only advertises currently usable store-wide codes from this shop", () => {
    const eligible = (changes: Partial<Offer>) => liveInviteCoupon({ ...offer, ...changes }, "shop", Date.parse("2026-12-27"));
    expect(eligible({})).toBe(true);
    expect(eligible({ usageLimit: 0, usedCount: 50, type: "flat", validTo: null })).toBe(true);
    for (const changes of [
      { active: false }, { deletedAt: "today" }, { code: " " }, { code: null }, { shopId: "other" }, { shopId: undefined },
      { scope: "product" }, { type: "unknown" }, { value: 0 }, { value: 101 }, { validFrom: "2027-02-01" },
      { validTo: "2026-12-27" }, { validTo: "invalid" }, { usedCount: 2 },
    ]) expect(eligible(changes)).toBe(false);
  });

  it("prepares both languages from current offers, never using an old code after a connection failure", async () => {
    const live = { ...offer, validFrom: null, validTo: null };
    vi.mocked(fetchCurrentOffers).mockResolvedValueOnce([live, { ...live, shopId: "other" }, { ...live, active: false }]);
    const choices = await inviteCoupons("shop", "IN");
    expect(choices).toHaveLength(1);
    expect(choices[0].terms.hi).toContain("कोड WELCOME10");
    expect(choices[0].terms.en).toContain("Show code WELCOME10");
    vi.mocked(fetchCurrentOffers).mockRejectedValueOnce(new Error("offline"));
    await expect(inviteCoupons("shop", "IN")).rejects.toThrow("offline");
  });

  it("includes discount limits and the local cutoff without touching redemption counts", () => {
    const text = inviteText({ ...inputs, terms: couponTerms(Object.freeze({ ...offer }), "IN", "en") });
    for (const term of ["Hi Riya", "A & B", "WELCOME10", "10%", "₹500", "₹150", "2027", "5:30", "Subject to availability", "STOP"]) {
      expect(text).toContain(term);
    }
    const flat = inviteText({ ...inputs, terms: couponTerms({ ...offer, type: "flat", value: 50, minBillAmount: 0 }, "IN", "en") });
    expect(flat).toContain("up to ₹50");
    expect(flat).not.toMatch(/Maximum discount|Minimum spend/);
  });

  it("allows a personal Hindi note without advertising a discount and encodes the exact preview", () => {
    const text = inviteText({ ...inputs, language: "hi", note: defaultInviteNote("hi") + " #1 & 2 😊" });
    expect(text).toContain("नमस्ते Riya जी");
    expect(text).toContain("STOP");
    expect(text).not.toMatch(/WELCOME10|छूट|₹/);
    expect(inviteLink("919876543210", text, false)).toBeNull();
    expect(inviteLink(null, text, true)).toBeNull();
    expect(inviteLink("919876543210?text=other", text, true)).toBeNull();
    const url = new URL(inviteLink("919876543210", text, true)!);
    expect(url.origin + url.pathname).toBe("https://wa.me/919876543210");
    expect([...url.searchParams]).toEqual([["text", text]]);
  });
});
