import { z } from "@/lib/zod";
import { validateGstin } from "@/lib/gstin";
import { computeGstBreakdown } from "@/lib/gst";

// Treat empty string AND null as "no value" → undefined. Hydrated rows from the server carry
// null for unset optional fields; without this, re-validating one (e.g. editing a synced customer
// whose reminderOverrideUntil is null) threw "Expected string, received null".
const emptyStringToUndefined = (value: unknown) => (value === "" || value === null ? undefined : value);
const nullableText = z.optional(z.nullable(z.pipe(z.transform(emptyStringToUndefined), z.optional(z.string().check(z.trim(), z.minLength(1))))));
const optionalText = z.pipe(z.transform(emptyStringToUndefined), z.optional(z.string().check(z.trim(), z.minLength(1))));
const money = z.coerce.number().check(z.nonnegative());
const positiveMoney = z.coerce.number().check(z.positive());
const quantity = z.coerce.number().check(z.positive());
const nonNegativeQuantity = z.coerce.number().check(z.nonnegative());
const percentage = z.coerce.number().check(z.gte(0), z.lte(100));
const calendarDate = z.optional(z.nullable(z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}$/), z.refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, "Valid calendar date required"))));

export const mobileNumberSchema = z.union([
  z.optional(z.string().check(z.trim(), z.regex(/^[0-9]{10}$/, "Mobile number must be 10 digits"))),
  z.literal(""),
]);

export const customerCreationSchema = z.pipe(z.object({
  name: z.string().check(z.trim(), z.minLength(1, "Customer name is required"), z.maxLength(120)),
  mobile: mobileNumberSchema,
  type: z._default(z.enum(["regular", "udhar"]), "regular"),
  address: optionalText,
  gstNumber: optionalText,
  stateCode: z.pipe(z.transform(emptyStringToUndefined), z.optional(z.string().check(z.regex(/^\d{2}$/, "State code must be 2 digits")))),
  udharLimit: z.optional(z.nullable(money)),
  dueDate: calendarDate,
  promiseToPayDate: calendarDate,
  reminderOverrideUntil: optionalText,
  notes: z.optional(z.nullable(z.string().check(z.trim(), z.maxLength(2000)))),
}).check(z.superRefine((customer, ctx) => {
  if (!customer.gstNumber) return;
  const result = validateGstin(customer.gstNumber);
  if (!result.valid) ctx.addIssue({ code: "custom", path: ["gstNumber"], message: result.reason ?? "Invalid GSTIN" });
  else if (customer.stateCode && customer.stateCode !== result.stateCode) ctx.addIssue({ code: "custom", path: ["stateCode"], message: "State code must match the GSTIN" });
})), z.transform((customer) => {
  if (!customer.gstNumber) return customer;
  const result = validateGstin(customer.gstNumber);
  return result.valid ? { ...customer, gstNumber: result.normalized, stateCode: customer.stateCode || result.stateCode } : customer;
}));

export const quantitySlabPriceSchema = z.object({
  minQty: z.coerce.number().check(z.positive()),
  price: positiveMoney,
});

export const customerSpecificPriceSchema = z.object({
  customerId: optionalText,
  customerName: optionalText,
  price: positiveMoney,
});

const productSellingUnitSchema = z.object({
  id: optionalText,
  name: z.string().check(z.trim(), z.minLength(1), z.maxLength(80)),
  unitType: z.string().check(z.trim(), z.minLength(1), z.maxLength(40)),
  unitCode: z.string().check(z.trim(), z.minLength(1), z.maxLength(80)),
  packSizeValue: z.nullable(z.optional(quantity)),
  packSizeUnit: z.nullable(optionalText),
  conversionToBase: quantity,
  barcode: z.nullable(optionalText),
  defaultPrice: positiveMoney,
  minimumPrice: z.nullable(z.optional(money)),
  maximumPrice: z.nullable(z.optional(money)),
  costPrice: z.nullable(z.optional(money)),
  onHandQty: z.nullable(z.optional(nonNegativeQuantity)),
  lowStockThreshold: z.nullable(z.optional(nonNegativeQuantity)),
  reorderLevel: z.nullable(z.optional(nonNegativeQuantity)),
  variantValue1: z.nullable(optionalText),
  variantValue2: z.nullable(optionalText),
  isDefault: z.boolean(),
  isActive: z.boolean(),
});

