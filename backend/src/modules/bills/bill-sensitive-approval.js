import db from "../../db.js";
import { AppError } from "../../middleware/error.js";
import { sellingUnitCostPrice } from "../products/selling-unit-pricing.js";

const MONEY_EPSILON = 0.005;
export const LARGE_DISCOUNT_MIN_AMOUNT = 100;
export const LARGE_DISCOUNT_MIN_PERCENT = 10;
export const CREDIT_LIMIT_EXCEEDED = "credit_limit_exceeded";

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundMoney(value) {
  return Math.round((number(value) + Number.EPSILON) * 100) / 100 || 0;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function ruleApplies(rule, item, body, customerGroup, billDate) {
  const quantity = number(item.quantity);
  const unitCode = item.sellingUnitCode ?? item.selling_unit_code ?? item.enteredUnit;
  const sellingUnitId = item.sellingUnitId ?? item.selling_unit_id;
  if (!rule || rule.status !== "ACTIVE") return false;
  if (rule.productId && rule.productId !== item.productId) return false;
  if (rule.locationId && rule.locationId !== (body.locationId ?? body.location_id ?? null)) return false;
  if (rule.sellingUnitId && rule.sellingUnitId !== sellingUnitId) return false;
  if (rule.unitCode && rule.unitCode !== unitCode) return false;
  if (rule.customerId && rule.customerId !== body.customerId) return false;
  if (rule.customerGroup && rule.customerGroup !== customerGroup) return false;
  if (rule.paymentMethod && rule.paymentMethod !== body.paymentMethod) return false;
  if (rule.minQuantity != null && quantity < number(rule.minQuantity) - MONEY_EPSILON) return false;
  if (rule.maxQuantity != null && quantity > number(rule.maxQuantity) + MONEY_EPSILON) return false;
  const at = billDate.getTime();
  if (rule.validFrom && rule.validFrom.getTime() > at) return false;
  if (rule.validUntil && rule.validUntil.getTime() < at) return false;
  return true;
}

function resolveRulePrice(rule, defaultRate, productCost, minimumRate) {
  if (!rule) return null;
  let price = null;
  if (rule.fixedUnitPrice != null && number(rule.fixedUnitPrice) > 0) {
    price = roundMoney(rule.fixedUnitPrice);
  } else {
    const adjustmentValue = number(rule.adjustmentValue);
    switch (rule.adjustmentType) {
      case "FIXED_PRICE":
        price = roundMoney(adjustmentValue);
        break;
      case "FIXED_DISCOUNT":
        price = roundMoney(defaultRate - adjustmentValue);
        break;
      case "PERCENTAGE_DISCOUNT":
        price = roundMoney(defaultRate * (1 - adjustmentValue / 100));
        break;
      case "MARKUP_ON_COST":
        price = roundMoney(productCost * (1 + adjustmentValue / 100));
        break;
      case "MARGIN_ON_COST":
        price = adjustmentValue >= 100 ? null : roundMoney(productCost / (1 - adjustmentValue / 100));
        break;
      default:
        price = null;
    }
  }
  if (price == null || !Number.isFinite(price)) return null;
  return roundMoney(Math.max(minimumRate, price));
}

/** Whether this bill's credit takes the customer past the limit the owner set. */
function exceedsCreditLimit(customer, body) {
  const limit = number(customer?.udharLimit);
  // Same reading of the body as confirmBill: the modern field, else legacy credit tenders.
  const credit = body?.creditAmount !== undefined
    ? number(body.creditAmount)
    : (body?.payments ?? []).filter((payment) => payment.mode === "credit").reduce((sum, payment) => sum + number(payment.amount), 0);
  if (limit <= 0 || credit <= 0) return false;
  return roundMoney(number(customer.udharAmount) + credit) > limit + MONEY_EPSILON;
}

/** A resent bill is already inside the balance; counting its credit again would ask for a PIN nobody needs. */
async function isAlreadySaved(shopId, body, client) {
  const clientBillId = body.clientBillId ?? body.client_bill_id;
  if (!clientBillId) return false;
  return Boolean(await client.bill.findFirst({ where: { shopId, clientBillId }, select: { id: true } }));
}

/**
 * Separates a credit limit nobody was asked about from what still needs a PIN.
 *
 * A till checks the limit against the balance it can see. Offline, that can be
 * older than another till's sale, so a bill can arrive over the limit without the
 * cashier ever having been asked. The goods have left the shop and refusing the
 * bill would only lose the debt: it is recorded, and the audit log says so.
 */
export function splitUnaskedCreditLimit(actions, asked) {
  if (asked || !actions.includes(CREDIT_LIMIT_EXCEEDED)) return { actions, creditLimitUnasked: false };
  return { actions: actions.filter((action) => action !== CREDIT_LIMIT_EXCEEDED), creditLimitUnasked: true };
}

/**
 * Derive the approval decision from server-owned catalogue/rule records. The
 * client may describe the UI state, but it never gets to decide whether a PIN
 * is required.
 */
export async function deriveSensitiveBillActions(shopId, body, client = db) {
  const items = Array.isArray(body?.items) ? body.items : [];
  const productIds = unique(items.map((item) => item.productId));
  const sellingUnitIds = unique(items.map((item) => item.sellingUnitId ?? item.selling_unit_id));
  const claimedRuleIds = unique(items.map((item) => item.appliedPricingRuleId ?? item.applied_pricing_rule_id));

  const [products, sellingUnits, defaultUnits, pricingRules, customer] = await Promise.all([
    productIds.length
      ? client.product.findMany({
          where: { shopId, id: { in: productIds }, deletedAt: null },
          select: { id: true, defaultPricePerRateUnit: true, minPricePerRateUnit: true, costPerRateUnit: true },
        })
      : [],
    sellingUnitIds.length
      ? client.productSellingUnit.findMany({
          where: { shopId, id: { in: sellingUnitIds }, isActive: true },
          select: {
            id: true, productId: true, unitCode: true, defaultPrice: true, minimumPrice: true, costPrice: true,
            // A pack with no cost of its own is costed from the product, scaled to
            // its size — which needs to know both how big it is and whether it IS
            // the default pack. See sellingUnitCostPrice.
            isDefault: true, conversionToBase: true,
          },
        })
      : [],
    // The pack the product's own cost figure is quoted in, one row per product.
    productIds.length
      ? client.productSellingUnit.findMany({
          where: { shopId, productId: { in: productIds }, isDefault: true, isActive: true },
          select: { productId: true, conversionToBase: true },
        })
      : [],
    claimedRuleIds.length
      ? client.pricingRule.findMany({ where: { shopId, id: { in: claimedRuleIds }, status: "ACTIVE" } })
      : [],
    body?.customerId
      ? client.customer.findFirst({ where: { shopId, id: body.customerId, deletedAt: null }, select: { customerGroup: true, udharAmount: true, udharLimit: true } })
      : null,
  ]);

  const productById = new Map(products.map((product) => [product.id, product]));
  const unitById = new Map(sellingUnits.map((unit) => [unit.id, unit]));
  const defaultUnitByProduct = new Map(defaultUnits.map((unit) => [unit.productId, unit]));
  const ruleById = new Map(pricingRules.map((rule) => [rule.id, rule]));
  const billDate = body?.businessDate ? new Date(body.businessDate) : new Date();
  const effectiveBillDate = Number.isFinite(billDate.getTime()) ? billDate : new Date();

  let referenceSubtotal = 0;
  let approvalDiscount = Math.max(0, number(body?.discount));
  let sellsBelowMinimum = false;
  let approvalRuleApplied = false;

  for (const item of items) {
    const quantity = Math.max(0, number(item.quantity));
    const enteredRate = Math.max(0, number(item.baseRatePerRateUnit ?? item.ratePerRateUnit));
    const lineDiscount = Math.max(0, number(item.lineDiscount));
    const product = productById.get(item.productId);
    const unit = unitById.get(item.sellingUnitId ?? item.selling_unit_id);
    const minimumRate = Math.max(0, number(unit?.minimumPrice ?? product?.minPricePerRateUnit));
    const defaultRate = Math.max(0, number(unit?.defaultPrice ?? product?.defaultPricePerRateUnit ?? enteredRate));
    const ruleId = item.appliedPricingRuleId ?? item.applied_pricing_rule_id;
    const claimedRule = ruleById.get(ruleId);
    const applicableRule = ruleApplies(claimedRule, item, body, customer?.customerGroup, effectiveBillDate)
      ? claimedRule
      : null;
    const recognisedRulePrice = resolveRulePrice(
      applicableRule,
      defaultRate,
      Math.max(0, sellingUnitCostPrice(unit, product, defaultUnitByProduct.get(product?.id))),
      minimumRate,
    );
    const isRecognisedRuleRate = recognisedRulePrice != null
      && Math.abs(recognisedRulePrice - enteredRate) < MONEY_EPSILON;

    referenceSubtotal += roundMoney(defaultRate * quantity);
    approvalDiscount += lineDiscount;
    // A server-recognised pricing rule is an owner-configured price. A bare
    // manual markdown is a discount and counts toward the approval threshold.
    if ((!applicableRule || !isRecognisedRuleRate) && defaultRate > enteredRate) {
      approvalDiscount += roundMoney((defaultRate - enteredRate) * quantity);
    }
    if (applicableRule?.requiresOwnerApproval) approvalRuleApplied = true;

    // Line discount can make an apparently safe unit rate cross the floor.
    const effectiveRate = quantity > 0 ? roundMoney(enteredRate - lineDiscount / quantity) : enteredRate;
    if (minimumRate > 0 && effectiveRate < minimumRate - MONEY_EPSILON) sellsBelowMinimum = true;
  }

  const actions = [];
  const largeDiscountThreshold = Math.max(
    LARGE_DISCOUNT_MIN_AMOUNT,
    roundMoney(referenceSubtotal * LARGE_DISCOUNT_MIN_PERCENT / 100),
  );
  if (referenceSubtotal > 0 && approvalDiscount >= largeDiscountThreshold - MONEY_EPSILON) {
    actions.push("large_discount");
  }
  if (sellsBelowMinimum || approvalRuleApplied) actions.push("selling_below_minimum_price");
  if (number(body?.loyaltyPointsToRedeem) > 0) actions.push("loyalty_redemption");
  if (exceedsCreditLimit(customer, body) && !(await isAlreadySaved(shopId, body, client))) actions.push(CREDIT_LIMIT_EXCEEDED);
  return unique(actions);
}

export function assertSensitiveBillReason(actions, reason) {
  if (!Array.isArray(actions) || actions.length === 0) return;
  if (typeof reason !== "string" || reason.trim().length < 3) {
    throw new AppError("Approval reason is required for a sensitive bill action", 400, "BILL_APPROVAL_REASON_REQUIRED");
  }
}

