import { fromPaise, moneyShadows } from "../../utils/money.js";

/**
 * `PurchaseHistory.purchasePaidAmount` is cumulative: what was handed over while
 * buying, plus every supplier payment since, less reversals. Only the payments and
 * reversals have ledger rows of their own, so what was paid while buying is the
 * paid amount less what these rows add up to.
 */
export const SETTLEMENT_SOURCES = ["supplier_payment", "supplier_payment_reversal"];

/** Paise paid on each purchase since it was bought, net of reversals. */
export async function settledPaiseByPurchase(client, shopId, purchaseIds) {
  if (purchaseIds.length === 0) return new Map();
  const rows = await client.financialLedger.groupBy({
    by: ["purchaseBillId"],
    where: { shopId, sourceType: { in: SETTLEMENT_SOURCES }, purchaseBillId: { in: purchaseIds } },
    _sum: { amountPaise: true },
  });
  return new Map(rows.map((row) => [row.purchaseBillId, row._sum.amountPaise ?? 0n]));
}

/** The same for one purchase, in rupees. */
export async function settledSinceBuying(client, shopId, purchaseId) {
  const settled = await settledPaiseByPurchase(client, shopId, [purchaseId]);
  return fromPaise(Number(settled.get(purchaseId) ?? 0n));
}

/**
 * The stock movement a purchase made, by the link stored when it was made and never
 * by resemblance. `agrees` is false when the two rows contradict each other. A
 * purchase from before that link was stored has no movement here.
 */
export async function findPurchaseMovement(tx, purchase) {
  const { shopId } = purchase;
  const receiptLines = await tx.purchaseReceiptItem.findMany({ where: { receipt: { shopId }, purchaseHistoryId: purchase.id } });
  const receivedIds = receiptLines.map((line) => line.stockLedgerId).filter(Boolean);
  const linked = await tx.stockLedger.findMany({ where: { shopId, OR: [{ sourceType: "purchase", sourceId: purchase.id }, { id: { in: receivedIds } }] } });
  const [stockLedger = null] = linked;
  if (!stockLedger) return { stockLedger, agrees: receivedIds.length === 0 };
  const [line] = receiptLines;
  const claims = await tx.purchaseReceiptItem.count({ where: { receipt: { shopId }, stockLedgerId: { in: linked.map((row) => row.id) } } });
  const agrees = linked.length === 1 && receiptLines.length <= 1 && claims === receiptLines.length
    && stockLedger.action === "purchase"
    && stockLedger.sourceType === (line ? "purchase_order_receipt" : "purchase")
    && stockLedger.sourceId === (line ? line.receiptId : purchase.id)
    && stockLedger.productId === purchase.productId
    && stockLedger.locationId === purchase.locationId;
  return { stockLedger, agrees };
}

/**
 * Repeats a purchase's money on its stock movement, which is all a cashier's till
 * may know the purchase by. Without a movement that is certainly its own there is
 * nothing to update, and that is no reason to refuse a payment.
 */
export async function copyPurchaseMoneyToMovement(tx, purchase) {
  const { stockLedger, agrees } = await findPurchaseMovement(tx, purchase);
  if (!stockLedger || !agrees) return;
  const money = { purchaseBillAmount: purchase.billAmount, purchasePaidAmount: purchase.purchasePaidAmount, purchaseDueAmount: purchase.purchaseDueAmount };
  await tx.stockLedger.update({
    where: { id: stockLedger.id },
    data: { ...money, ...moneyShadows(money), purchasePaymentStatus: purchase.purchasePaymentStatus },
  });
}
