import { beforeEach, describe, expect, it, vi } from "vitest";

interface Row extends Record<string, unknown> {
  id?: string;
  key?: string;
  clientEventId?: string;
  local_id?: string;
  server_id?: string;
  tenant_id?: string;
  store_id?: string;
}

type Predicate = (row: Row) => boolean;

const dbState = vi.hoisted(() => {
  const scope = {
    tenant_id: "tenant_sync_reliable",
    store_id: "store_sync_reliable",
    device_id: "device_sync_reliable",
  };
  const tableNames = [
    "products",
    "customers",
    "bills",
    "bill_items",
    "payments",
    "customer_ledger",
    "inventory_movements",
    "suppliers",
    "purchase_bills",
    "settings",
    "sync_outbox",
    "sync_cursor",
    "sync_conflicts",
    "id_mappings",
    "local_audit_logs",
    "subscription_cache",
    "device_license_cache",
    "staff_users",
  ];
  let tables: Record<string, Row[]> = {};
  const primaryKey = (table: string) => {
    if (table === "settings") return "key";
    if (table === "sync_outbox") return "clientEventId";
    if (table === "id_mappings") return "local_id";
    if (table === "sync_cursor") return "id";
    return "id";
  };
  const reset = () => {
    tables = {};
    for (const table of tableNames) tables[table] = [];
  };
  const rows = (table: string) => {
    tables[table] ??= [];
    return tables[table];
  };
  const clone = <T,>(value: T): T =>
    value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
  const matchesScope = (row: Row) =>
    row.tenant_id === scope.tenant_id && row.store_id === scope.store_id;
  const putInto = (table: string, value: Row) => {
    const row = clone(value);
    const pk = primaryKey(table);
    const key = row[pk];
    if (typeof key !== "string" || key.length === 0) {
      throw new Error(`Missing primary key ${pk} for ${table}`);
    }
    const list = rows(table);
    const index = list.findIndex((existing) => existing[pk] === key);
    if (index >= 0) list[index] = row;
    else list.push(row);
  };
  const setTables = (next: Record<string, Row[]>) => {
    tables = next;
  };

  class FakeQuery {
    private readonly tableName: string;
    private readonly predicates: Predicate[];

    constructor(tableName: string, predicates: Predicate[]) {
      this.tableName = tableName;
      this.predicates = predicates;
    }

    filter(predicate: Predicate) {
      return new FakeQuery(this.tableName, [...this.predicates, predicate]);
    }

    private resultRows() {
      return clone(
        rows(this.tableName).filter((row) =>
          this.predicates.every((predicate) => predicate(row)),
        ),
      );
    }

    async toArray() {
      return this.resultRows();
    }

    async first() {
      return this.resultRows()[0];
    }

    async count() {
      return this.resultRows().length;
    }

    async modify(mutator: (row: Row) => void) {
      for (const row of rows(this.tableName)) {
        if (this.predicates.every((predicate) => predicate(row))) mutator(row);
      }
    }
  }

  class FakeWhereClause {
    private readonly tableName: string;
    private readonly indexName: string;

    constructor(tableName: string, indexName: string) {
      this.tableName = tableName;
      this.indexName = indexName;
    }

    equals(value: unknown) {
      return new FakeQuery(this.tableName, [
        (row: Row) => {
          if (this.indexName === "[tenant_id+store_id]") {
            return (
              Array.isArray(value) &&
              row.tenant_id === value[0] &&
              row.store_id === value[1]
            );
          }
          return row[this.indexName] === value;
        },
      ]);
    }
  }

  class FakeTable {
    readonly name: string;

    constructor(name: string) {
      this.name = name;
    }

    async get(id: string) {
      const pk = primaryKey(this.name);
      return clone(rows(this.name).find((row) => row[pk] === id));
    }

    async put(value: Row) {
      putInto(this.name, value);
    }

    async delete(id: string) {
      const pk = primaryKey(this.name);
      tables[this.name] = rows(this.name).filter((row) => row[pk] !== id);
    }

    async bulkDelete(ids: string[]) {
      const pk = primaryKey(this.name);
      const idSet = new Set(ids);
      tables[this.name] = rows(this.name).filter(
        (row) => !idSet.has(String(row[pk])),
      );
    }

    where(indexName: string) {
      return new FakeWhereClause(this.name, indexName);
    }

    filter(predicate: Predicate) {
      return new FakeQuery(this.name, [predicate]);
    }

    async toArray() {
      return clone(rows(this.name));
    }

    async sortBy(key: string) {
      return clone(rows(this.name)).sort((a, b) =>
        String(a[key] ?? "").localeCompare(String(b[key] ?? "")),
      );
    }
  }

  const tableInstances = Object.fromEntries(
    tableNames.map((name) => [name, new FakeTable(name)]),
  ) as Record<string, FakeTable>;

  reset();
  return {
    scope,
    tableNames,
    get tables() {
      return tables;
    },
    rows,
    reset,
    clone,
    matchesScope,
    putInto,
    setTables,
    tableInstances,
  };
});

const syncPushMock = vi.hoisted(() => vi.fn());
const syncPullMock = vi.hoisted(() => vi.fn());
const getSyncStatusMock = vi.hoisted(() => vi.fn(async () => ({ allowed: true })));
const requestSyncRetryMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/offline/context", () => ({
  getOfflineScope: () => dbState.scope,
  nowIso: () => "2026-06-06T11:00:00.000Z",
}));

