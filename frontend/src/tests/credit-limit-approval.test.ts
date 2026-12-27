import { describe, expect, it } from "vitest";
import { billingSensitiveApprovalFingerprint, creditLimitBreach } from "@/features/core/billing/pages/billing-calculations";

const meena = { id: "meena", udharAmount: 1200, udharLimit: 2000 };

describe("credit limit at the counter", () => {
  it("stops a bill that would take the customer past the limit", () => {
    expect(creditLimitBreach(meena, 1000)).toEqual({ customerId: "meena", limit: 2000, balance: 1200, credit: 1000, nextBalance: 2200 });
    // Already over: any further credit needs asking.
    expect(creditLimitBreach({ ...meena, udharAmount: 5196 }, 1)?.nextBalance).toBe(5197);
  });

  it("allows credit up to exactly the limit, and any bill paid in full", () => {
    expect(creditLimitBreach(meena, 800)).toBeNull();
    expect(creditLimitBreach({ ...meena, udharAmount: 5196 }, 0)).toBeNull();
  });

  it("does nothing when the owner has set no limit", () => {
    expect(creditLimitBreach({ ...meena, udharLimit: null }, 90000)).toBeNull();
    expect(creditLimitBreach({ ...meena, udharLimit: 0 }, 90000)).toBeNull();
    expect(creditLimitBreach(undefined, 90000)).toBeNull();
  });

  it("counts an advance the customer has paid", () => {
    expect(creditLimitBreach({ ...meena, udharAmount: -500 }, 2400)).toBeNull();
  });

  it("does not carry an approval to another customer or a larger amount", () => {
    const approved = billingSensitiveApprovalFingerprint([], 0, 0, creditLimitBreach(meena, 1000));
    expect(billingSensitiveApprovalFingerprint([], 0, 0, creditLimitBreach({ ...meena, id: "ravi" }, 1000))).not.toBe(approved);
    expect(billingSensitiveApprovalFingerprint([], 0, 0, creditLimitBreach(meena, 1100))).not.toBe(approved);
    expect(billingSensitiveApprovalFingerprint([], 0, 0, creditLimitBreach(meena, 1000))).toBe(approved);
  });
});
