import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { englishTranslations as customersEn } from "@/features/core/settings/translations/english";
import { hindiTranslations as customersHi } from "@/features/core/settings/translations/hindi";
import type { CustomerWithLedger } from "@/features/core/customers/customer-ledger-data";
import type { Shop } from "@/types/api";
import { CustomerInvite, InviteComposer, InvitePicker } from "@/features/core/customers/pages/components/CustomerInvite";

const state = vi.hoisted(() => ({
  role: "owner", allowed: true, offline: false, language: "en",
  shop: { id: "shop", countryCode: "IN", name: "Demo Store" },
}));
vi.mock("@/features/core/auth/useAuth", () => ({
  useAuth: () => ({ shop: state.shop, user: { id: "user", shopId: "shop", role: state.role } }),
}));
vi.mock("@/features/core/settings/i18n", () => ({
  useAppLanguage: () => ({ language: state.language, t: (key: keyof typeof customersEn) =>
    (state.language === "hi" ? customersHi : customersEn)[key] }),
}));
vi.mock("@/features/core/subscription/access", () => ({ useFeature: () => ({ allowed: state.allowed }) }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: {queryKey: string[]}) => queryKey[0] === "invite-offers" ? {
    isError: state.offline,
    data: ["shop", "other"].map(shopId => ({
      id: shopId, shopId, active: true, code: "GIFT-" + shopId, type: "flat", scope: "all", value: 50, usageLimit: 0,
    })),
  } : {},
}));

const shop = state.shop as Shop;
const customer = { id: "a", name: "Riya", mobile: "9876543210", shopId: shop.id, ledgerBalance: 23456 } as CustomerWithLedger;
const compose = () => renderToStaticMarkup(
  <InviteComposer shop={shop} userId="user" name={customer.name} phone="919876543210" close={vi.fn()} />,
);

describe("customer invitation controls", () => {
  beforeEach(() => Object.assign(state, { role: "owner", allowed: true, offline: false, language: "en" }));

  it("hides the shortcut from cashiers", () => {
    expect(renderToStaticMarkup(<CustomerInvite customer={customer} />)).toContain("Invite back");
    state.role = "cashier";
    expect(renderToStaticMarkup(<CustomerInvite customer={customer} />)).toBe("");
  });

  it("lists reachable contacts without disclosing balances", () => {
    const html = renderToStaticMarkup(<InvitePicker shop={shop} pick={vi.fn()} customers={[
      customer, { ...customer, id: "b", name: "No phone", mobile: "" },
    ]} />);
    expect(html).toContain("Riya");
    expect(html).toContain("+919876543210");
    expect(html).not.toMatch(/No phone|23456|23,456/);
  });

  it("starts without consent or an applied offer and only lists codes for this shop", () => {
    const html = compose();
    expect(html).toContain("Hi Riya!");
    expect(html).toContain("Demo Store");
    expect(html).toContain("GIFT-shop");
    expect(html).not.toContain("GIFT-other");
    expect(html).not.toContain("Show code");
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*>/);
    expect(html).not.toContain('checked=""');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Open WhatsApp/);
  });

  it("keeps personal notes available in Hindi without stale offers or a pricing entitlement", () => {
    state.language = "hi";
    state.offline = true;
    const html = compose();
    expect(html).toContain("नमस्ते Riya जी");
    expect(html).toContain(customersHi["customers.invite.unavailable"]);
    expect(html).not.toContain("GIFT-shop");
    state.offline = false;
    state.allowed = false;
    expect(compose()).toContain(customersHi["customers.invite.plan"]);
    expect(compose()).not.toContain("<select");
  });
});
