import { z } from "zod";
import { serializableTransaction } from "../../lib/transactions.js";
import { AppError } from "../../middleware/error.js";
import { toPaise } from "../../utils/money.js";
import { removeSensitiveSyncFields, SYNC_EVENT_STATUSES } from "../../utils/syncRules.js";
import { confirmBillSchema, saleReturnSchema } from "../bills/bills.schema.js";
import { confirmBill, createSaleReturn } from "../bills/bills.service.js";
import { dispatchIntegrationDeliveries } from "../integrations/integrations.service.js";

const receipt = z.object({
  localBillId: z.string().trim().min(1),
  clientBillId: z.string().trim().min(1),
  idempotencyKey: z.string().trim().min(1),
  items: z.array(z.record(z.any())).min(1).max(1000),
}).passthrough();

export const exchangeSchema = receipt.extend({
  reason: z.string().optional(),
  refundMode: z.enum(["cash", "upi", "bank"]),
  refundAmount: z.number().finite().nonnegative(),
  replacement: receipt.extend({ payments: z.array(z.record(z.any())).length(1) }),
}).superRefine((input, ctx) => {
  const sale = input.replacement;
  if (input.clientBillId !== input.localBillId || sale.clientBillId !== sale.localBillId
      || input.clientBillId === sale.clientBillId || input.idempotencyKey === sale.idempotencyKey) {
    ctx.addIssue({ code: "custom", message: "An exchange needs two distinct receipt identities." });
  }
  const [payment] = sale.payments;
  if (!payment || payment.mode !== input.refundMode || payment.retailPaymentIntentId || payment.retail_payment_intent_id) {
    ctx.addIssue({ code: "custom", message: "Use the same immediate tender for both receipts." });
  }
});

const defined = row => Object.fromEntries(Object.entries(row).filter(([, value]) => value != null));

function receiptResult(bill, type) {
  return {
    type, action: type, entity: "bill", billId: bill.id, serverBillId: bill.id,
    localBillId: bill.clientBillId, clientBillId: bill.clientBillId,
    idempotencyKey: bill.idempotencyKey, billNo: bill.billNo, grandTotal: bill.grandTotal,
    bill, billItems: bill.items, payments: bill.payments,
  };
}

// Both business writes, the receipt mappings and the replay response commit
// together. A crash after commit must be indistinguishable from a lost reply.
export async function commitExchange({ shopId, actor, attempt, refund, replacement, refundAmount }) {
  const returned = saleReturnSchema.parse({
    ...defined(refund), items: refund.items.map(defined), reason: refund.reason?.trim() || "Exchange",
  });
  const sale = confirmBillSchema.parse({
    ...returned, returnOfBillId: undefined, billType: "normal_sale",
    localBillId: replacement.localBillId, clientBillId: replacement.clientBillId,
    idempotencyKey: replacement.idempotencyKey, items: replacement.items, payments: replacement.payments,
  });
  const receipts = [returned, sale];
  const { result, deliveries } = await serializableTransaction(async tx => {
    const claimed = await tx.offlineSyncEvent.updateMany({
      where: { shopId, eventId: actor.syncEventId, status: SYNC_EVENT_STATUSES.PROCESSING, attempts: attempt },
      data: { status: SYNC_EVENT_STATUSES.SYNCED },
    });
    if (claimed.count !== 1) throw new AppError("Exchange is being retried.", 503, "SYNC_EVENT_IN_PROGRESS");

    // Replaying this event is handled by its stored reply. A different event
    // may never attach a new sale to an existing return (or vice versa).
    const existing = await tx.bill.findFirst({
      where: { shopId, OR: [
        { idempotencyKey: { in: receipts.map(r => r.idempotencyKey) } },
        { sourceDeviceId: actor.deviceId, clientBillId: { in: receipts.map(r => r.clientBillId) } },
      ] }, select: { id: true },
    });
    if (existing) throw new AppError("A receipt is already in use.", 409, "EXCHANGE_RECEIPT_REUSED");
    const credit = await createSaleReturn(shopId, returned, actor, null, { tx });
    if (toPaise(-credit.bill.grandTotal) !== toPaise(refundAmount)) {
      throw new AppError("The refundable balance changed. Review the original receipt.", 409, "EXCHANGE_REFUND_CHANGED");
    }
    const debit = await confirmBill(shopId, { ...sale, locationId: credit.bill.locationId }, actor, null, { tx });
    if (toPaise(debit.bill.grandTotal) !== toPaise(sale.payments[0].amount)) {
      throw new AppError("Replacement total changed. Review the exchange.", 409, "EXCHANGE_TOTAL_CHANGED");
    }
    const result = removeSensitiveSyncFields({
      ...receiptResult(credit.bill, "CREATE_EXCHANGE"),
      replacement: receiptResult(debit.bill, "CREATE_BILL"),
    });
    await tx.syncIdMapping.createMany({
      data: [result, result.replacement].map(row => ({
        shopId, entityType: "bill", localId: row.localBillId, serverId: row.billId,
        sourceEventId: actor.syncEventId, deviceId: actor.deviceId,
      })),
    });
    await tx.offlineSyncEvent.update({
      where: { shopId_eventId: { shopId, eventId: actor.syncEventId } },
      data: { resultJson: JSON.stringify(result), error: null },
    });
    return { result, deliveries: [...credit.deliveries, ...debit.deliveries] };
  });

  // Durable delivery rows were staged inside the transaction. A scheduler
  // outage after commit must not turn a successful exchange into a failure.
  await dispatchIntegrationDeliveries(deliveries).catch(() => {});
  return result;
}