const productVariantAxisSchema = z.object({
  name: z.string().check(z.trim(), z.minLength(1), z.maxLength(40)),
  values: z.array(z.string().check(z.trim(), z.minLength(1), z.maxLength(60))).check(z.minLength(1), z.maxLength(50)),
});

export const productCreationSchema = z.object({
  name: z.string().check(z.trim(), z.minLength(1, "Product name is required"), z.maxLength(160)),
  category: optionalText,
  unit: optionalText,
  aliases: z._default(z.array(z.string().check(z.trim(), z.minLength(1))), []),
  sku: optionalText,
  barcode: optionalText,
  hsn: optionalText,
  brand: optionalText,
  mrp: z.optional(money),
  reorderLevel: z.optional(nonNegativeQuantity),
  description: z.optional(z.string().check(z.trim(), z.maxLength(500))),
  imageUrl: z.optional(z.string()),
  isLooseItem: z._default(z.boolean(), false),
  baseUpdatedAt: z.optional(z.string()),
  displayUnit: z._default(z.string().check(z.trim(), z.minLength(1)), "piece"),
  baseUnit: z._default(z.string().check(z.trim(), z.minLength(1)), "piece"),
  rateUnit: z._default(z.string().check(z.trim(), z.minLength(1)), "piece"),
  stockBaseQty: z._default(nonNegativeQuantity, 0),
  stockQuantity: z.optional(nonNegativeQuantity),
  stockUnit: optionalText,
  stockTrackingEnabled: z._default(z.boolean(), true),
  trackStock: z.optional(z.boolean()),
  costPerRateUnit: z.optional(money),
  costPrice: z.optional(money),
  averageCostPrice: z.optional(money),
  minPricePerRateUnit: z.optional(money),
  minimumSellingPrice: z.optional(money),
  defaultPricePerRateUnit: positiveMoney,
  sellingPrice: z.optional(positiveMoney),
  retailPricePerRateUnit: z.optional(positiveMoney),
  retailPrice: z.optional(positiveMoney),
  retailFromQuantity: z.optional(nonNegativeQuantity),
  wholesalePricePerRateUnit: z.optional(positiveMoney),
  wholesalePrice: z.optional(positiveMoney),
  wholesaleFromQuantity: z.optional(nonNegativeQuantity),
  quantitySlabPricing: z._default(z.array(quantitySlabPriceSchema), []),
  customerSpecificPricing: z.optional(z.union([z.array(customerSpecificPriceSchema), z.record(z.string(), z.coerce.number().check(z.nonnegative()))])),
  sellingUnits: z.optional(z.array(productSellingUnitSchema).check(z.maxLength(100))),
  variantAxes: z._default(z.array(productVariantAxisSchema).check(z.maxLength(2)), []),
  packagingMode: z._default(z.enum(["pooled", "per_pack"]), "pooled"),
  gstRate: z._default(percentage, 0),
  lowStockThreshold: z.optional(nonNegativeQuantity),
  lowStockAlert: z.optional(nonNegativeQuantity),
  isActive: z._default(z.boolean(), true),
  status: z._default(z.enum(["active", "inactive"]), "active"),
  batchTrackingEnabled: z._default(z.boolean(), false),
  drugSchedule: z.nullish(z.enum(["h", "h1", "x", "otc"])),
  // Trade details — the fields one shop type needs on a product. Named here
  // because a Zod object strips what it does not know, and this schema runs on
  // the local-first write path: leaving it out would have dropped every fabric,
  // salt and OEM number between the form and IndexedDB, on a form that had just
  // shown them being typed. The vocabulary itself is not validated here — see
  // features/core/products/product-attributes.ts for why it lives in one place.
  attributes: z.optional(z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))),
  ownerPin: optionalText,
  ownerPinReason: optionalText,
}).check(z.superRefine((product, ctx) => {
  const min = Number(product.minPricePerRateUnit ?? product.minimumSellingPrice ?? 0);
  const prices = [
    product.defaultPricePerRateUnit,
    product.sellingPrice,
    product.retailPricePerRateUnit,
    product.retailPrice,
    product.wholesalePricePerRateUnit,
    product.wholesalePrice,
    ...product.quantitySlabPricing.map((row) => row.price),
  ].filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const hasBelowMin = min > 0 && prices.some((price) => price > 0 && price < min);
  if (hasBelowMin && !product.ownerPin) {
    ctx.addIssue({
      code: "custom",
      path: ["ownerPin"],
      message: "Owner PIN is required when selling price is below minimum price",
    });
  }
}));