vi.mock("@/lib/offline/db", async () => {
  // The real streak rule, not a copy: db.ts calls this same function, so the
  // double cannot drift from what the device actually stores.
  const { nextTransientFailureCount } = await vi.importActual<
    typeof import("@/features/core/sync/sync-failure-classification")
  >("@/features/core/sync/sync-failure-classification");
  const scopedRows = (table: string) =>
    dbState.rows(table).filter(dbState.matchesScope);
  const isPendingNow = (event: Row) => {
    const status = String(event.status ?? "");
    const syncStatus = String(event.sync_status ?? "");
    const pending = status === "PENDING" || syncStatus === "pending_sync";
    const failed = status === "FAILED" || syncStatus === "failed";
    if (pending) return true;
    if (!failed) return false;
    if (!event.next_retry_at) return true;
    return new Date(String(event.next_retry_at)).getTime() <= Date.now();
  };

  const dexieDB = {
    open: vi.fn(async () => undefined),
    table: vi.fn((name: string) => dbState.tableInstances[name]),
    transaction: vi.fn(
      async (_mode: string, _tables: unknown, callback: () => Promise<void>) => {
        const snapshot = dbState.clone(dbState.tables);
        try {
          await callback();
        } catch (error) {
          dbState.setTables(snapshot);
          throw error;
        }
      },
    ),
    ...dbState.tableInstances,
  };

  const offlineDB = {
    init: vi.fn(async () => undefined),
    getAll: vi.fn(async (table: string) => dbState.clone(scopedRows(table))),
    getPendingEvents: vi.fn(async () =>
      dbState.clone(
        scopedRows("sync_outbox")
          .filter(isPendingNow)
          .sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0)),
      ),
    ),
    getPendingCount: vi.fn(async () =>
      scopedRows("sync_outbox").filter((event) =>
        ["PENDING", "FAILED", "CONFLICT"].includes(String(event.status)),
      ).length,
    ),
    updatePendingEventStatus: vi.fn(
      async (
        clientEventIds: string[],
        status: Parameters<typeof nextTransientFailureCount>[1],
        errorMessage?: string,
        options?: { deferMs?: number },
      ) => {
        const idSet = new Set(clientEventIds);
        const stampedAt = "2026-06-06T11:00:00.000Z";
        const deferMs = options?.deferMs ?? 0;
        for (const event of dbState.rows("sync_outbox")) {
          if (!idSet.has(String(event.clientEventId)) || !dbState.matchesScope(event)) {
            continue;
          }
          const retryCount =
            status === "FAILED"
              ? Number(event.retry_count ?? 0) + 1
              : Number(event.retry_count ?? 0);
          event.transient_failures = nextTransientFailureCount(event, status, deferMs);
          event.status = status;
          event.sync_status =
            status === "SYNCING"
              ? "syncing"
              : status === "SYNCED"
                ? "synced"
                : status === "FAILED"
                  ? "failed"
                  : status === "CONFLICT"
                    ? "conflict"
                    : status === "PENDING"
                      ? "pending_sync"
                      : event.sync_status;
          event.retry_count = retryCount;
          event.attempts = retryCount;
          event.error_message = status === "SYNCED" ? null : (errorMessage ?? null);
          event.last_error = status === "SYNCED" ? null : (errorMessage ?? null);
          event.last_attempt_at = stampedAt;
          event.next_retry_at =
            status === "FAILED"
              ? "2026-06-06T10:59:00.000Z"
              // A transient failure defers the row without marking it FAILED, so
              // the double has to model that or it cannot tell the two apart.
              // Stamped from last_attempt_at, so a test reads the wait off the
              // row. The double does not make the row sit it out: getPendingEvents
              // above hands a PENDING row back at once, so a test can replay a
              // long outage without sleeping through it.
              : deferMs > 0
                ? new Date(Date.parse(stampedAt) + deferMs).toISOString()
                : null;
        }
      },
    ),
  };

  return {
    dexieDB,
    offlineDB,
    MAX_AUTOMATIC_RETRY_ATTEMPTS: 12,
    assertCurrentOfflineScope: (scope: { tenant_id: string; store_id: string }) => {
      if (scope.tenant_id !== dbState.scope.tenant_id || scope.store_id !== dbState.scope.store_id) throw new Error("different shop");
    },
    rowMatchesCurrentScope: (row: Row) => dbState.matchesScope(row),
    filterRowsForCurrentScope: <T extends Row>(rows: T[]) =>
      rows.filter((row) => dbState.matchesScope(row)),
  };
});

vi.mock("@/features/core/sync/api", () => ({
  syncPush: syncPushMock,
  syncPull: syncPullMock,
  acknowledgeSyncSequence: vi.fn(async () => ({ acknowledgement: { accepted: true } })),
  getSyncStatus: getSyncStatusMock,
  requestSyncRetry: requestSyncRetryMock,
}));

vi.mock("@/features/core/subscription/access", () => ({
  getCurrentSubscriptionSnapshot: vi.fn(async () => ({ cloudSyncAllowed: true })),
}));

vi.mock("@/lib/offline/instant-cache", () => ({
  emitLocalDataChanged: vi.fn(),
  writeInstantCache: vi.fn(),
  pruneRecentRows: vi.fn((rows: unknown[]) => rows),
}));

import { syncPush } from "@/features/core/sync/api";
import { ApiClientError } from "@/lib/api/http";
import {
  pullServerChanges,
  pushPendingOutboxOperations,
  retryFailedSyncOperations,
  runSyncCycle,
} from "@/features/core/sync/engine";
import {
  clearRetryBackoffAfterReconnect,
  repairResolvedSyncStatusNoise,
} from "@/features/core/sync/sync-status-repair";

const mockedSyncPush = vi.mocked(syncPushMock);

function scopedRows(table: string) {
  return dbState.rows(table).filter(dbState.matchesScope);
}

function outboxRow(clientEventId = "op_product_1") {
  return scopedRows("sync_outbox").find((row) => row.clientEventId === clientEventId);
}

/** How long the outbox parked a row, read off the row as it was stored. */
function waitOf(row: Row | undefined): number | null {
  if (!row?.next_retry_at) return null;
  return Date.parse(String(row.next_retry_at)) - Date.parse(String(row.last_attempt_at));
}

function serverUnavailable() {
  return Object.assign(new Error("Service unavailable"), { status: 503 });
}

