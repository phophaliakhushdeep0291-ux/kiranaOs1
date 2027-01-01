import { buildOutboxOperation } from "@/features/core/sync/outbox";
import { assertCurrentOfflineScope, offlineDB } from "@/lib/offline/db";
import { getOfflineScope, nowIso, type OfflineScope } from "@/lib/offline/context";
import { createLocalId, emitLocalDataChanged } from "@/lib/offline/instant-cache";
import { assertOwnerPinBeforeLocalChange } from "@/features/core/settings/owner-pin-check";
import { getActiveLocationId } from "@/features/core/stores/location-context";
import type { Expense, ExpenseInput } from "@/types/api";

type LocalExpense = Expense & {
  local_id: string;
  server_id?: string;
  tenant_id: string;
  store_id: string;
  device_id: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  version: number;
  sync_status: "pending_sync" | "syncing" | "synced" | "failed" | "conflict" | "local_only";
  merged_into_id?: string | null;
  mergedIntoId?: string | null;
};

export async function createExpenseLocalFirst(data: ExpenseInput, options?: { assistantActionId: string }): Promise<Expense> {
  const scope = getOfflineScope();
  const now = nowIso();
  const id = data.clientExpenseId?.trim() || createLocalId("expense");
  const idempotencyKey = data.idempotencyKey?.trim() || `create-expense:${id}`;
  // Capture the counter's branch now. A queued expense must not move to the
  // primary branch (or a newly selected branch) when connectivity returns.
  const locationId = data.locationId || getActiveLocationId() || undefined;
  const expense: LocalExpense = {
    id,
    local_id: id,
    locationId,
    title: data.title.trim(),
    amount: Number(data.amount),
    category: data.category || "general",
    paymentMode: data.paymentMode || "cash",
    vendor: data.vendor?.trim() || null,
    status: data.status || "paid",
    recurringInterval: data.recurringInterval || "none",
    nextDueOn: data.nextDueOn || null,
    notes: data.notes?.trim() || null,
    spentAt: data.spentAt || now,
    createdAt: now,
    updatedAt: now,
    tenant_id: scope.tenant_id,
    store_id: scope.store_id,
    device_id: scope.device_id,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    version: 1,
    sync_status: "pending_sync",
  };
  const outbox = buildOutboxOperation({
    entity_type: "expense",
    entity_id: id,
    operation_type: "CREATE_EXPENSE",
    idempotency_key: idempotencyKey,
    payload: {
      localExpenseId: id,
      expense: { ...data, locationId, clientExpenseId: id, idempotencyKey },
    },
  });
  const receiptKey = options ? `assistant:expense:${options.assistantActionId}` : undefined;
  const saved = await offlineDB.transaction(["expenses", "sync_outbox", ...(receiptKey ? ["settings"] : [])], async (tx) => {
    assertCurrentOfflineScope(scope);
    if (receiptKey) {
      const previous = await offlineDB.getSetting<Expense>(receiptKey);
      if (previous) return previous;
    }
    await tx.put("expenses", expense);
    await tx.enqueueOutboxOperation(outbox);
    if (receiptKey) await tx.setSetting(receiptKey, expense);
    return expense;
  });
  assertCurrentOfflineScope(scope);
  emitLocalDataChanged({ type: "expense", id: saved.id, action: "created" });
  return saved;
}