export const billItemCreationSchema = z.object({
  guestOrderId: z.optional(z.string().check(z.minLength(1), z.maxLength(120))),
  guestOrderLineId: z.optional(z.string().check(z.minLength(1), z.maxLength(160))),
  productId: optionalText,
  productLocalId: optionalText,
  sellingUnitId: optionalText,
  sellingUnitCode: optionalText,
  sellingUnitLabel: optionalText,
  conversionToBase: z.optional(quantity),
  name: z.string().check(z.trim(), z.minLength(1, "Item name is required"), z.maxLength(160)),
  quantity,
  enteredUnit: z.string().check(z.trim(), z.minLength(1)),
  ratePerRateUnit: money,
  baseRatePerRateUnit: z.optional(money),
  addons: z.optional(z.array(z.object({
    optionId: z.string().check(z.trim(), z.minLength(1), z.maxLength(60)),
    quantity: z._default(z.coerce.number().check(z.int(), z.gte(1), z.lte(20)), 1),
    groupName: z.optional(z.string().check(z.trim(), z.maxLength(60))),
    name: z.optional(z.string().check(z.trim(), z.maxLength(60))),
    price: z.optional(money),
  })).check(z.maxLength(80))),
  // Flat rupee discount for the whole line (not per unit).
  lineDiscount: z._default(money, 0),
  note: z.optional(z.string().check(z.trim(), z.maxLength(1000))),
  originalUnitPrice: z.optional(money),
  appliedPricingRuleId: optionalText,
  appliedPricingRuleType: optionalText,
  pricingExplanation: z.optional(z.string().check(z.trim(), z.maxLength(500))),
  pricingConfidence: z.optional(z.coerce.number().check(z.gte(0), z.lte(1))),
  pricingCalculationVersion: optionalText,
  wasPriceOverridden: z.optional(z.boolean()),
  priceOverrideReason: z.optional(z.string().check(z.trim(), z.maxLength(500))),
  gstRate: z._default(percentage, 0),
  hsn: optionalText,
});

export const billPaymentSchema = z.object({
  mode: z.enum(["cash", "upi", "bank", "credit"]),
  amount: money,
  referenceNo: optionalText,
  note: optionalText,
  retailPaymentIntentId: optionalText,
});