function seedOutbox(overrides: Partial<Row> = {}) {
  const event: Row = {
    op_id: "op_product_1",
    clientEventId: "op_product_1",
    idempotency_key: "idem-product-1",
    type: "UPDATE_PRODUCT",
    operation_type: "UPDATE_PRODUCT",
    entity_type: "product",
    entity_id: "product_1",
    tenant_id: dbState.scope.tenant_id,
    store_id: dbState.scope.store_id,
    device_id: dbState.scope.device_id,
    payload: { id: "product_1", name: "Sugar" },
    client_created_at: "2026-06-06T10:55:00.000Z",
    status: "PENDING",
    sync_status: "pending_sync",
    retry_count: 0,
    attempts: 0,
    createdAt: 1,
    next_retry_at: null,
    ...overrides,
  };
  dbState.putInto("sync_outbox", event);
  return event;
}

function successResult(event: Row, serverId = "server_product_1") {
  return {
    clientEventId: event.clientEventId,
    eventId: event.clientEventId,
    op_id: event.op_id,
    idempotency_key: event.idempotency_key,
    success: true,
    status: "synced",
    entity_type: "product",
    localProductId: event.entity_id,
    productId: serverId,
    entity: {
      id: serverId,
      local_id: event.entity_id,
      name: "Sugar synced",
      defaultPricePerRateUnit: 50,
      tenant_id: dbState.scope.tenant_id,
      store_id: dbState.scope.store_id,
      sync_status: "synced",
    },
  };
}

/** One event's failure inside a 200 push, shaped like the backend's buildSyncResult. */
function eventFailureResult(event: Row, code: string, retryable: boolean, error: string) {
  return {
    clientEventId: event.clientEventId,
    eventId: event.clientEventId,
    type: event.operation_type,
    status: "failed",
    success: false,
    serverId: null,
    error,
    code,
    result: { code, retryable },
  };
}

function billSuccessResult(event: Row, serverId = "server_bill_1") {
  return {
    clientEventId: event.clientEventId,
    eventId: event.clientEventId,
    op_id: event.op_id,
    idempotency_key: event.idempotency_key,
    success: true,
    status: "synced",
    entity_type: "bill",
    localBillId: event.entity_id,
    serverBillId: serverId,
    billId: serverId,
    bill: {
      id: serverId,
      local_id: event.entity_id,
      server_id: serverId,
      billNo: "B-UDHAR-1",
      grandTotal: 450,
      creditAmount: 450,
      paidAmount: 0,
      payments: [],
      billItems: [],
      tenant_id: dbState.scope.tenant_id,
      store_id: dbState.scope.store_id,
      sync_status: "synced",
    },
  };
}