export async function updateExpenseLocalFirst(id: string, data: ExpenseInput, ownerPin: string): Promise<Expense> {
  if (!/^\d{4}$/.test(ownerPin)) throw new Error("Enter the 4-digit owner PIN");
  await assertOwnerPinBeforeLocalChange(ownerPin);
  const existing = await offlineDB.getAll<LocalExpense>("expenses")
    .then((rows) => rows.find((row) => row.id === id || row.server_id === id));
  if (!existing) throw new Error("Expense is not cached on this device");
  const now = nowIso();
  const expense: LocalExpense = {
    ...existing,
    ...data,
    id: existing.id,
    local_id: existing.local_id || existing.id,
    title: data.title.trim(),
    amount: Number(data.amount),
    vendor: data.vendor?.trim() || null,
    notes: data.notes?.trim() || null,
    updatedAt: now,
    updated_at: now,
    version: existing.version + 1,
    sync_status: "pending_sync",
  };
  const opId = createLocalId("update-expense");
  const outbox = buildOutboxOperation({
    op_id: opId,
    entity_type: "expense",
    entity_id: existing.id,
    operation_type: "UPDATE_EXPENSE",
    idempotency_key: opId,
    payload: {
      expenseId: existing.server_id || existing.id,
      localExpenseId: existing.local_id || existing.id,
      changes: data,
      ownerPin,
    },
  });
  await offlineDB.transaction(["expenses", "sync_outbox"], async (tx) => {
    await tx.put("expenses", expense);
    await tx.enqueueOutboxOperation(outbox);
  });
  emitLocalDataChanged({ type: "expense", id: existing.id, action: "updated" });
  return expense;
}

export async function deleteExpenseLocalFirst(id: string, ownerPin: string): Promise<void> {
  if (!/^\d{4}$/.test(ownerPin)) throw new Error("Enter the 4-digit owner PIN");
  await assertOwnerPinBeforeLocalChange(ownerPin);
  const existing = await offlineDB.getAll<LocalExpense>("expenses")
    .then((rows) => rows.find((row) => row.id === id || row.server_id === id));
  if (!existing) throw new Error("Expense is not cached on this device");
  const now = nowIso();
  const deleted: LocalExpense = {
    ...existing,
    deletedAt: now,
    deleted_at: now,
    updatedAt: now,
    updated_at: now,
    version: existing.version + 1,
    sync_status: "pending_sync",
  };
  const opId = createLocalId("delete-expense");
  const outbox = buildOutboxOperation({
    op_id: opId,
    entity_type: "expense",
    entity_id: existing.id,
    operation_type: "DELETE_EXPENSE",
    idempotency_key: opId,
    payload: {
      expenseId: existing.server_id || existing.id,
      localExpenseId: existing.local_id || existing.id,
      ownerPin,
    },
  });
  await offlineDB.transaction(["expenses", "sync_outbox"], async (tx) => {
    await tx.put("expenses", deleted);
    await tx.enqueueOutboxOperation(outbox);
  });
  emitLocalDataChanged({ type: "expense", id: existing.id, action: "deleted" });
}

export async function listLocalExpenses(): Promise<Expense[]> {
  // Keep deletion markers until the server snapshot has been merged. Dropping
  // them here resurrects a cached server expense while its delete is offline.
  return offlineDB.getAll<LocalExpense>("expenses");
}

/** What one server list request covered, so rows it omitted can be judged. */
export interface ServerExpenseCoverage {
  /** Branch the server filtered on. Without one, nothing is pruned. */
  locationId: string | null;
  /** Earliest spentAt the request covered; omitted when it returned all history. */
  from?: string;
}

// Server cache writes use version 1, so version alone cannot distinguish an
// overlapping refresh. Retain the captured row state for both pruning and writes.
function cachedExpenseRevision(row: object): string {
  return JSON.stringify(row);
}

/**
 * Fetch the branch's server list and make this device's cache agree with it.
 *
 * Sync pull never sends expenses to a cashier device, so this list is the only
 * way a delete made elsewhere (the owner's phone, another counter) reaches it.
 * Without pruning, the cached copy stayed in the list and the summary totals.
 */
export async function refreshServerExpenses(
  fetchRows: () => Promise<Expense[]>,
  coverage: ServerExpenseCoverage,
): Promise<Expense[]> {
  const scope = getOfflineScope();
  // Only rows already synced before the request can be judged by its answer.
  // A create whose sync lands mid-request is legitimately missing from it.
  const syncedBefore = new Map((await offlineDB.getAll<LocalExpense>("expenses").catch(() => []))
    .filter((row) => row.sync_status === "synced")
    .map((row) => [row.id, cachedExpenseRevision(row)]));
  assertCurrentOfflineScope(scope);
  const rows = await fetchRows();
  assertCurrentOfflineScope(scope);
  await cacheServerExpenses(rows, coverage, syncedBefore, scope);
  assertCurrentOfflineScope(scope);
  return rows;
}

