import { z } from "zod";
import { moneyAmount, percentageRate, quantityAmount } from "../../utils/validationSchemas.js";

export const whatsappBillSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(120),
  customerMobile: z.string().trim().max(30).optional(),
  showGst: z.boolean().default(true),
  showPreviousUdhar: z.boolean().default(false),
  mode: z.enum(["auto", "deep_link_opened"]).default("auto"),
});

// Far above any real bill. A cap lets validation refuse a hostile body on its
// length alone, before it builds an error for every entry.
const MAX_BILL_LINES = 1000;
const MAX_BILL_PAYMENTS = 100;

const billItemSchema = z.object({
  trackedUnitId: z.string().trim().min(1).max(100).optional(),
  guestOrderId: z.string().min(1).max(120).optional(),
  guestOrderLineId: z.string().min(1).max(160).optional(),
  productId: z.string().optional(),
  // The batch the counter picked for a batch-tracked product. Omitted means FEFO
  // chooses, which is the default and the only behaviour before batch pricing.
  // When set it fixes both the price ceiling and the stock that gets dispensed.
  inventoryLotId: z.string().optional(),
  sellingUnitId: z.string().optional(),
  sellingUnitCode: z.string().optional(),
  sellingUnitLabel: z.string().optional(),
  conversionToBase: quantityAmount({ positive: true }).optional(),
  name: z.string().min(1),
  quantity: quantityAmount({ positive: true }),
  enteredUnit: z.string(),
  ratePerRateUnit: moneyAmount(),
  // The product/portion price before configured options are added. The server
  // re-prices every option from its own menu and never trusts client labels or
  // prices. Kept optional so every non-configurable retail line is unchanged.
  baseRatePerRateUnit: moneyAmount().optional(),
  addons: z.array(z.object({
    optionId: z.string().trim().min(1).max(60),
    quantity: z.coerce.number().int().min(1).max(20).default(1),
    // Accepted only for backwards-compatible clients; canonical values are
    // loaded from the shop menu and these claims are never persisted or priced.
    groupName: z.string().trim().max(60).optional(),
    name: z.string().trim().max(60).optional(),
    price: moneyAmount().optional(),
  })).max(80).optional(),
  // Flat rupee discount applied to this whole line (not per unit). GST is
  // computed on the discounted line total (discount reduces taxable value).
  lineDiscount: moneyAmount().default(0),
  // Free-text callout for this line ("no bag", weight callout) — printed on the receipt.
  note: z.string().trim().max(1000).optional(),
  originalUnitPrice: moneyAmount().optional(),
  appliedPricingRuleId: z.string().optional(),
  appliedPricingRuleType: z.string().optional(),
  pricingExplanation: z.string().max(500).optional(),
  pricingConfidence: z.coerce.number().min(0).max(1).optional(),
  pricingCalculationVersion: z.string().optional(),
  wasPriceOverridden: z.boolean().optional(),
  priceOverrideReason: z.string().max(500).optional(),
  gstRate: percentageRate().default(0),
  hsn: z.string().trim().regex(/^\d{4}(?:\d{2})?(?:\d{2})?$/, "HSN must contain 4, 6 or 8 digits").optional(),
});

const paymentSchema = z.object({
  countryCode: z.string().max(2).optional(),
  currencyCode: z.string().max(3).optional(),
  accountingTimeZone: z.string().max(64).optional(),
  taxRegime: z.string().max(16).optional(),
  mode: z.enum(["cash", "upi", "bank", "credit", "gift_card"]),
  amount: moneyAmount({ positive: true }),
  giftCardCode: z.string().trim().min(10).max(40).optional(),
  gift_card_code: z.string().trim().min(10).max(40).optional(),
  clientPaymentId: z.string().min(1).optional(),
  client_payment_id: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).optional(),
  idempotency_key: z.string().min(1).optional(),
  retailPaymentIntentId: z.string().min(1).optional(),
  retail_payment_intent_id: z.string().min(1).optional(),
  // The UTR a cashier reads off their own bank alert after a guest pays the
  // shop's UPI QR. Nothing about it confirms the payment — there is no provider
  // in that flow and nothing tells this software the money arrived. It is the
  // one string that makes an otherwise unverifiable claim reconcilable against a
  // statement at day close, which is the only reason to collect it.
  upiReference: z.string().trim().regex(/^[A-Za-z0-9-]{6,35}$/, "A UPI reference is 6-35 letters, numbers or hyphens").optional(),
  upi_reference: z.string().trim().regex(/^[A-Za-z0-9-]{6,35}$/, "A UPI reference is 6-35 letters, numbers or hyphens").optional(),
});