describe("sync engine reliability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("navigator", { onLine: true });
    dbState.reset();
    getSyncStatusMock.mockResolvedValue({ allowed: true });
    syncPullMock.mockResolvedValue({ changes: [], cursor: "cursor_empty" });
    requestSyncRetryMock.mockResolvedValue({ queued: true });
  });

  it("push sends idempotency_key", async () => {
    const event = seedOutbox();
    mockedSyncPush.mockResolvedValueOnce({ results: [successResult(event)] });

    await pushPendingOutboxOperations();

    expect(syncPush).toHaveBeenCalledTimes(1);
    const request = mockedSyncPush.mock.calls[0][0] as {
      operations: Array<Record<string, unknown>>;
      events: Array<Record<string, unknown>>;
    };
    expect(request.operations).toEqual([
      expect.objectContaining({
        op_id: "op_product_1",
        idempotency_key: "idem-product-1",
        tenant_id: dbState.scope.tenant_id,
        store_id: dbState.scope.store_id,
      }),
    ]);
    expect(request.events[0]?.idempotency_key).toBe("idem-product-1");
  });

  it("keeps a network-failed operation queued and retryable, not deleted and not penalised", async () => {
    seedOutbox();
    mockedSyncPush.mockRejectedValueOnce(new Error("network down"));

    const result = await pushPendingOutboxOperations();

    // This used to assert FAILED with retry_count 1. It no longer does, and the
    // change is the point: retry_count only rises on FAILED, and twelve of those
    // retire an operation from automatic sync for good. A dropped connection is
    // not the operation's fault, so a shop on patchy wifi could otherwise strand
    // a morning of sales in about a dozen blips. The row stays PENDING — still
    // queued, still retried, no attempt spent — and is reported as skipped rather
    // than failed so a wifi blip does not light the "needs review" banner.
    expect(result).toEqual(expect.objectContaining({ pushed: 0, failed: 0, skipped: 1 }));
    expect(scopedRows("sync_outbox")).toHaveLength(1);
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({
        clientEventId: "op_product_1",
        status: "PENDING",
        sync_status: "pending_sync",
        retry_count: 0,
        idempotency_key: "idem-product-1",
      }),
    );
    // Deferred rather than hammered: a server that is 500ing should not be hit
    // again on the very next cycle.
    expect(scopedRows("sync_outbox")[0].next_retry_at).toBeTruthy();
  });

  it("still parks an operation the server actually refused", async () => {
    // The other half of the contract: a definite verdict (a 4xx) means retrying
    // the same bytes can never succeed, so it must stop and wait for a human
    // instead of burning twelve attempts against an endpoint saying no.
    seedOutbox();
    mockedSyncPush.mockRejectedValueOnce(
      Object.assign(new Error("Validation failed"), { status: 400 }),
    );

    const result = await pushPendingOutboxOperations();

    expect(result).toEqual(expect.objectContaining({ pushed: 0, failed: 1 }));
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({ status: "FAILED", sync_status: "failed", retry_count: 1 }),
    );
  });

  it("keeps an event the server failed to judge queued, even though the batch returned 200", async () => {
    // The batch-level rule, one event at a time. A PostgreSQL write conflict that
    // outlasted serializableTransaction's retries comes back as SERVER_ERROR with
    // `retryable: true` inside an otherwise successful push. As FAILED it spent an
    // attempt, and a dozen of those on a busy shop retired the sale for good.
    const event = seedOutbox();
    mockedSyncPush.mockResolvedValueOnce({
      results: [
        eventFailureResult(
          event,
          "SERVER_ERROR",
          true,
          "Transaction failed due to a write conflict or a deadlock. Please retry your transaction",
        ),
      ],
    });

    const result = await pushPendingOutboxOperations();

    // Skipped, not failed: nothing was rejected, so no "needs review" banner.
    expect(result).toEqual({ pushed: 0, failed: 0, conflicts: 0, skipped: 1 });
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({
        status: "PENDING",
        sync_status: "pending_sync",
        retry_count: 0,
        attempts: 0,
        idempotency_key: "idem-product-1",
        // Kept, so Sync Status can say why the row is waiting.
        error_message: "Transaction failed due to a write conflict or a deadlock. Please retry your transaction",
      }),
    );
    // Deferred rather than resent on the very next cycle.
    expect(scopedRows("sync_outbox")[0].next_retry_at).toBeTruthy();
  });

  it("never retires an event however many times the server fails to judge it", async () => {
    // MAX_AUTOMATIC_RETRY_ATTEMPTS is 12. Go past it: an event the server keeps
    // answering "already being processed" must still be queued afterwards.
    const event = seedOutbox();
    for (let attempt = 0; attempt < 15; attempt += 1) {
      mockedSyncPush.mockResolvedValueOnce({
        results: [
          eventFailureResult(event, "SYNC_EVENT_IN_PROGRESS", true, "This sync event is already being processed. Retry later."),
        ],
      });
      await pushPendingOutboxOperations();
    }

    expect(syncPush).toHaveBeenCalledTimes(15);
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({ status: "PENDING", sync_status: "pending_sync", retry_count: 0 }),
    );

    // And when the server does answer, the same row lands.
    mockedSyncPush.mockResolvedValueOnce({ results: [successResult(event)] });
    const landed = await pushPendingOutboxOperations();
    expect(landed).toEqual(expect.objectContaining({ pushed: 1, failed: 0 }));
    expect(scopedRows("sync_outbox")[0]).toEqual(expect.objectContaining({ status: "SYNCED" }));
  });

  it("still parks a per-event refusal the server marked not retryable", async () => {
    // The other half, per event: a missing owner PIN is a verdict. It must stay on
    // the FAILED path and spend its attempt, not loop forever as PENDING.
    const event = seedOutbox();
    mockedSyncPush.mockResolvedValueOnce({
      results: [eventFailureResult(event, "PERMISSION_DENIED", false, "Owner PIN required")],
    });

    const result = await pushPendingOutboxOperations();

    expect(result).toEqual(expect.objectContaining({ pushed: 0, failed: 1, skipped: 0 }));
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({
        status: "FAILED",
        sync_status: "failed",
        retry_count: 1,
        error_message: "Owner PIN required",
      }),
    );
  });

  it("settles each event in a mixed batch on its own terms", async () => {
    const landed = seedOutbox();
    const waiting = seedOutbox({
      op_id: "op_product_2",
      clientEventId: "op_product_2",
      idempotency_key: "idem-product-2",
      entity_id: "product_2",
      payload: { id: "product_2", name: "Salt" },
      createdAt: 2,
    });
    const refused = seedOutbox({
      op_id: "op_product_3",
      clientEventId: "op_product_3",
      idempotency_key: "idem-product-3",
      entity_id: "product_3",
      payload: { id: "product_3", name: "Tea" },
      createdAt: 3,
    });
    mockedSyncPush.mockResolvedValueOnce({
      results: [
        successResult(landed),
        eventFailureResult(waiting, "SYNC_DEPENDENCY_PENDING", true, "Server id not available yet for local customer id"),
        eventFailureResult(refused, "PERMISSION_DENIED", false, "Owner PIN required"),
      ],
    });

    const result = await pushPendingOutboxOperations();

    expect(result).toEqual({ pushed: 1, failed: 1, conflicts: 0, skipped: 1 });
    const byId = new Map(scopedRows("sync_outbox").map((row) => [row.clientEventId, row]));
    expect(byId.get("op_product_1")).toEqual(expect.objectContaining({ status: "SYNCED" }));
    expect(byId.get("op_product_2")).toEqual(
      expect.objectContaining({ status: "PENDING", sync_status: "pending_sync", retry_count: 0 }),
    );
    expect(byId.get("op_product_2")?.next_retry_at).toBeTruthy();
    expect(byId.get("op_product_3")).toEqual(
      expect.objectContaining({ status: "FAILED", sync_status: "failed", retry_count: 1 }),
    );
  });

  it("waits longer each time the server fails a whole push, instead of re-sending every tick", async () => {
    // A server outage, and a row the server has never refused. Its retry_count is
    // 0 and — correctly — stays 0, which is why sizing the wait from it pinned the
    // wait at 1s: the till re-sent on every 2.5s scheduler tick until the outage
    // ended.
    seedOutbox();
    const waits: Array<number | null> = [];
    for (let failure = 0; failure < 7; failure += 1) {
      mockedSyncPush.mockRejectedValueOnce(serverUnavailable());
      await pushPendingOutboxOperations();
      waits.push(waitOf(outboxRow()));
    }

    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect(outboxRow()).toEqual(
      expect.objectContaining({
        status: "PENDING",
        sync_status: "pending_sync",
        retry_count: 0,
        attempts: 0,
        transient_failures: 7,
      }),
    );
  });

  it("waits longer each time the server fails the same event inside a 200 push", async () => {
    // The per-event path had the same flaw: one event the server keeps answering
    // SERVER_ERROR was re-sent every tick, forever, with no attempt ever spent.
    const event = seedOutbox();
    const waits: Array<number | null> = [];
    for (let failure = 0; failure < 7; failure += 1) {
      mockedSyncPush.mockResolvedValueOnce({
        results: [eventFailureResult(event, "SERVER_ERROR", true, "Service unavailable")],
      });
      await pushPendingOutboxOperations();
      waits.push(waitOf(outboxRow()));
    }

    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect(outboxRow()).toEqual(
      expect.objectContaining({ status: "PENDING", retry_count: 0, attempts: 0, transient_failures: 7 }),
    );
  });

  it("lets a sale rung up mid-outage join the backoff instead of resetting it", async () => {
    // Sized by the longest-failing row in the batch. A fresh row would otherwise
    // drag the whole batch back to 1s every time the shop made a sale.
    seedOutbox({ transient_failures: 4 });
    seedOutbox({
      op_id: "op_product_2",
      clientEventId: "op_product_2",
      idempotency_key: "idem-product-2",
      entity_id: "product_2",
      payload: { id: "product_2", name: "Salt" },
      createdAt: 2,
    });
    mockedSyncPush.mockRejectedValueOnce(serverUnavailable());

    await pushPendingOutboxOperations();

    expect(waitOf(outboxRow("op_product_1"))).toBe(16_000);
    expect(waitOf(outboxRow("op_product_2"))).toBe(16_000);
    // Each row still keeps its own streak.
    expect(outboxRow("op_product_1")?.transient_failures).toBe(5);
    expect(outboxRow("op_product_2")?.transient_failures).toBe(1);
  });

  it("ends the streak on a verdict, so the next outage starts again at one second", async () => {
    const event = seedOutbox({ transient_failures: 5 });

    // The server finally answers, and refuses it.
    mockedSyncPush.mockResolvedValueOnce({
      results: [eventFailureResult(event, "PERMISSION_DENIED", false, "Owner PIN required")],
    });
    await pushPendingOutboxOperations();
    expect(outboxRow()).toEqual(
      expect.objectContaining({ status: "FAILED", retry_count: 1, transient_failures: 0 }),
    );

    // Its ordinary retry meets a fresh outage: a first transient failure, not a
    // sixth, and still no attempt spent on it.
    mockedSyncPush.mockRejectedValueOnce(serverUnavailable());
    await pushPendingOutboxOperations();
    expect(outboxRow()).toEqual(
      expect.objectContaining({ status: "PENDING", retry_count: 1, transient_failures: 1 }),
    );
    expect(waitOf(outboxRow())).toBe(1_000);

    // And landing clears it.
    mockedSyncPush.mockResolvedValueOnce({ results: [successResult(event)] });
    await pushPendingOutboxOperations();
    expect(outboxRow()).toEqual(expect.objectContaining({ status: "SYNCED", transient_failures: 0 }));
  });

  it("starts the backoff over when a person presses Retry", async () => {
    // Six failures in, with half a minute still to wait. Retry outranks the wait,
    // and if the server still cannot answer, the backoff begins again at 1s.
    seedOutbox({
      transient_failures: 6,
      error_message: "Service unavailable",
      next_retry_at: new Date(Date.now() + 30_000).toISOString(),
    });
    mockedSyncPush.mockRejectedValueOnce(serverUnavailable());

    await retryFailedSyncOperations(["op_product_1"]);

    expect(mockedSyncPush).toHaveBeenCalledTimes(1);
    expect(outboxRow()).toEqual(
      expect.objectContaining({ status: "PENDING", retry_count: 0, transient_failures: 1 }),
    );
    expect(waitOf(outboxRow())).toBe(1_000);
  });

  it("lifts a transient wait when the backend comes back, but keeps the streak", async () => {
    const later = new Date(Date.now() + 30_000).toISOString();
    seedOutbox({ transient_failures: 5, next_retry_at: later });
    seedOutbox({
      op_id: "op_product_failed",
      clientEventId: "op_product_failed",
      entity_id: "product_failed",
      status: "FAILED",
      sync_status: "failed",
      retry_count: 3,
      attempts: 3,
      next_retry_at: later,
      createdAt: 2,
    });
    seedOutbox({
      op_id: "op_product_retired",
      clientEventId: "op_product_retired",
      entity_id: "product_retired",
      status: "FAILED",
      sync_status: "failed",
      retry_count: 12,
      attempts: 12,
      next_retry_at: later,
      createdAt: 3,
    });

    const cleared = await clearRetryBackoffAfterReconnect();

    expect(cleared).toBe(2);
    // The outage the wait was sitting out is over. The count survives so that, if
    // the retry gets no verdict either, a backend flapping in and out of reach
    // does not restart the ramp at one second each time it answers.
    expect(outboxRow()).toEqual(
      expect.objectContaining({ status: "PENDING", next_retry_at: null, retry_count: 0, transient_failures: 5 }),
    );
    expect(outboxRow("op_product_failed")).toEqual(
      expect.objectContaining({ status: "FAILED", next_retry_at: null, retry_count: 3 }),
    );
    // A retired row stays retired.
    expect(outboxRow("op_product_retired")?.next_retry_at).toBe(later);
  });

  it("never sends the rejected reversal again when the operator presses Retry", async () => {
    const failed = seedOutbox({
      status: "FAILED", sync_status: "failed", awaits_person: true, reversal_rolled_back: true,
      operation_type: "REVERSE_PAYMENT", entity_type: "payment", error_message: "Wrong owner PIN",
    });
    const result = await retryFailedSyncOperations([String(failed.clientEventId)]);
    expect(mockedSyncPush).not.toHaveBeenCalled();
    expect(result).toMatchObject({ failed: 1, pushed: 0 });
    expect(outboxRow()).toMatchObject({ status: "FAILED", reversal_rolled_back: true });
  });

  it("retry reuses the same idempotency_key", async () => {
    const failed = seedOutbox({
      status: "FAILED",
      sync_status: "failed",
      retry_count: 1,
      attempts: 1,
      last_error: "network down",
      next_retry_at: "2026-06-06T10:59:00.000Z",
    });
    mockedSyncPush.mockResolvedValueOnce({ results: [successResult(failed)] });

    await retryFailedSyncOperations([String(failed.clientEventId)]);

    const request = mockedSyncPush.mock.calls[0][0] as {
      operations: Array<Record<string, unknown>>;
    };
    expect(request.operations[0]).toEqual(
      expect.objectContaining({
        clientEventId: failed.clientEventId,
        idempotency_key: "idem-product-1",
        retry_count: 1,
      }),
    );
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({ status: "SYNCED", idempotency_key: "idem-product-1" }),
    );
  });

  it("retry requeues conflict operations after a backend validation fix", async () => {
    const conflict = seedOutbox({
      status: "CONFLICT",
      sync_status: "conflict",
      retry_count: 1,
      attempts: 1,
      error_message: "At least one payment required",
      next_retry_at: null,
    });
    mockedSyncPush.mockResolvedValueOnce({ results: [successResult(conflict)] });

    await retryFailedSyncOperations();

    const request = mockedSyncPush.mock.calls[0][0] as {
      operations: Array<Record<string, unknown>>;
    };
    expect(request.operations[0]).toEqual(
      expect.objectContaining({
        clientEventId: conflict.clientEventId,
        idempotency_key: "idem-product-1",
      }),
    );
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({
        status: "SYNCED",
        sync_status: "synced",
        idempotency_key: "idem-product-1",
      }),
    );
  });

  it("reconciles a protected stored bill replay without resending its terminal event id", async () => {
    const conflict = seedOutbox({
      type: "CREATE_BILL",
      operation_type: "CREATE_BILL",
      entity_type: "bill",
      entity_id: "bill_local_recovered",
      payload: {
        clientBillId: "bill_local_recovered",
        localBillId: "bill_local_recovered",
        items: [{ productId: "dish-1", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 180 }],
        payments: [{ mode: "cash", amount: 180 }],
      },
      status: "CONFLICT",
      sync_status: "conflict",
      error_message: "Include every guest order line before settling the table.",
    });
    dbState.putInto("bills", {
      id: "bill_local_recovered",
      local_id: "bill_local_recovered",
      total: 180,
      tenant_id: dbState.scope.tenant_id,
      store_id: dbState.scope.store_id,
      sync_status: "conflict",
      isSynced: false,
    });
    requestSyncRetryMock.mockResolvedValueOnce({
      recovery: {
        requested: 1,
        replayed: 1,
        alreadyRecovered: 0,
        failed: 0,
        skipped: 0,
        results: [{
          sourceEventId: conflict.op_id,
          recoveryEventId: `${conflict.op_id}:recovery:2`,
          status: "replayed",
          code: "RECOVERED",
          replay: {
            eventId: `${conflict.op_id}:recovery:2`,
            status: "synced",
            success: true,
            entity_type: "bill",
            local_id: "bill_local_recovered",
            server_id: "bill_server_recovered",
            result: { localBillId: "bill_local_recovered", bill: { id: "bill_server_recovered", total: 180 } },
          },
        }],
      },
    });

    const result = await retryFailedSyncOperations(undefined, [String(conflict.op_id)]);

    expect(result.storedConflictRecovery).toEqual(expect.objectContaining({ requested: 1, recovered: 1, failed: 0, skipped: 0 }));
    expect(mockedSyncPush).not.toHaveBeenCalled();
    expect(scopedRows("sync_outbox")[0]).toEqual(expect.objectContaining({ status: "SYNCED", sync_status: "synced" }));
  });

  it("keeps a stored bill conflict parked when the server says it is not recoverable", async () => {
    const conflict = seedOutbox({
      type: "CREATE_BILL",
      operation_type: "CREATE_BILL",
      entity_type: "bill",
      status: "CONFLICT",
      sync_status: "conflict",
      error_message: "Include every guest order line before settling the table.",
    });
    requestSyncRetryMock.mockResolvedValueOnce({
      recovery: {
        requested: 1,
        replayed: 0,
        alreadyRecovered: 0,
        failed: 0,
        skipped: 1,
        results: [{ sourceEventId: conflict.op_id, status: "skipped", code: "EVENT_SHAPE_NOT_SUPPORTED" }],
      },
    });

    const result = await retryFailedSyncOperations(undefined, [String(conflict.op_id)]);

    expect(result.storedConflictRecovery).toEqual(expect.objectContaining({ requested: 1, recovered: 0, skipped: 1 }));
    expect(mockedSyncPush).not.toHaveBeenCalled();
    expect(scopedRows("sync_outbox")[0]).toEqual(expect.objectContaining({ status: "CONFLICT", sync_status: "conflict" }));
  });

  it("force sync auto-recovers old udhar payment validation conflicts", async () => {
    dbState.putInto("bills", {
      id: "bill_udhar_conflict",
      local_id: "bill_udhar_conflict",
      billNo: "PENDING-UDHAR",
      grandTotal: 450,
      creditAmount: 450,
      tenant_id: dbState.scope.tenant_id,
      store_id: dbState.scope.store_id,
      sync_status: "conflict",
    });
    dbState.putInto("id_mappings", {
      local_id: "customer_udhar_1",
      server_id: "server_customer_udhar_1",
      entity_type: "customer",
      tenant_id: dbState.scope.tenant_id,
      store_id: dbState.scope.store_id,
    });
    const conflict = seedOutbox({
      op_id: "op_bill_udhar_conflict",
      clientEventId: "op_bill_udhar_conflict",
      idempotency_key: "idem-bill-udhar-conflict",
      type: "CREATE_BILL",
      operation_type: "CREATE_BILL",
      entity_type: "bill",
      entity_id: "bill_udhar_conflict",
      payload: {
        id: "bill_udhar_conflict",
        localBillId: "bill_udhar_conflict",
        billType: "sale",
        customerId: "customer_udhar_1",
        customerName: "Khushdeep",
        items: [{ name: "Sugar", quantity: 1, enteredUnit: "kg", ratePerRateUnit: 450, gstRate: 0 }],
        payments: [],
        creditAmount: 450,
        grandTotal: 450,
      },
      status: "CONFLICT",
      sync_status: "conflict",
      retry_count: 1,
      attempts: 1,
      error_message: "At least one payment required",
      next_retry_at: null,
    });
    dbState.putInto("sync_conflicts", {
      id: "conflict_bill_udhar_conflict_op_bill_udhar_conflict",
      entity_type: "bill",
      entity_id: "bill_udhar_conflict",
      sourceId: "op_bill_udhar_conflict",
      tenant_id: dbState.scope.tenant_id,
      store_id: dbState.scope.store_id,
      sync_status: "conflict",
      resolution: "unresolved",
      local_snapshot: conflict.payload,
      server_snapshot: { error: "At least one payment required" },
    });
    mockedSyncPush.mockResolvedValueOnce({ results: [billSuccessResult(conflict)] });

    const result = await runSyncCycle();

    expect(result).toEqual(expect.objectContaining({ pushed: 1, failed: 0, conflicts: 0, pending: 0 }));
    const request = mockedSyncPush.mock.calls[0][0] as {
      operations: Array<Record<string, unknown>>;
    };
    expect(request.operations[0]).toEqual(
      expect.objectContaining({
        clientEventId: "op_bill_udhar_conflict",
        idempotency_key: "idem-bill-udhar-conflict",
        payload: expect.objectContaining({
          creditAmount: 450,
          payments: [],
        }),
      }),
    );
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({ status: "SYNCED", sync_status: "synced" }),
    );
    expect(scopedRows("sync_conflicts")[0]).toEqual(
      expect.objectContaining({ resolution: "auto_resolved", sync_status: "synced" }),
    );
  });

  it("force sync requeues recoverable purchase validation conflicts with cleaned payloads", async () => {
    const conflict = seedOutbox({
      op_id: "op_stock_purchase_conflict",
      clientEventId: "op_stock_purchase_conflict",
      idempotency_key: "idem-stock-purchase-conflict",
      type: "STOCK_PURCHASE",
      operation_type: "STOCK_PURCHASE",
      entity_type: "inventory_movement",
      entity_id: "stock_purchase_conflict",
      payload: {
        movementId: "stock_purchase_conflict",
        localMovementId: "stock_purchase_conflict",
        productId: "server_product_1",
        quantity: 1,
        enteredUnit: "kg",
        supplierName: "sugar",
        billAmount: 336,
        purchasePaymentStatus: "partial",
        purchasePaidAmount: 336,
        purchaseDueDate: "not-a-date",
      },
      status: "CONFLICT",
      sync_status: "conflict",
      retry_count: 1,
      attempts: 1,
      error_message: `[{"validation":"regex","code":"invalid_string","message":"Purchase due date must be YYYY-MM-DD","path":["purchaseDueDate"]},{"code":"custom","path":["purchasePaidAmount"],"message":"Partial purchase paid amount must be less than bill amount"}]`,
      next_retry_at: null,
    });
    dbState.putInto("sync_conflicts", {
      id: "conflict_inventory_movement_stock_purchase_conflict_op_stock_purchase_conflict",
      entity_type: "inventory_movement",
      entity_id: "stock_purchase_conflict",
      sourceId: "op_stock_purchase_conflict",
      tenant_id: dbState.scope.tenant_id,
      store_id: dbState.scope.store_id,
      sync_status: "conflict",
      resolution: "unresolved",
      local_snapshot: conflict.payload,
      server_snapshot: { error: "Purchase due date must be YYYY-MM-DD" },
    });
    mockedSyncPush.mockResolvedValueOnce({
      results: [{
        clientEventId: "op_stock_purchase_conflict",
        eventId: "op_stock_purchase_conflict",
        op_id: "op_stock_purchase_conflict",
        idempotency_key: "idem-stock-purchase-conflict",
        success: true,
        status: "synced",
        entity_type: "inventory_movement",
        stockLedgerId: "server_stock_purchase_conflict",
        localMovementId: "stock_purchase_conflict",
        purchaseHistoryId: "server_purchase_conflict",
      }],
    });

    const result = await runSyncCycle();

    expect(result).toEqual(expect.objectContaining({ pushed: 1, failed: 0, conflicts: 0, pending: 0 }));
    const request = mockedSyncPush.mock.calls[0][0] as {
      operations: Array<{ payload: Record<string, unknown> }>;
    };
    expect(request.operations[0]?.payload).toEqual(expect.objectContaining({
      purchasePaymentStatus: "paid",
      purchasePaidAmount: 336,
      purchaseDueAmount: 0,
    }));
    expect(request.operations[0]?.payload.purchaseDueDate).toBeUndefined();
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({ status: "SYNCED", sync_status: "synced" }),
    );
    expect(scopedRows("sync_conflicts")[0]).toEqual(
      expect.objectContaining({ resolution: "auto_resolved", sync_status: "synced" }),
    );
  });

  it("pull merges server changes", async () => {
    syncPullMock.mockResolvedValueOnce({
      changes: [
        {
          entity_type: "product",
          entity: {
            id: "server_product_pull_1",
            name: "Pulled Tea",
            category: "Grocery",
            defaultPricePerRateUnit: 80,
            tenant_id: dbState.scope.tenant_id,
            store_id: dbState.scope.store_id,
            version: 5,
          },
        },
      ],
      cursor: "cursor_5",
    });

    const result = await pullServerChanges();

    expect(result).toEqual(expect.objectContaining({ pulled: 1, conflicts: 0, cursor: "cursor_5" }));
    expect(scopedRows("products")).toEqual([
      expect.objectContaining({
        id: "server_product_pull_1",
        server_id: "server_product_pull_1",
        name: "Pulled Tea",
        sync_status: "synced",
        tenant_id: dbState.scope.tenant_id,
        store_id: dbState.scope.store_id,
      }),
    ]);
    expect(scopedRows("sync_cursor")).toContainEqual(
      expect.objectContaining({ id: "global", cursor: "cursor_5" }),
    );
  });

  it("local unsynced changes are preserved and conflicts are stored in sync_conflicts", async () => {
    dbState.putInto("products", {
      id: "server_product_conflict_1",
      server_id: "server_product_conflict_1",
      name: "Local unsynced Sugar",
      defaultPricePerRateUnit: 52,
      tenant_id: dbState.scope.tenant_id,
      store_id: dbState.scope.store_id,
      sync_status: "pending_sync",
      updated_at: "2026-06-06T10:50:00.000Z",
    });
    syncPullMock.mockResolvedValueOnce({
      changes: [
        {
          entity_type: "product",
          change_id: "change_server_product_conflict_1",
          entity: {
            id: "server_product_conflict_1",
            name: "Server Sugar",
            defaultPricePerRateUnit: 60,
            tenant_id: dbState.scope.tenant_id,
            store_id: dbState.scope.store_id,
            version: 6,
          },
        },
      ],
      cursor: "cursor_conflict",
    });

    const result = await pullServerChanges();

    expect(result).toEqual(expect.objectContaining({ pulled: 0, conflicts: 1 }));
    expect(scopedRows("products")[0]).toEqual(
      expect.objectContaining({
        id: "server_product_conflict_1",
        name: "Local unsynced Sugar",
        defaultPricePerRateUnit: 52,
        sync_status: "conflict",
      }),
    );
    expect(scopedRows("sync_conflicts")).toEqual([
      expect.objectContaining({
        entity_type: "product",
        entity_id: "server_product_conflict_1",
        resolution: "unresolved",
        local_snapshot: expect.objectContaining({ name: "Local unsynced Sugar" }),
        server_snapshot: expect.objectContaining({ name: "Server Sugar" }),
      }),
    ]);
  });

  it("coalesces repeated server changes against one local revision into one conflict", async () => {
    const localUpdatedAt = "2026-06-06T10:50:00.000Z";
    dbState.putInto("products", {
      id: "server_product_conflict_repeat",
      server_id: "server_product_conflict_repeat",
      name: "Local Tea",
      tenant_id: dbState.scope.tenant_id,
      store_id: dbState.scope.store_id,
      sync_status: "pending_sync",
      updated_at: localUpdatedAt,
    });
    syncPullMock
      .mockResolvedValueOnce({
        changes: [{
          entity_type: "product",
          change_id: "server_change_1",
          entity: { id: "server_product_conflict_repeat", name: "Cloud Tea v1" },
        }],
        cursor: "cursor_repeat_1",
      })
      .mockResolvedValueOnce({
        changes: [{
          entity_type: "product",
          change_id: "server_change_2",
          entity: { id: "server_product_conflict_repeat", name: "Cloud Tea v2" },
        }],
        cursor: "cursor_repeat_2",
      });

    await pullServerChanges();
    await pullServerChanges();

    expect(scopedRows("products")[0]).toEqual(expect.objectContaining({
      sync_status: "conflict",
      updated_at: localUpdatedAt,
    }));
    expect(scopedRows("sync_conflicts")).toHaveLength(1);
    expect(scopedRows("sync_conflicts")[0]).toEqual(expect.objectContaining({
      entity_id: "server_product_conflict_repeat",
      source_event_id: "server_change_2",
      server_snapshot: expect.objectContaining({ name: "Cloud Tea v2" }),
    }));
  });

  it("sync resumes after reload from persisted pending outbox", async () => {
    const persisted = seedOutbox({
      op_id: "op_after_reload",
      clientEventId: "op_after_reload",
      idempotency_key: "idem-after-reload",
      entity_id: "product_after_reload",
      payload: { id: "product_after_reload", name: "Reloaded" },
      createdAt: 99,
    });
    mockedSyncPush.mockResolvedValueOnce({
      results: [successResult(persisted, "server_product_after_reload")],
    });

    const result = await runSyncCycle();

    expect(result).toEqual(expect.objectContaining({ pushed: 1, failed: 0 }));
    expect(mockedSyncPush).toHaveBeenCalledTimes(1);
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({
        clientEventId: "op_after_reload",
        status: "SYNCED",
        idempotency_key: "idem-after-reload",
      }),
    );
  });

  it("immediately recovers a SYNCING row abandoned by a previous document", async () => {
    seedOutbox({
      status: "SYNCING",
      sync_status: "syncing",
      // Deliberately fresh: the ordinary two-minute stale sweep must not be what
      // makes this pass. Owning the cross-tab lock proves the old document is gone.
      last_attempt_at: new Date().toISOString(),
    });

    const repaired = await repairResolvedSyncStatusNoise({
      recoverAbandonedSyncing: true,
    });

    expect(repaired).toBeGreaterThan(0);
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({
        status: "PENDING",
        sync_status: "pending_sync",
        error_message: null,
        next_retry_at: null,
      }),
    );
  });

  it("stops scheduled sync quietly when the backend reports an auth failure", async () => {
    seedOutbox();
    getSyncStatusMock.mockRejectedValueOnce(
      new ApiClientError("Authentication required", 401, { code: "AUTH_REQUIRED" }),
    );

    const result = await runSyncCycle();

    expect(result).toEqual(expect.objectContaining({ pushed: 0, pulled: 0, failed: 0, pending: 1 }));
    expect(mockedSyncPush).not.toHaveBeenCalled();
    expect(syncPullMock).not.toHaveBeenCalled();
    expect(scopedRows("sync_outbox")[0]).toEqual(
      expect.objectContaining({ status: "PENDING", sync_status: "pending_sync" }),
    );
  });

  it("sync is tenant/store scoped", async () => {
    const current = seedOutbox({ op_id: "op_current", clientEventId: "op_current" });
    seedOutbox({
      op_id: "op_other_tenant",
      clientEventId: "op_other_tenant",
      tenant_id: "tenant_other",
      store_id: dbState.scope.store_id,
      device_id: "device_other",
      entity_id: "product_other_tenant",
      idempotency_key: "idem-other-tenant",
      createdAt: 2,
    });
    seedOutbox({
      op_id: "op_other_store",
      clientEventId: "op_other_store",
      tenant_id: dbState.scope.tenant_id,
      store_id: "store_other",
      device_id: "device_other",
      entity_id: "product_other_store",
      idempotency_key: "idem-other-store",
      createdAt: 3,
    });
    mockedSyncPush.mockResolvedValueOnce({ results: [successResult(current)] });

    await pushPendingOutboxOperations();

    const request = mockedSyncPush.mock.calls[0][0] as {
      operations: Array<Record<string, unknown>>;
    };
    expect(request.operations).toHaveLength(1);
    expect(request.operations[0]).toEqual(
      expect.objectContaining({
        op_id: "op_current",
        tenant_id: dbState.scope.tenant_id,
        store_id: dbState.scope.store_id,
      }),
    );
    expect(dbState.rows("sync_outbox").find((row) => row.clientEventId === "op_other_tenant")).toEqual(
      expect.objectContaining({ status: "PENDING" }),
    );
    expect(dbState.rows("sync_outbox").find((row) => row.clientEventId === "op_other_store")).toEqual(
      expect.objectContaining({ status: "PENDING" }),
    );
  });
});