export const billCreationSchema = z
  .object({
    countryCode: z.optional(z.string().check(z.maxLength(2))),
    currencyCode: z.optional(z.string().check(z.maxLength(3))),
    accountingTimeZone: z.optional(z.string().check(z.maxLength(64))),
    taxRegime: z.optional(z.string().check(z.maxLength(16))),
    locationId: optionalText,
    billType: z.enum(["normal_sale", "udhar_entry", "gst_invoice", "estimate"]),
    gstMode: z._default(z.enum(["inclusive", "exclusive", "none"]), "inclusive"),
    customerId: optionalText,
    customerLocalId: optionalText,
    customerName: optionalText,
    customerMobile: mobileNumberSchema,
    buyerGstin: optionalText,
    buyerStateCode: z.pipe(z.transform(emptyStringToUndefined), z.optional(z.string().check(z.regex(/^\d{2}$/)))),
    buyerAddress: optionalText,
    items: z.array(billItemCreationSchema).check(z.minLength(1, "At least one bill item is required")),
    discount: z._default(money, 0),
    discountReason: z.optional(z.string().check(z.trim(), z.maxLength(200))),
    actualAmount: z.optional(money),
    buyerPaidAmount: z.optional(money),
    waivedAmount: z.optional(money),
    allowAdvancePayment: z.optional(z.boolean()),
    advanceAmount: z.optional(money),
    // Round the bill total to the nearest rupee (shop's Taxes → "Round off" setting).
    // Carried on the bill so the offline validator and the server round identically.
    roundOff: z.optional(z.boolean()),
    payments: z._default(z.array(billPaymentSchema), []),
  })
  .check(z.superRefine((bill, ctx) => {
    if (bill.billType === "gst_invoice" && bill.gstMode === "none") {
      ctx.addIssue({
        code: "custom",
        path: ["gstMode"],
        message: "GST invoice requires inclusive or exclusive GST mode",
      });
    }
    bill.items.forEach((item, index) => {
      if (item.lineDiscount > item.quantity * item.ratePerRateUnit) {
        ctx.addIssue({
          code: "custom",
          path: ["items", index, "lineDiscount"],
          message: "Line discount cannot exceed the line amount",
        });
      }
    });
    const lineNet = (item: { quantity: number; ratePerRateUnit: number; lineDiscount: number }) =>
      Math.max(0, item.quantity * item.ratePerRateUnit - item.lineDiscount);
    const subtotal = bill.items.reduce((sum, item) => sum + lineNet(item), 0);
    const breakdown = computeGstBreakdown(
      bill.items.map((item) => ({ price: item.ratePerRateUnit, quantity: item.quantity, gstRate: item.gstRate, lineDiscount: item.lineDiscount })),
      bill.gstMode,
      {},
      bill.discount,
    );
    const rawTotal = Math.max(0, breakdown.discountedLineTotal + breakdown.gstToAdd);
    // When round-off is on the counter collects (and tenders) the nearest rupee, so
    // the paid-vs-total guard below must compare against that same rounded figure —
    // otherwise a legitimate ₹248 tender on a ₹247.60 bill is wrongly rejected.
    const total = bill.roundOff ? Math.round(rawTotal) : rawTotal;
    const paid = bill.payments.reduce((sum, payment) => sum + payment.amount, 0);

    if (bill.discount > subtotal) {
      ctx.addIssue({
        code: "custom",
        path: ["discount"],
        message: "Discount cannot exceed bill total",
      });
    }

    if (paid > total && !bill.allowAdvancePayment) {
      ctx.addIssue({
        code: "custom",
        path: ["payments"],
        message: "Total paid amount cannot exceed bill total unless marked as advance",
      });
    }

    if ((bill.billType === "udhar_entry" || bill.payments.some((payment) => payment.mode === "credit")) && !bill.customerId && !bill.customerLocalId && !bill.customerName) {
      ctx.addIssue({
        code: "custom",
        path: ["customerName"],
        message: "Customer is required for udhar or credit bills",
      });
    }
  }));

export const paymentRecordingSchema = z.object({
  countryCode: z.optional(z.string().check(z.maxLength(2))),
  currencyCode: z.optional(z.string().check(z.maxLength(3))),
  accountingTimeZone: z.optional(z.string().check(z.maxLength(64))),
  taxRegime: z.optional(z.string().check(z.maxLength(16))),
  customerId: optionalText,
  customerLocalId: optionalText,
  billId: optionalText,
  ledgerEntryId: optionalText,
  amount: positiveMoney,
  mode: z.enum(["cash", "upi", "bank"]),
  referenceNo: optionalText,
  note: optionalText,
  paidAt: optionalText,
}).check(z.superRefine((payment, ctx) => {
  if (!payment.customerId && !payment.customerLocalId && !payment.billId && !payment.ledgerEntryId) {
    ctx.addIssue({
      code: "custom",
      path: ["customerId"],
      message: "Payment must be linked to a customer, bill, or ledger entry",
    });
  }
}));

export const stockAdjustmentSchema = z.object({
  productId: optionalText,
  productLocalId: optionalText,
  movementType: z.enum(["purchase", "sale", "damage", "return", "correction", "opening_stock"]),
  quantityDelta: z.coerce.number(),
  unit: z.string().check(z.trim(), z.minLength(1)),
  reason: optionalText,
  supplierId: optionalText,
  supplierName: optionalText,
  ownerPin: optionalText,
}).check(z.superRefine((movement, ctx) => {
  if (!movement.productId && !movement.productLocalId) {
    ctx.addIssue({
      code: "custom",
      path: ["productId"],
      message: "Product is required for stock adjustment",
    });
  }

  if (movement.quantityDelta === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["quantityDelta"],
      message: "Stock adjustment quantity cannot be zero",
    });
  }

  if (movement.movementType === "correction" && !movement.ownerPin) {
    ctx.addIssue({
      code: "custom",
      path: ["ownerPin"],
      message: "Owner PIN is required for stock correction",
    });
  }
}));

