import { afterEach, expect, it } from "vitest";
import { applySessionBusinessType, getStoredBusinessType, saveBusinessType } from "@/features/core/settings/business-type-store";

afterEach(() => saveBusinessType("kirana"));

it("replaces clothing on a café sign-in before the dashboard mounts", () => {
  saveBusinessType("clothing");
  applySessionBusinessType(JSON.stringify({
    businessProfile: { businessType: "restaurant" },
    storeProfile: { businessTypeKey: "clothing" },
  }));
  expect(getStoredBusinessType()).toBe("restaurant");
});

it("reads a legacy store profile when the canonical type is missing", () => {
  applySessionBusinessType('{"storeProfile":{"businessTypeKey":"footwear"}}');
  expect(getStoredBusinessType()).toBe("footwear");
});

it.each([undefined, null, "{", "null", "{}", '{"businessProfile":{"businessType":"unknown"}}'])(
  "uses the default for a new session with %s instead of the last tenant's type", (raw) => {
    saveBusinessType("restaurant");
    applySessionBusinessType(raw);
    expect(getStoredBusinessType()).toBe("kirana");
  },
);