export const confirmBillSchema = z.object({
  countryCode: z.string().max(2).optional(),
  currencyCode: z.string().max(3).optional(),
  accountingTimeZone: z.string().max(64).optional(),
  taxRegime: z.string().max(16).optional(),
  locationId: z.string().min(1).optional(),
  billType: z.enum(["estimate", "normal_sale", "gst_invoice", "udhar_entry"]).default("normal_sale"),
  // inclusive (default): entered prices already contain GST — the payable stays
  // subtotal − discount and tax is extracted for the invoice breakup.
  // exclusive: GST is added on top of entered prices. none: no GST.
  gstMode: z.enum(["inclusive", "exclusive", "none"]).default("inclusive"),
  customerId: z.string().optional(),
  customerName: z.string().default("Walk-in"),
  // The buyer's number as typed at the counter, kept only so a trade's own record
  // of the sale can carry it (a serial register notes who has the handset). It is
  // never a reason to refuse a bill: every till already sends this field and it
  // used to be ignored, so anything unusable here is dropped rather than rejected.
  customerMobile: z.string().trim().max(20).regex(/^[0-9+\-\s()]*$/).optional().catch(undefined),
  // The register entry authorising this sale. Required only when the bill holds a
  // Schedule H, H1 or X medicine; every other sale ignores it entirely.
  prescriptionId: z.string().optional(),
  items: z.array(billItemSchema).min(1, "At least one item required").max(MAX_BILL_LINES),
  discount: moneyAmount().default(0),
  // Optional free-text reason for the bill-level discount (discounts report).
  discountReason: z.string().trim().max(200).optional(),
  offerId: z.string().min(1).optional(),
  offerCode: z.string().trim().max(40).optional(),
  offerDiscount: moneyAmount().default(0),
  loyaltyPointsToRedeem: z.coerce.number().int().min(1).max(100000000).optional(),
  actualAmount: moneyAmount().optional(),
  buyerPaidAmount: moneyAmount().optional(),
  // Round the bill total to the nearest rupee (shop's Taxes → "Round off" setting).
  // The server rounds its own authoritative grandTotal so the paid/credit amounts the
  // client sends (already rounded) reconcile; the delta is derivable, so no stored column.
  roundOff: z.boolean().default(false),
  waivedAmount: moneyAmount().default(0),
  creditAmount: moneyAmount().optional(),
  payments: z.array(paymentSchema).max(MAX_BILL_PAYMENTS).default([]),
  ownerPin: z.string().regex(/^\d{4}$/, "Owner PIN must be exactly 4 digits").optional(),
  reason: z.string().trim().min(3).max(500).optional(),
  sensitiveActions: z.array(z.enum(["large_discount", "selling_below_minimum_price", "loyalty_redemption", "credit_limit_exceeded"])).max(4).default([]),
  localBillId: z.string().min(1).optional(),
  local_bill_id: z.string().min(1).optional(),
  clientBillId: z.string().min(1).optional(),
  client_bill_id: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).optional(),
  idempotency_key: z.string().min(1).optional(),
}).superRefine((data, ctx) => {
  if (data.billType === "gst_invoice" && data.gstMode === "none") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["gstMode"],
      message: "GST invoice requires inclusive or exclusive GST mode",
    });
  }
  const declaredLineNet = (item) => Math.max(0, Number(item.quantity) * Number(item.ratePerRateUnit) - Number(item.lineDiscount || 0));
  const declaredSubtotal = data.items.reduce((sum, item) => sum + declaredLineNet(item), 0);
  // An invoice discount reduces taxable value; it cannot be used to discount
  // the tax component independently of the goods/services value.
  if (Number(data.discount || 0) > declaredSubtotal + 0.005) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["discount"], message: "Discount cannot exceed bill total" });
  }
  if (data.billType !== "estimate" && data.payments.length === 0 && Number(data.creditAmount ?? 0) <= 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["payments"],
      message: "At least one real payment or credit amount required",
    });
  }
  if (data.loyaltyPointsToRedeem && !data.customerId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["customerId"], message: "Choose a customer before redeeming loyalty points" });
  }
  if (data.loyaltyPointsToRedeem && data.billType === "estimate") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["loyaltyPointsToRedeem"], message: "Loyalty points cannot be redeemed on an estimate" });
  }
  if (data.offerDiscount > 0 && !data.offerId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["offerId"], message: "Offer reference is required for a coupon discount" });
  }
  if (data.offerId && data.offerDiscount <= 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["offerDiscount"], message: "Validated coupon discount is required" });
  }
  data.payments.forEach((payment, index) => {
    if (payment.mode === "gift_card" && !(payment.giftCardCode || payment.gift_card_code)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payments", index, "giftCardCode"], message: "Gift card code is required" });
    }
  });
});

