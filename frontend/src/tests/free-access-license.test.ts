import { describe, expect, it } from "vitest";
import { evaluateOfflineLicenseToken, parseOfflineLicenseToken } from "@/features/core/devices/license";

const end = "2026-12-31T18:30:00.000Z";
const at = (offset: number) => new Date(Date.parse(end) + offset);
const issued = {
  tenant_id: "shop", store_id: "store", signature: "test-only",
  planCode: "pro", features: ["new_billing", "staff_login", "cloud_backup"], maxDevices: 10,
  validUntil: "2027-04-01T00:00:00.000Z", offlineGraceUntil: "2027-04-08T00:00:00.000Z",
  afterFreeAccess: { from: end, planCode: "starter", features: ["new_billing"], maxDevices: 1 },
};

describe("offline licence at the end of free access", () => {
  it("returns to the paid plan at midnight, including after a cache round trip", () => {
    const token = parseOfflineLicenseToken(JSON.parse(JSON.stringify(parseOfflineLicenseToken(issued))));
    expect(evaluateOfflineLicenseToken(token, at(-1))).toMatchObject({ plan: "pro", maxDevices: 10 });
    for (const time of [at(0), at(86400000)]) {
      const result = evaluateOfflineLicenseToken(token, time);
      expect(result).toMatchObject({
        state: "valid", plan: "starter", maxDevices: 1, billingAllowed: true,
        cloudSyncAllowed: false, validUntil: issued.validUntil,
      });
      expect(result.token?.features).toEqual(["new_billing"]);
    }
    expect(token?.plan).toBe("pro");
  });

  it("keeps local billing in grace when the promotion was the only active period", () => {
    const token = parseOfflineLicenseToken({ ...issued, validUntil: end });
    expect(evaluateOfflineLicenseToken(token, at(0))).toMatchObject({
      state: "grace", billingAllowed: true, premiumActionsAllowed: false, cloudSyncAllowed: false,
    });
  });

  it("preserves ordinary paid licences without a transition", () => {
    const token = parseOfflineLicenseToken({ ...issued, afterFreeAccess: undefined });
    expect(evaluateOfflineLicenseToken(token, at(1))).toMatchObject({ state: "valid", plan: "pro", maxDevices: 10 });
  });
});