export const subscriptionFeatureAccessSchema = z.object({
  planCode: z.string().check(z.trim(), z.minLength(1)),
  feature: z.enum(["billing", "udhar_ledger", "reports", "multi_device", "staff", "inventory", "sync", "recycle_bin"]),
  enabledFeatures: z.array(z.string().check(z.trim(), z.minLength(1))),
  usageCount: z._default(z.coerce.number().check(z.int(), z.nonnegative()), 0),
  usageLimit: z.optional(z.nullable(z.coerce.number().check(z.int(), z.positive()))),
}).check(z.superRefine((access, ctx) => {
  if (!access.enabledFeatures.includes(access.feature)) {
    ctx.addIssue({
      code: "custom",
      path: ["feature"],
      message: "Feature is not available in the current subscription plan",
    });
  }

  if (typeof access.usageLimit === "number" && access.usageCount >= access.usageLimit) {
    ctx.addIssue({
      code: "custom",
      path: ["usageCount"],
      message: "Subscription usage limit has been reached",
    });
  }
}));

export const ownerPinRequiredActionSchema = z.object({
  action: z.enum([
    "cancel_bill",
    "delete_bill",
    "delete_customer",
    "delete_product",
    "delete_supplier",
    "stock_adjustment",
    "stock_correction",
    "price_below_minimum",
    "large_discount",
    "loyalty_redemption",
    "data_export",
    "export_report",
    "change_settings",
    "staff_permission_change",
    "restore_from_recycle_bin",
    "reverse_payment",
    "ledger_adjustment",
  ]),
  ownerPin: z.string().check(z.trim(), z.minLength(4, "Owner PIN is required")),
  reason: optionalText,
  entityId: optionalText,
  entityLocalId: optionalText,
});

export const syncOutboxOperationSchema = z.object({
  operationType: z.enum(["create", "update", "delete", "restore"]),
  entityType: z.enum([
    "product",
    "customer",
    "bill",
    "bill_item",
    "payment",
    "ledger_entry",
    "inventory_movement",
    "supplier",
    "staff_user",
    "subscription_plan",
    "device_license",
    "audit_log",
  ]),
  entityId: z.string().check(z.trim(), z.minLength(1)),
  payload: z.record(z.string(), z.unknown()),
});

export const supplierCreationSchema = z.object({
  name: z.string().check(z.trim(), z.minLength(1, "Supplier name is required"), z.maxLength(120)),
  mobile: mobileNumberSchema,
  address: nullableText,
  gstNumber: optionalText,
  notes: optionalText,
});

export type CustomerCreationInput = z.infer<typeof customerCreationSchema>;
export type QuantitySlabPriceInput = z.infer<typeof quantitySlabPriceSchema>;
export type CustomerSpecificPriceInput = z.infer<typeof customerSpecificPriceSchema>;
export type ProductCreationInput = z.infer<typeof productCreationSchema>;
export type BillItemCreationInput = z.infer<typeof billItemCreationSchema>;
export type BillCreationInput = z.infer<typeof billCreationSchema>;
export type BillPaymentInput = z.infer<typeof billPaymentSchema>;
export type PaymentRecordingInput = z.infer<typeof paymentRecordingSchema>;
export type StockAdjustmentInput = z.infer<typeof stockAdjustmentSchema>;
export type SubscriptionFeatureAccessInput = z.infer<typeof subscriptionFeatureAccessSchema>;
export type OwnerPinRequiredActionInput = z.infer<typeof ownerPinRequiredActionSchema>;
export type SyncOutboxOperationInput = z.infer<typeof syncOutboxOperationSchema>;
export type SupplierCreationInput = z.infer<typeof supplierCreationSchema>;