export const cancelBillSchema = z.object({
  reason: z.string().min(3, "Cancellation reason required"),
});

export const emailReceiptSchema = z.object({
  email: z.string().trim().email().max(254),
});

export const saleReturnSchema = z.object({
  countryCode: z.string().max(2).optional(),
  currencyCode: z.string().max(3).optional(),
  accountingTimeZone: z.string().max(64).optional(),
  taxRegime: z.string().max(16).optional(),
  locationId: z.string().min(1).optional(),
  refundMode: z.enum(["cash", "upi", "bank", "udhar", "gift_card"]).default("cash"),
  gstMode: z.enum(["inclusive", "exclusive", "none"]).default("inclusive"),
  customerId: z.string().min(1).optional(),
  customerName: z.string().trim().min(1).max(160).optional(),
  returnOfBillId: z.string().min(1).optional(),
  reason: z.string().trim().min(3).max(500),
  items: z.array(billItemSchema.extend({ originalBillItemId: z.string().min(1).optional(), damaged: z.boolean().default(false) })).min(1, "At least one item required").max(MAX_BILL_LINES),
  localBillId: z.string().min(1).optional(),
  clientBillId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).optional(),
}).superRefine((data, ctx) => {
  if (data.refundMode === "udhar" && !data.customerId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["customerId"], message: "Choose a customer to refund to udhar" });
  }
});

export const billQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  status: z.enum(["active", "cancelled", "all"]).default("active"),
  customerId: z.string().optional(),
  locationId: z.string().optional(),
  page: z.coerce.number().min(1).default(1),
  // A guard rail, not a new policy: the app's recent-cache warm legitimately asks
  // for 2000 (date-bounded, to fill IndexedDB for offline), and every bill carries
  // its lines, so that answer is already megabytes. Unbounded, one client asking
  // for 100000 would build the whole shop's trading history in memory and
  // serialise it. 2000 is what the app actually requests, so nothing in the
  // product changes; it only stops the number no caller has a reason to send.
  limit: z.coerce.number().min(1).max(2000).default(50),
  // "full" is the shop's offline copy — every bill with its lines, which is what
  // cacheBills() replicates into IndexedDB and what the reprinted receipt, the
  // WhatsApp share and the cancel dialog read when there is no internet.
  // "list" is the bills SCREEN: the columns a row renders, and a count of the
  // lines instead of the lines. Default stays "full" so no existing caller moves.
  view: z.enum(["full", "list"]).default("full"),
});
