import { dexieDB, filterRowsForCurrentScope, offlineDB, type PendingSyncEvent } from "@/lib/offline/db";
import { nowIso } from "@/lib/offline/context";
import { emitLocalDataChanged } from "@/lib/offline/instant-cache";
import { buildAuditLogOutboxInput, buildAuditLogRow } from "@/features/core/audit-logs/local-actions";
import { calculateLedgerBalance, getLedgerDate, ledgerSignedAmount, type CustomerLedgerEntry } from "@/features/core/ledger/accounting";
import { withCustomerFinancialLock } from "@/features/core/ledger/customer-financial-lock";
import { readCustomerLedgerEntries } from "@/features/core/ledger/local-actions";
import { verifyOwnerPin } from "@/features/core/settings/api";
import { reversalsForOwnerToDecide } from "@/features/core/sync/held-reversals";
import { buildOutboxOperation } from "@/features/core/sync/outbox";
import { loadIdMap } from "@/features/core/sync/sync-id-mapping";
import { refreshBusinessCaches } from "@/features/core/sync/sync-reconcile";

type Row = Record<string, unknown>;

/** One reversal only the owner can settle, with what each answer leaves the customer owing. */
export interface HeldReversal {
  eventId: string;
  customerName: string;
  amount: number;
  paidAt: string;
  reversedAt: string;
  adjustments: Array<{ id: string; amount: number; at: string; note: string }>;
  owedIfRemoved: number;
  owedIfSent: number;
}

const rowsOf = async (table: string) => filterRowsForCurrentScope(await offlineDB.getAll<Row>(table));
/** The queue may name a row by the id it had here before it was backed up. */
const serverIdOf = async (id: unknown) => (await loadIdMap())[String(id)] ?? String(id);
async function rowOf(table: string, id: unknown): Promise<Row | undefined> {
  const ids = [id, await serverIdOf(id)];
  return (await rowsOf(table)).find((row) => !row.deleted_at && [row.id, row.local_id, row.server_id].some((value) => value && ids.includes(value)));
}
/** Whether another till has reversed this payment since, so that only the server's reversal counts. */
async function isReversedOnServer(paymentId: unknown): Promise<boolean> {
  const serverId = await serverIdOf(paymentId);
  return (await rowsOf("customer_ledger")).some((row) => !row.deleted_at && row.reversalOfLedgerId === serverId);
}

export async function readHeldReversals(): Promise<HeldReversal[]> {
  const events = filterRowsForCurrentScope(await offlineDB.getAll<PendingSyncEvent>("sync_outbox"));
  const held = await reversalsForOwnerToDecide(events);
  return Promise.all(events.filter((event) => held.has(event.clientEventId)).map(async (event) => {
    const { customerId, paymentId, correctionId, amount } = event.payload;
    const payment = await rowOf("payments", paymentId);
    const ledger = await readCustomerLedgerEntries(String(customerId));
    const reversedOnServer = await isReversedOnServer(paymentId);
    const owed = (rows: CustomerLedgerEntry[]) => Math.max(0, calculateLedgerBalance(rows));
    return {
      eventId: event.clientEventId,
      customerName: String((await rowOf("customers", customerId))?.name ?? ""),
      amount: Number(amount),
      paidAt: String(payment?.paid_at ?? payment?.created_at ?? ""),
      reversedAt: event.client_created_at,
      adjustments: held.get(event.clientEventId)!.map((row) => ({ id: row.id, amount: ledgerSignedAmount(row), at: getLedgerDate(row), note: String(row.note ?? "") })),
      owedIfRemoved: owed(ledger.filter((row) => reversedOnServer || row.id !== correctionId)),
      owedIfSent: owed(ledger),
    };
  }));
}

/**
 * The owner's answer: `remove` when the balance was already corrected by hand, `send`
 * when that adjustment was for something else. False when it was answered before, by a
 * second tap or in another tab.
 *
 * Both change what a customer owes, on a screen every cashier can open, so the server
 * must confirm the owner PIN first. Without internet nothing changes: the server never
 * hears of a `remove`, so nobody could refuse a wrong PIN later, and a `send` cannot go
 * anywhere yet.
 *
 * `send` is final. The reversal is an ordinary one from then on, and a further
 * adjustment does not hold it again: the owner made that one knowing it was on its way.
 */
export async function answerHeldReversal(eventId: string, answer: "remove" | "send", ownerPin: string, reason = ""): Promise<boolean> {
  if ((await verifyOwnerPin(ownerPin))?.valid !== true) throw new Error("Owner PIN verification failed");
  const customerId = String((await dexieDB.sync_outbox.get(eventId))?.payload.customerId ?? "");
  const answered = await withCustomerFinancialLock(customerId, async () => {
    // Read again inside the lock: the other tap or tab may have come first.
    const event = await dexieDB.sync_outbox.get(eventId);
    if (!event || !(await reversalsForOwnerToDecide(filterRowsForCurrentScope([event]))).has(eventId)) return false;
    const { correctionId, ...payload } = event.payload;
    const payment = await rowOf("payments", payload.paymentId);
    // If another till has, nothing is left to send, and that reversal stands whatever the answer.
    const reversedOnServer = await isReversedOnServer(payload.paymentId);
    if (answer === "send" && !reversedOnServer) {
      // The PIN that is right today: the one it was queued with may have changed since.
      await offlineDB.transaction(["sync_outbox"], (tx) => tx.enqueueOutboxOperation({
        ...event,
        payload: { ...payload, localCorrectionId: correctionId, ownerPin },
        status: "PENDING", sync_status: "pending_sync", retry_count: 0, attempts: 0, next_retry_at: null, error_message: null, last_error: null,
      }));
      return true;
    }
    const now = nowIso();
    const correction = (await rowsOf("customer_ledger")).find((row) => row.id === correctionId);
    const audit = buildAuditLogRow({
      action: "payment_reversal_removed",
      entityType: "payment",
      entityId: String(payload.paymentId),
      entityLabel: String((await rowOf("customers", customerId))?.name ?? ""),
      reason,
      ownerPinProvided: true,
      summary: `Payment reversal ₹${Number(payload.amount).toLocaleString("en-IN")} removed: ${reversedOnServer ? "already reversed on another device" : "balance already corrected by hand"}`,
    });
    // All of it or none: the queued change alone would leave the till's correcting row
    // behind for good, with nothing left to settle it.
    await offlineDB.transaction(["payments", "customer_ledger", "local_audit_logs", "sync_outbox"], async (tx) => {
      if (correction) await tx.put("customer_ledger", { ...correction, deleted_at: now, updated_at: now, sync_status: "synced" });
      if (payment) {
        await tx.put("payments", {
          ...payment, ...(reversedOnServer ? {} : { status: "active", reversedAt: null, reversed_at: null, reverseReason: null, reverse_reason: null }),
          updatedAt: now, updated_at: now, sync_status: payment.server_id ? "synced" : "pending_sync",
        });
      }
      await tx.put("local_audit_logs", audit);
      await tx.enqueueOutboxOperation(buildOutboxOperation(buildAuditLogOutboxInput(audit)));
      await dexieDB.sync_outbox.delete(eventId);
    });
    return true;
  });
  if (answered) {
    await refreshBusinessCaches();
    emitLocalDataChanged({ type: "payment", id: eventId, customerId, action: "held_reversal_answered" });
  }
  return answered;
}
