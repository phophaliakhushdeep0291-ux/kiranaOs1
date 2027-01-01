import test from "node:test";
import assert from "node:assert/strict";
import { deriveSensitiveBillActions, splitUnaskedCreditLimit } from "../src/modules/bills/bill-sensitive-approval.js";

function approvalClient() {
  return {
    product: {
      findMany: async () => [{
        id: "product-1",
        defaultPricePerRateUnit: 100,
        minPricePerRateUnit: 0,
        costPerRateUnit: 60,
      }],
    },
    productSellingUnit: { findMany: async () => [] },
    pricingRule: {
      findMany: async () => [{
        id: "rule-1",
        status: "ACTIVE",
        productId: "product-1",
        fixedUnitPrice: 90,
        requiresOwnerApproval: false,
      }],
    },
    customer: { findFirst: async () => null },
  };
}

function billAt(ratePerRateUnit) {
  return {
    items: [{
      productId: "product-1",
      quantity: 2,
      ratePerRateUnit,
      appliedPricingRuleId: "rule-1",
    }],
    discount: 0,
  };
}

test("server accepts only the authoritative price for a claimed pricing rule", async () => {
  const client = approvalClient();

  assert.deepEqual(
    await deriveSensitiveBillActions("shop-1", billAt(90), client),
    [],
  );
  assert.deepEqual(
    await deriveSensitiveBillActions("shop-1", billAt(50), client),
    ["large_discount"],
  );
});

test("credit past the customer's limit needs the owner, whichever way it is sent", async () => {
  const client = {
    ...approvalClient(),
    customer: { findFirst: async () => ({ customerGroup: null, udharAmount: 1200, udharLimit: 2000 }) },
    bill: { findFirst: async ({ where }) => (where.clientBillId === "saved" ? { id: "bill-1" } : null) },
  };
  const credit = (fields) => deriveSensitiveBillActions("shop-1", { ...billAt(90), customerId: "meena", ...fields }, client);

  assert.deepEqual(await credit({ creditAmount: 801 }), ["credit_limit_exceeded"]);
  assert.deepEqual(await credit({ payments: [{ mode: "credit", amount: 801 }] }), ["credit_limit_exceeded"]);
  assert.deepEqual(await credit({ creditAmount: 800 }), []);
  assert.deepEqual(await credit({ payments: [{ mode: "cash", amount: 5000 }] }), []);
  // A resent bill is already in the balance: it must not be counted twice.
  assert.deepEqual(await credit({ creditAmount: 801, clientBillId: "saved" }), []);
});

test("an unasked credit limit is set aside without loosening anything else", () => {
  assert.deepEqual(splitUnaskedCreditLimit(["large_discount", "credit_limit_exceeded"], false), { actions: ["large_discount"], creditLimitUnasked: true });
  assert.deepEqual(splitUnaskedCreditLimit(["credit_limit_exceeded"], true), { actions: ["credit_limit_exceeded"], creditLimitUnasked: false });
  assert.deepEqual(splitUnaskedCreditLimit(["large_discount"], false), { actions: ["large_discount"], creditLimitUnasked: false });
});
