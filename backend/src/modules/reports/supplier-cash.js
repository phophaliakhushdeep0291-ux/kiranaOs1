import { fromPaise, toPaiseBigInt } from "../../utils/money.js";
import { SETTLEMENT_SOURCES, settledPaiseByPurchase } from "../suppliers/purchase-money.js";

/** What was handed over while buying: the cumulative paid amount less what was settled since. */
export function paidWhileBuyingPaise(purchase, settled) {
  const paise = toPaiseBigInt(purchase.purchasePaidAmount) - (settled.get(purchase.id) ?? 0n);
  return paise > 0n ? paise : 0n;
}

/** PurchaseHistory.paid is cumulative. Separate its original tender from the
 * dated settlement journal so a later UPI payment cannot become yesterday's cash.
 * PO receipts retain their initial paid amount separately and are counted once.
 */
export async function supplierCashPaidForDay(client, shopId, { start, end, locationId }) {
  const [receipts, purchases, settlements] = await Promise.all([
    client.purchaseReceipt.findMany({
      where: { shopId, ...(locationId && { locationId }), createdAt: { gte: start, lte: end }, paidAmount: { gt: 0 }, paymentMode: "cash" },
      select: { paidAmount: true },
    }),
    client.purchaseHistory.findMany({
      where: { shopId, ...(locationId && { locationId }), purchaseReceiptId: null, createdAt: { gte: start, lte: end }, purchasePaymentMode: "cash" },
      select: { id: true, purchasePaidAmount: true },
    }),
    client.financialLedger.findMany({
      where: { shopId, sourceType: { in: SETTLEMENT_SOURCES }, paymentMode: "cash", businessDate: { gte: start, lte: end } },
      select: { purchaseBillId: true, amountPaise: true },
    }),
  ]);
  const [settled, scopedPurchases] = await Promise.all([
    settledPaiseByPurchase(client, shopId, purchases.map((row) => row.id)),
    locationId && settlements.length ? client.purchaseHistory.findMany({
      where: { shopId, locationId, id: { in: [...new Set(settlements.map((row) => row.purchaseBillId).filter(Boolean))] } },
      select: { id: true },
    }) : null,
  ]);
  const allowed = scopedPurchases ? new Set(scopedPurchases.map((row) => row.id)) : null;
  let cashPaise = receipts.reduce((sum, row) => sum + toPaiseBigInt(row.paidAmount), 0n);
  for (const row of purchases) cashPaise += paidWhileBuyingPaise(row, settled);
  for (const row of settlements) {
    if (!allowed || allowed.has(row.purchaseBillId)) cashPaise += row.amountPaise;
  }
  return fromPaise(Number(cashPaise));
}
