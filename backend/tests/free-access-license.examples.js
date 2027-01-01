import assert from "node:assert/strict";
import { mock } from "node:test";
import { FREE_ACCESS_UNTIL } from "../src/modules/subscription/freeAccess.js";
import { buildLicensePayload } from "../src/modules/devices/license.service.js";

// Use a paid period that crosses the promotion. The shop's own features must
// travel with the licence even if it cannot reconnect at the cutoff.
const end = FREE_ACCESS_UNTIL.getTime();
const paidUntil = new Date(end + 30 * 86400000);
const client = {
  device: { findUnique: async () => ({ deviceId: "counter", status: "active" }) },
  shop: { findUnique: async () => ({ settingsJson: "{}" }) },
  subscription: { findUnique: async () => ({
    status: "active", planCode: "starter", currentPeriodEnd: paidUntil,
    entitledFeaturesJson: JSON.stringify(["new_billing", "basic_billing"]),
  }) },
  plan: { findMany: async () => [], upsert: async ({ create }) => create, findUnique: async () => null },
};
mock.timers.enable({ apis: ["Date"], now: end - 1000 });
try {
  const before = await buildLicensePayload("shop", "counter", client);
  assert.equal(before.planCode, "pro");
  assert.equal(before.validUntil, paidUntil.toISOString());
  mock.timers.tick(1000);
  const after = await buildLicensePayload("shop", "counter", client);
  assert.equal(after.planCode, "starter");
  assert.equal(after.afterFreeAccess, undefined);
  assert.deepEqual(before.afterFreeAccess, {
    from: FREE_ACCESS_UNTIL.toISOString(),
    planCode: after.planCode,
    features: after.features,
    maxDevices: after.maxDevices,
  });
} finally {
  mock.timers.reset();
}
console.log("Offline promotion licence transition passed");