async function cacheServerExpenses(
  rows: Expense[],
  coverage: ServerExpenseCoverage,
  syncedBefore: ReadonlyMap<string, string>,
  scope: OfflineScope,
): Promise<void> {
  const now = nowIso();
  const local = await offlineDB.getAll<LocalExpense>("expenses").catch(() => []);
  const pendingIds = new Set(local
    .filter((row) => row.sync_status !== "synced")
    .flatMap((row) => [row.id, row.local_id, row.server_id].filter((id): id is string => typeof id === "string")));
  const serverIds = new Set(rows.map((row) => row.id));
  const from = coverage.from ? new Date(coverage.from).getTime() : Number.NEGATIVE_INFINITY;
  // A server copy this request should have returned but did not was deleted
  // (or moved out of the window) on the server. Tombstones and retired local-id
  // copies are sync bookkeeping and are left alone.
  const isStaleServerCopy = (candidate: Record<string, unknown>) => {
    const row = candidate as unknown as LocalExpense;
    return Boolean(coverage.locationId)
      && row.locationId === coverage.locationId
      && syncedBefore.get(row.id) === cachedExpenseRevision(candidate)
      && typeof row.server_id === "string"
      && !serverIds.has(row.id) && !serverIds.has(row.server_id)
      && !row.deletedAt && !row.deleted_at && !row.merged_into_id && !row.mergedIntoId
      && new Date(row.spentAt).getTime() >= from;
  };
  const safeRows = rows
    .filter((row) => !pendingIds.has(row.id))
    .map((row) => ({
      ...row,
      id: row.id,
      server_id: row.id,
      tenant_id: scope.tenant_id,
      store_id: scope.store_id,
      device_id: scope.device_id,
      created_at: row.createdAt || now,
      updated_at: row.updatedAt || now,
      deleted_at: row.deletedAt || null,
      version: 1,
      sync_status: "synced" as const,
    }));
  // One transaction: unsynced rows always survive, stale copies go, fresh rows land.
  await offlineDB.replaceSyncedSnapshot("expenses", safeRows, scope, isStaleServerCopy, {
    preserveUnsynced: true,
    // A local edit can finish syncing after this request started. Its current
    // row is then "synced" too, but the older response still must not replace it.
    canReplaceExisting: (row) => syncedBefore.get(String(row.id)) === cachedExpenseRevision(row),
  });
}

export function mergeExpenseSnapshots(server: Expense[], local: Expense[]): Expense[] {
  const identities = (row: Expense) => [row.id, (row as LocalExpense).local_id, (row as LocalExpense).server_id]
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const isDeleted = (row: Expense) => Boolean(row.deletedAt || (row as LocalExpense).deleted_at);
  // Sync retires a financial row's local-id copy after assigning its server id.
  // That bookkeeping tombstone must not suppress the surviving expense.
  const isRetired = (row: Expense) => Boolean((row as LocalExpense).merged_into_id || (row as LocalExpense).mergedIntoId);
  const deletedIds = new Set(local.filter((row) => isDeleted(row) && !isRetired(row)).flatMap(identities));
  const isVisible = (row: Expense) => !isRetired(row) && !isDeleted(row) && !identities(row).some((id) => deletedIds.has(id));
  const byIdentity = new Map<string, Expense>();
  for (const row of server) if (isVisible(row)) byIdentity.set(row.id, row);
  for (const row of local) {
    if (!isVisible(row)) continue;
    const ids = identities(row);
    for (const id of ids) byIdentity.delete(id);
    byIdentity.set(row.id, row);
  }
  return [...byIdentity.values()].sort((a, b) => String(b.spentAt).localeCompare(String(a.spentAt)));
}
