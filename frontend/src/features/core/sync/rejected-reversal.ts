import { buildAuditLogRow } from "@/features/core/audit-logs/local-actions";
import { isWrongOwnerPinResult } from "@/features/core/sync/sync-failure-classification";
import { reversalCorrectionId } from "@/features/core/sync/sync-id-mapping";
import { withCustomerFinancialLock } from "@/features/core/ledger/customer-financial-lock";
import { dexieDB as db, offlineDB, rowMatchesCurrentScope, withoutOwnerSecrets, type OfflineRow, type PendingSyncEvent } from "@/lib/offline/db";
import { subtractMoney, toPaise } from "@/lib/money";

// The server rejected the PIN for this exact attempt. Preserve the audit and
// failure for review, but do not keep counting the unsent debit as money owed.
// A lost reply, a retryable error or an ambiguous receipt must never enter here.
export async function rejectWrongPinReversal(event: PendingSyncEvent, message: string): Promise<boolean> {
  const { customerId, paymentId, amount } = event.payload;
  const correctionId = reversalCorrectionId(event.payload);
  if (typeof customerId !== "string" || !correctionId ||
      typeof paymentId !== "string" || paymentId !== event.entity_id || toPaise(amount) <= 0) return false;

  return withCustomerFinancialLock(customerId, () =>
    db.transaction("rw", [db.sync_outbox, db.customer_ledger, db.payments, db.customers, db.local_audit_logs], async () => {
      const current = await db.sync_outbox.get(event.clientEventId);
      if (!current || !rowMatchesCurrentScope(current) || !rowMatchesCurrentScope(event) ||
          current.status === "SYNCED" || current.reversal_rolled_back) return true;
      if (event.status === "FAILED" && !previouslyDenied(current)) return false;
      if (current.operation_type !== "REVERSE_PAYMENT" || reversalCorrectionId(current.payload) !== correctionId ||
          current.entity_id !== paymentId || current.payload.customerId !== customerId) return false;

      // Once the server has answered for a correction it is saved under the server's id.
      const correction = await db.customer_ledger.get(correctionId);
      const customer = await db.customers.get(customerId);
      // A page opened before the payment had its server id queued the old one.
      // The correction holds both: that one, and the id the payment is saved under.
      const payment = typeof correction?.source_id === "string" ? await db.payments.get(correction.source_id) : undefined;
      if (!correction || !payment || !customer ||
          ![correction, payment, customer].every(rowMatchesCurrentScope) ||
          correction.source_type !== "payment_reversal" || (correction.source_id !== paymentId && correction.paymentId !== paymentId) ||
          correction.sync_status !== "pending_sync" ||
          (correction.customerId ?? correction.customer_id) !== customerId ||
          (payment.customerId ?? payment.customer_id) !== customerId ||
          (correction.entry_at && correction.entry_at !== (payment.reversedAt ?? payment.reversed_at)) ||
          payment.status !== "reversed" || payment.sync_status === "synced" ||
          toPaise(correction.amount) !== toPaise(amount) || toPaise(payment.amount) !== toPaise(amount)) return false;

      // Delete only this unacknowledged projection. The remaining ledger is
      // re-summed by refreshBusinessCaches. Keep the stored balance correct
      // across a crash before that refresh and preserve later customer edits.
      await db.customer_ledger.delete(correctionId);
      const restored: OfflineRow = { ...payment, status: "active", sync_status: "synced" as const };
      for (const key of ["reversed_at", "reversedAt", "reverse_reason", "reverseReason"] as const) delete restored[key];
      await db.payments.put(restored);
      if (customer.balance_derived_from_local_ledger === true) {
        const balance = Math.max(0, subtractMoney(customer.udharAmount ?? customer.totalUdhar, amount));
        await db.customers.update(customerId, { udharAmount: balance, totalUdhar: balance, udhar_amount: balance, total_udhar: balance });
      }
      // The audit survives review or a later successful reversal. Never copy
      // the authorization payload into the history.
      await db.table("local_audit_logs").put(buildAuditLogRow({
        action: "payment_reversal_rejected", entityType: "payment", entityId: paymentId,
        reason: message, syncStatus: "local_only",
        newValue: { eventId: event.clientEventId, correctionId, customerId, amount },
      }));
      if (current.status !== "FAILED") {
        await offlineDB.updatePendingEventStatus([event.clientEventId], "FAILED", message, { awaitsPerson: true });
      }
      const clean = withoutOwnerSecrets(current.payload) as Record<string, unknown> | null;
      await db.sync_outbox.update(event.clientEventId, { reversal_rolled_back: true, entity_id: payment.id, payload: clean ?? current.payload });
      return true;
    }));
}

function previouslyDenied(event: PendingSyncEvent) {
  return event.operation_type === "REVERSE_PAYMENT" && event.status === "FAILED"
    && event.awaits_person === true && !event.reversal_rolled_back
    && rowMatchesCurrentScope(event) && isWrongOwnerPinResult(event);
}

// A till upgraded after receiving the rejection will never push that event
// again. Repair only explicit, durable wrong-PIN verdicts, with the same
// identity checks used by the live path. Do not burn another attempt.
export async function repairPreviouslyDeniedReversals(): Promise<number> {
  const rows = await db.sync_outbox.where("status").equals("FAILED").filter(previouslyDenied).toArray();
  let repaired = 0;
  for (const row of rows) {
    if (await rejectWrongPinReversal(row, row.error_message ?? row.last_error ?? "")) repaired++;
  }
  return repaired;
}

// A new, server-confirmed correction for this payment closes the old review.
// A rejected attempt never becomes a synced operation. Its audit stays local.
export async function closeReversalReviews(paymentId: string) {
  await db.sync_outbox.where("entity_id").equals(paymentId).filter((row) =>
    row.reversal_rolled_back === true && rowMatchesCurrentScope(row)).delete();
}
