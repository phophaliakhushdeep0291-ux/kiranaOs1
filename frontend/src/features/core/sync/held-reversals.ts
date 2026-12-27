import { filterRowsForCurrentScope, offlineDB, type PendingSyncEvent } from "@/lib/offline/db";
import { getLedgerCustomerId, getLedgerDate, isManualAdjustmentEntry, type CustomerLedgerEntry } from "@/features/core/ledger/accounting";
import { loadIdMap } from "@/features/core/sync/sync-id-mapping";

/**
 * Reversals that waited in the queue while the owner put the balance right by hand,
 * each with the adjustments made since.
 *
 * No till could send a reversal before `localCorrectionId`; those older ones name the
 * same row `correctionId`. They go out now, except where a balance adjustment for that
 * customer is newer than the reversal. It may already make up for the missing reversal
 * or have nothing to do with it, and only the owner knows, so that one waits for the
 * answer the owner gives in Sync Status (`held-reversal-answer.ts`).
 */
export async function reversalsForOwnerToDecide(
  events: PendingSyncEvent[],
  knownIdMap?: Record<string, string>,
): Promise<Map<string, CustomerLedgerEntry[]>> {
  const held = new Map<string, CustomerLedgerEntry[]>();
  const older = events.filter((event) => event.operation_type === "REVERSE_PAYMENT"
    && event.payload?.correctionId && event.status !== "SYNCED" && event.status !== "CONFLICT");
  if (older.length === 0) return held;
  const idMap = knownIdMap ?? await loadIdMap();
  const adjustments = filterRowsForCurrentScope(await offlineDB.getAll<CustomerLedgerEntry>("customer_ledger"))
    .filter((row) => !row.deleted_at && isManualAdjustmentEntry(row));
  const serverIdOf = (id: unknown) => idMap[String(id)] ?? id;
  for (const event of older) {
    const since = adjustments.filter((row) =>
      serverIdOf(getLedgerCustomerId(row)) === serverIdOf(event.payload.customerId)
      && getLedgerDate(row) > event.client_created_at);
    if (since.length > 0) held.set(event.clientEventId, since);
  }
  return held;
}
