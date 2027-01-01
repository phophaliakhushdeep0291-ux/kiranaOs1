import { assertOwnerPinBeforeLocalChange } from "../settings/owner-pin-check";
import { offlineDB } from "@/lib/offline/db";
import { BILL_CREATION_TRANSACTION_TABLES, prepareBillWrite } from "../billing/local-actions";
import { prepareSaleReturn, type SaleReturnInput } from "./local-actions";
import { replacementTotal } from "./return-products";
import type { Bill, BillInputItem } from "@/types/api";

export async function createExchangeLocalFirst(
  refund: SaleReturnInput,
  items: BillInputItem[],
  exchangeId: string,
  expectedRefund?: number,
) {
  const mode = refund.refundMode;
  if (!exchangeId || mode === "udhar" || !items.length) throw new Error("An exchange requires replacement items and immediate settlement.");
  const reason = refund.reason?.trim() || "Exchange";
  if (reason.length < 3 || reason.length > 500) throw new Error("Use 3 to 500 characters for the exchange reason.");
  // An exchange prepares its refund directly to keep both receipts atomic.
  // Verify the PIN before the transaction, including even-value swaps.
  await assertOwnerPinBeforeLocalChange(refund.ownerPin);
  const amount = replacementTotal(items, refund.gstMode);
  const writeSale = await prepareBillWrite({
    billType: "normal_sale", gstMode: refund.gstMode,
    customerId: refund.customerId, customerName: refund.customerName ?? "Walk-in",
    items, payments: [{ mode, amount }], ownerPin: refund.ownerPin, reason,
  });

  const committed = await offlineDB.transaction(BILL_CREATION_TRANSACTION_TABLES, async tx => {
    // A repeated submission from this dialog must never create another sale.
    const prior = await offlineDB.getWhere<Bill>("bills", "clientBillId", [`bill_${exchangeId}`]);
    if (prior.length) throw new Error("This exchange was already saved. Check the receipts.");
    const returned = await prepareSaleReturn({ ...refund, reason }, exchangeId);
    if (expectedRefund !== undefined && -Number(returned.bill.grandTotal) !== expectedRefund) {
      throw new Error("The refund amount changed. Reopen the original receipt and check the exchange.");
    }
    await returned.write(tx);
    const sale = await writeSale(tx, returned);
    return { returned, sale };
  });

  // Only publish after both receipts and their single queue entry are durable.
  try { committed.returned.publish(); } catch { /* Rebuilt on reload. */ }
  try { await committed.sale.publish(); } catch { /* Rebuilt on reload. */ }
  return { returned: committed.returned.bill, replacement: committed.sale.bill };
}
