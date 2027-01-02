import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A queued edit is synced when the server acknowledged THAT edit, and not before.
 *
 * An operation the server's response said nothing about used to be settled as long
 * as its entity had an id mapping. A mapping proves the entity exists on the server;
 * it says nothing about the edit, so an omitted price change or payment left the
 * queue marked done and was never sent again. Results were also matched to
 * operations through one map of every identity either side mentioned, where two
 * operations on one entity shared a key and the later one won it.
 *
 * Runs the real push on a real Dexie database (fake-indexeddb); only the network
 * call is replaced.
 */

vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => ({ tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" }),
}));
vi.mock("@/lib/offline/instant-cache", () => ({
  readInstantCache: (_key: string, fallback: unknown) => fallback,
  writeInstantCache: vi.fn(),
  createLocalId: () => crypto.randomUUID(),
  emitLocalDataChanged: vi.fn(),
  pruneRecentRows: (rows: unknown[]) => rows,
}));
const syncPush = vi.hoisted(() => vi.fn());
vi.mock("@/features/core/sync/api", () => ({ syncPush }));

import { dexieDB, offlineDB, type PendingSyncEvent } from "@/lib/offline/db";
import { pushPendingOutboxOperations } from "@/features/core/sync/sync-push";
import { clearRetryBackoffAfterReconnect, readSyncQueueCounts, repairStaleSyncedBillOutboxFailures } from "@/features/core/sync/sync-status-repair";

type Json = Record<string, unknown>;
type SentOperation = Json & { clientEventId: string; idempotency_key: string; payload: Json };

const scope = { tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" };
const START = Date.parse("2026-12-25T10:00:00.000Z");
const stamps = { created_at: "2026-12-25T09:00:00.000Z", updated_at: "2026-12-25T09:00:00.000Z", version: 1, deleted_at: null };

let queued = 0;
async function queue(id: string, type: string, entityType: string, entityId: string, payload: Json) {
  queued += 1;
  await dexieDB.sync_outbox.put({
    ...scope,
    op_id: id,
    clientEventId: id,
    idempotency_key: `idem-${id}`,
    type,
    operation_type: type,
    entity_type: entityType,
    entity_id: entityId,
    payload,
    client_created_at: "2026-12-25T09:30:00.000Z",
    status: "PENDING",
    sync_status: "pending_sync",
    retry_count: 0,
    attempts: 0,
    error_message: null,
    last_error: null,
    last_attempt_at: null,
    next_retry_at: null,
    createdAt: queued,
  } as unknown as PendingSyncEvent);
}

const editProduct = (id: string, entityId: string, sellingPrice: number) =>
  queue(id, "UPDATE_PRODUCT", "product", entityId, { productId: entityId, product: { sellingPrice } });

async function saveProduct(id: string, extra: Json = {}) {
  await dexieDB.table("products").put({ ...scope, ...stamps, id, name: "Sugar", sync_status: "pending_sync", ...extra });
}

async function mapId(entityType: string, localId: string, serverId: string) {
  await dexieDB.id_mappings.put({
    ...scope, local_id: localId, server_id: serverId, entity_type: entityType, updated_at: stamps.updated_at,
  } as never);
}

/** The receipt `buildSyncResult` sends for an applied event. */
const accepted = (eventId: string, result: Json, status = "synced") => ({
  clientEventId: eventId, eventId, status, success: true, error: null,
  serverId: result.productId ?? result.ledgerEntryId ?? result.customerId ?? null, result,
});

const row = (id: string) => dexieDB.sync_outbox.get(id) as unknown as Promise<Json>;
const statusOf = async (id: string) => (await row(id)).status;
const sent = (call: number) => (syncPush.mock.calls[call][0] as { operations: SentOperation[] }).operations;
const waitOutBackoff = () => vi.setSystemTime(Date.now() + 31_000);

/** What a page reload does to the queue: every in-memory handle gone, IndexedDB kept. */
async function reload() {
  dexieDB.close();
  await dexieDB.open();
}

beforeEach(async () => {
  // Only the clock: fake-indexeddb needs the real timers to run its transactions.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  syncPush.mockReset();
  queued = 0;
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
  await dexieDB.open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
});

describe("an operation the server's response left out", () => {
  it("stays queued through a reload, stays visible, and goes again under the same key", async () => {
    await mapId("product", "product_local", "srv_product");
    await saveProduct("srv_product", { server_id: "srv_product", local_id: "product_local", sellingPrice: 55 });
    await editProduct("evt_price", "product_local", 55);
    syncPush.mockResolvedValueOnce({ results: [] });

    // Nothing was judged, so it is skipped rather than failed: no attempt spent.
    expect(await pushPendingOutboxOperations()).toEqual({ pushed: 0, failed: 0, conflicts: 0, skipped: 1 });

    await reload();
    expect(await row("evt_price")).toMatchObject({
      status: "PENDING", sync_status: "pending_sync", retry_count: 0, transient_failures: 1,
      idempotency_key: "idem-evt_price", error_message: "No sync result returned by server",
      next_retry_at: new Date(START + 1_000).toISOString(),
    });
    expect((await readSyncQueueCounts()).pending).toBe(1);
    // The local price the shopkeeper typed is still on screen.
    expect(await dexieDB.table("products").get("srv_product")).toMatchObject({ sellingPrice: 55 });

    waitOutBackoff();
    syncPush.mockResolvedValueOnce({ results: [accepted("evt_price", { productId: "srv_product" })] });
    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1, failed: 0, skipped: 0 });
    expect(sent(1)[0]).toMatchObject({ clientEventId: "evt_price", idempotency_key: "idem-evt_price" });
    expect(sent(1)[0].payload).toMatchObject({ product: { sellingPrice: 55 } });
    expect(await statusOf("evt_price")).toBe("SYNCED");
    expect((await readSyncQueueCounts()).pending).toBe(0);
  });

  it("is not settled by the mapping its own batch's create just produced", async () => {
    await saveProduct("product_local", { sellingPrice: 60 });
    await queue("evt_create", "CREATE_PRODUCT", "product", "product_local", { localProductId: "product_local", product: { name: "Sugar", sellingPrice: 50 } });
    await editProduct("evt_price", "product_local", 60);
    syncPush.mockResolvedValueOnce({
      results: [accepted("evt_create", { productId: "srv_product", localProductId: "product_local" })],
      idMappings: { products: { product_local: "srv_product" } },
    });

    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1, failed: 0, skipped: 1 });
    expect(await statusOf("evt_create")).toBe("SYNCED");
    expect(await statusOf("evt_price")).toBe("PENDING");

    // It goes again addressed to the server's id, still under its own identity.
    waitOutBackoff();
    syncPush.mockResolvedValueOnce({ results: [accepted("evt_price", { productId: "srv_product" })] });
    await pushPendingOutboxOperations();
    expect(sent(1)).toHaveLength(1);
    expect(sent(1)[0]).toMatchObject({ clientEventId: "evt_price", idempotency_key: "idem-evt_price", entity_id: "srv_product" });
    expect(await statusOf("evt_price")).toBe("SYNCED");
  });

  it("backs off for longer each time and is never retired", async () => {
    await editProduct("evt_price", "srv_product", 55);
    const waits: number[] = [];
    for (let attempt = 0; attempt < 13; attempt += 1) {
      syncPush.mockResolvedValueOnce({ results: [] });
      await pushPendingOutboxOperations();
      waits.push(Date.parse(String((await row("evt_price")).next_retry_at)) - Date.now());
      waitOutBackoff();
    }
    expect(waits.slice(0, 7)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect(syncPush).toHaveBeenCalledTimes(13);
    expect(await row("evt_price")).toMatchObject({ status: "PENDING", retry_count: 0 });
  });

  it("does not take the same payment twice when it is sent again", async () => {
    await mapId("customer", "customer_local", "srv_customer");
    await dexieDB.payments.put({ ...scope, ...stamps, id: "payment_local", customerId: "srv_customer", amount: 200, mode: "cash", sync_status: "pending_sync" } as never);
    // Mapped by an earlier exchange, which is what used to pass for a receipt.
    await mapId("ledger_entry", "payment_local", "srv_ledger");
    await queue("evt_pay", "RECORD_PAYMENT", "payment", "payment_local", {
      customerId: "customer_local", amount: 200, mode: "cash", paymentId: "payment_local", localPaymentId: "payment_local", clientPaymentId: "payment_local",
    });
    // The server's rule (`claimSyncEventForProcessing`): one row per event id, and a
    // replay answers `duplicate`. The first push applies it but omits the receipt.
    const taken = new Map<string, number>();
    const server = (withReceipts: boolean) => async (body: { operations: SentOperation[] }) => ({
      results: body.operations.map((operation) => {
        const replay = taken.has(operation.clientEventId);
        if (!replay) taken.set(operation.clientEventId, Number(operation.payload.amount));
        return accepted(operation.clientEventId, { ledgerEntryId: "srv_ledger", localPaymentId: "payment_local" }, replay ? "duplicate" : "synced");
      }).filter(() => withReceipts),
    });

    syncPush.mockImplementationOnce(server(false));
    await pushPendingOutboxOperations();
    expect(await statusOf("evt_pay")).toBe("PENDING");

    waitOutBackoff();
    syncPush.mockImplementationOnce(server(true));
    await pushPendingOutboxOperations();

    expect(sent(1).map((operation) => operation.idempotency_key)).toEqual(["idem-evt_pay"]);
    expect([...taken]).toEqual([["evt_pay", 200]]);
    expect(await dexieDB.sync_outbox.count()).toBe(1);
    expect(await statusOf("evt_pay")).toBe("SYNCED");
    const live = (await dexieDB.payments.toArray()).filter((payment) => !(payment as Json).deleted_at);
    expect(live).toHaveLength(1);
  });
});

describe("offline collection reversal", () => {
  it.each([
    { reversedLedgerEntryId: "srv_someone_else" },
    { reversalLedgerEntryId: undefined },
    { customerId: "srv_other_customer" },
    { amountReversed: 199.99 },
  ])("keeps an unverified reversal pending without mapping either ledger ID (%j)", async (change) => {
    await queue("evt_reverse", "REVERSE_PAYMENT", "payment", "srv_collection", {
      ledgerEntryId: "srv_collection", customerId: "srv_customer", correctionId: "ledger_correction", amount: 200,
    });
    syncPush.mockResolvedValueOnce({ results: [accepted("evt_reverse", {
      customerId: "srv_customer", reversedLedgerEntryId: "srv_collection",
      reversalLedgerEntryId: "srv_correction", amountReversed: 200, ...change,
    })] });
    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 0 });
    expect(await statusOf("evt_reverse")).toBe("PENDING");
    expect(await dexieDB.id_mappings.count()).toBe(0);
  });

  it("still waits for the customer and the original ledger before sending the reversal", async () => {
    await queue("evt_reverse", "REVERSE_PAYMENT", "payment", "payment_local", {
      ledgerEntryId: "ledger_local", customerId: "customer_local", correctionId: "ledger_correction", amount: 200,
    });
    await pushPendingOutboxOperations();
    expect(syncPush).not.toHaveBeenCalled();
    await mapId("customer", "customer_local", "srv_customer");
    await pushPendingOutboxOperations();
    expect(syncPush).not.toHaveBeenCalled();
    await mapId("ledger_entry", "ledger_local", "srv_collection");
    syncPush.mockResolvedValueOnce({ results: [accepted("evt_reverse", {
      customerId: "srv_customer", reversedLedgerEntryId: "srv_collection",
      reversalLedgerEntryId: "srv_correction", amountReversed: 200,
    })] });
    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1 });
    expect(sent(0)[0].payload).toMatchObject({ ledgerEntryId: "srv_collection", customerId: "srv_customer" });
    expect(await dexieDB.id_mappings.get("payment_local")).toMatchObject({ server_id: "srv_collection" });
  });

  it("sends its own correction after reload and never turns the original payment into that correction", async () => {
    await dexieDB.payments.put({ ...scope, ...stamps, id: "srv_collection", status: "reversed",
      ledgerEntryId: "srv_collection", customerId: "srv_customer", amount: 200, sync_status: "pending_sync" } as never);
    await dexieDB.customer_ledger.put({ ...scope, ...stamps, id: "ledger_correction", type: "CORRECTION",
      customerId: "srv_customer", amount: 200, source_type: "payment_reversal", source_id: "srv_collection", sync_status: "pending_sync" } as never);
    await queue("evt_reverse", "REVERSE_PAYMENT", "payment", "srv_collection", {
      paymentId: "srv_collection", ledgerEntryId: "srv_collection", customerId: "srv_customer",
      correctionId: "ledger_correction", amount: 200, reason: "Cash handed back", ownerPin: "1234",
    });
    await reload();
    const result = { customerId: "srv_customer", reversedLedgerEntryId: "srv_collection",
      reversalLedgerEntryId: "srv_correction", amountReversed: 200, newBalance: 500 };
    syncPush.mockResolvedValueOnce({ results: [] }).mockResolvedValueOnce({
      results: [{ ...accepted("evt_reverse", result, "duplicate"), serverId: "srv_correction" }],
    });
    await pushPendingOutboxOperations();
    expect(syncPush).toHaveBeenCalledTimes(1);
    expect(sent(0)[0]).toMatchObject({ type: "REVERSE_UDHAR_PAYMENT",
      payload: { ledgerEntryId: "srv_collection", correctionId: "ledger_correction" } });
    expect(await statusOf("evt_reverse")).toBe("PENDING");
    await reload();
    waitOutBackoff();
    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1 });
    expect(await statusOf("evt_reverse")).toBe("SYNCED");
    expect(await dexieDB.payments.get("srv_collection")).toMatchObject({ status: "reversed", sync_status: "synced", deleted_at: null });
    expect(await dexieDB.payments.get("srv_correction")).toBeUndefined();
    expect(await dexieDB.id_mappings.get("srv_collection")).toBeUndefined();
    expect(await dexieDB.id_mappings.get("ledger_correction")).toMatchObject({ server_id: "srv_correction" });
    const active = (await dexieDB.customer_ledger.toArray()).filter(row => !(row as Json).deleted_at);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ id: "srv_correction", amount: 200, source_id: "srv_collection", sync_status: "synced" });
  });
});

describe("an owner PIN the server refused", () => {
  // As the server sends it: the refusal is filed under the general code.
  const wrongPin = (eventId: string) => ({
    clientEventId: eventId, eventId, status: "failed", success: false, code: "PERMISSION_DENIED",
    error: "Wrong owner PIN", result: { code: "PERMISSION_DENIED", retryable: false },
  });
  async function optimisticReversal() {
    for (const [id, amount] of [["opening", 300], ["later", 50.1]] as const) {
      await dexieDB.customer_ledger.put({ ...scope, ...stamps, id, type: "ADJUSTMENT",
        customerId: "srv_customer", amount, source_type: "manual_adjustment", source_id: id,
        sync_status: "synced" } as never);
    }
    await dexieDB.customers.put({ ...scope, ...stamps, id: "srv_customer", name: "Shirt Store",
      udharAmount: 550.35, totalUdhar: 550.35, balance_derived_from_local_ledger: true,
      sync_status: "pending_sync" } as never);
    await dexieDB.payments.put({ ...scope, ...stamps, id: "srv_collection", status: "reversed",
      reversedAt: stamps.updated_at, reverseReason: "Cash handed back", ledgerEntryId: "srv_collection",
      customerId: "srv_customer", amount: 200.25, sync_status: "pending_sync" } as never);
    await dexieDB.customer_ledger.put({ ...scope, ...stamps, id: "ledger_correction", type: "CORRECTION",
      customerId: "srv_customer", amount: 200.25, balance_after: 500.25,
      source_type: "payment_reversal", source_id: "srv_collection", sync_status: "pending_sync" } as never);
    await queue("evt_reverse", "REVERSE_PAYMENT", "payment", "srv_collection", {
      paymentId: "srv_collection", ledgerEntryId: "srv_collection", customerId: "srv_customer",
      correctionId: "ledger_correction", amount: 200.25, reason: "Cash handed back", ownerPin: "9999",
    });
  }

  it("undoes just the refused reversal once, leaving subsequent debt, customer edits and review evidence", async () => {
    await optimisticReversal();
    syncPush.mockResolvedValue({ results: [wrongPin("evt_reverse")] });
    expect(await pushPendingOutboxOperations()).toMatchObject({ failed: 1 });
    await reload();
    expect(await dexieDB.customers.get("srv_customer")).toMatchObject({
      name: "Shirt Store", sync_status: "pending_sync", udharAmount: 350.1, totalUdhar: 350.1,
    });
    expect(await dexieDB.customer_ledger.get("ledger_correction")).toBeUndefined();
    const payment = await dexieDB.payments.get("srv_collection");
    expect(payment).toMatchObject({ status: "active", sync_status: "synced", amount: 200.25 });
    expect(payment?.reversedAt).toBeFalsy();
    expect(await row("evt_reverse")).toMatchObject({ status: "FAILED", awaits_person: true,
      error_message: "Wrong owner PIN", payload: { correctionId: "ledger_correction" } });
    expect((await row("evt_reverse")).payload).not.toHaveProperty("ownerPin");
    await pushPendingOutboxOperations();
    expect(syncPush).toHaveBeenCalledTimes(1);
    expect((await dexieDB.customers.get("srv_customer"))?.udharAmount).toBe(350.1);
  });

  it("repairs a prior wrong-PIN failure on upgrade without a second request or a second write", async () => {
    await optimisticReversal();
    await dexieDB.sync_outbox.update("evt_reverse", { status: "FAILED", sync_status: "failed",
      awaits_person: true, error_message: "Wrong owner PIN", retry_count: 1 });
    await dexieDB.payments.update("srv_collection", { sync_status: "failed" });
    await reload();
    for (let i = 0; i < 2; i++) {
      expect(await readSyncQueueCounts()).toMatchObject({ failed: 1, retryable: 0 });
      expect((await dexieDB.customers.get("srv_customer"))?.udharAmount).toBe(350.1);
      expect(await row("evt_reverse")).toMatchObject({ reversal_rolled_back: true, retry_count: 1 });
    }
    expect(await dexieDB.local_audit_logs.count()).toBe(1);
    expect(syncPush).not.toHaveBeenCalled();
  });

  it("keeps the optimistic reversal when the server never gave a verdict", async () => {
    await optimisticReversal();
    syncPush.mockResolvedValue({ results: [] });
    await pushPendingOutboxOperations();
    expect(await statusOf("evt_reverse")).toBe("PENDING");
    expect((await dexieDB.customers.get("srv_customer"))?.udharAmount).toBe(550.35);
    expect(await dexieDB.customer_ledger.get("ledger_correction")).toBeDefined();
    expect((await dexieDB.payments.get("srv_collection"))?.status).toBe("reversed");
  });

  it("does not discard a correction that belongs to a different receipt", async () => {
    await optimisticReversal();
    await dexieDB.table("customer_ledger").update("ledger_correction", { source_id: "different" });
    syncPush.mockResolvedValue({ results: [wrongPin("evt_reverse")] });
    await pushPendingOutboxOperations();
    expect((await dexieDB.customers.get("srv_customer"))?.udharAmount).toBe(550.35);
    expect(await dexieDB.customer_ledger.get("ledger_correction")).toBeDefined();
  });

  const denied = (eventId: string) => ({ ...wrongPin(eventId), error: "You do not have permission for this" });
  const refund = () => queue("evt_refund", "CREATE_SALE_RETURN", "bill", "bill_return", { ownerPin: "9999", items: [] });

  it("is sent once, however long the till stays open, so one mistype cannot lock the PIN", async () => {
    await refund();
    syncPush.mockImplementation(async ({ operations }: { operations: SentOperation[] }) => ({ results: operations.map((op) => wrongPin(op.clientEventId)) }));
    expect(await pushPendingOutboxOperations()).toMatchObject({ failed: 1 });

    // An afternoon of cycles, a reload and the wifi coming back.
    for (let cycle = 0; cycle < 20; cycle += 1) {
      vi.setSystemTime(Date.now() + 10 * 60_000);
      if (cycle === 5) await reload();
      if (cycle === 10) await clearRetryBackoffAfterReconnect();
      await pushPendingOutboxOperations();
    }
    expect(syncPush).toHaveBeenCalledTimes(1);
    // Still there for the shop to see, with the number of times it was really tried.
    expect(await row("evt_refund")).toMatchObject({ status: "FAILED", sync_status: "failed", retry_count: 1, error_message: "Wrong owner PIN" });
    expect((await readSyncQueueCounts()).failed).toBe(1);
  });

  it("goes again when a person asks, and stops again if it is still wrong", async () => {
    await refund();
    syncPush.mockImplementation(async ({ operations }: { operations: SentOperation[] }) => ({ results: operations.map((op) => wrongPin(op.clientEventId)) }));
    await pushPendingOutboxOperations();
    // What Retry on the Sync Status screen writes.
    await dexieDB.sync_outbox.update("evt_refund", { status: "PENDING", sync_status: "pending_sync", next_retry_at: null });
    await pushPendingOutboxOperations();
    expect(syncPush).toHaveBeenCalledTimes(2);
    waitOutBackoff();
    await pushPendingOutboxOperations();
    expect(syncPush).toHaveBeenCalledTimes(2);

    await dexieDB.sync_outbox.update("evt_refund", { status: "PENDING", sync_status: "pending_sync", next_retry_at: null });
    syncPush.mockResolvedValue({ results: [accepted("evt_refund", { billId: "srv_return" })] });
    await pushPendingOutboxOperations();
    expect(await statusOf("evt_refund")).toBe("SYNCED");
  });

  it("leaves every other refusal on its ordinary retries", async () => {
    await refund();
    syncPush.mockImplementation(async ({ operations }: { operations: SentOperation[] }) => ({ results: operations.map((op) => denied(op.clientEventId)) }));
    await pushPendingOutboxOperations();
    waitOutBackoff();
    await pushPendingOutboxOperations();
    expect(syncPush).toHaveBeenCalledTimes(2);
  });
});

describe("matching a receipt to its operation", () => {
  const twoEdits = async () => {
    await mapId("product", "product_local", "srv_product");
    await saveProduct("srv_product", { server_id: "srv_product", local_id: "product_local", sellingPrice: 60 });
    await editProduct("evt_first", "product_local", 55);
    await editProduct("evt_second", "product_local", 60);
  };

  it.each([["evt_first", "evt_second"], ["evt_second", "evt_first"]])(
    "settles only %s when two edits to one product are queued and only it is acknowledged",
    async (acknowledged, omitted) => {
      await twoEdits();
      syncPush.mockResolvedValueOnce({ results: [accepted(acknowledged, { productId: "srv_product" })] });

      expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1, failed: 0, skipped: 1 });
      expect(await statusOf(acknowledged)).toBe("SYNCED");
      expect(await statusOf(omitted)).toBe("PENDING");
      expect((await readSyncQueueCounts()).pending).toBe(1);
    },
  );

  it("does not let a receipt for some other event settle an edit that shares its product", async () => {
    await editProduct("evt_price", "srv_product", 55);
    syncPush.mockResolvedValueOnce({ results: [accepted("evt_from_elsewhere", { productId: "srv_product" })] });

    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 0, skipped: 1 });
    expect(await statusOf("evt_price")).toBe("PENDING");
  });

  it("still accepts a legacy receipt that names only the entity, when one operation fits it", async () => {
    await editProduct("evt_price", "srv_product", 55);
    await editProduct("evt_other", "srv_other", 20);
    syncPush.mockResolvedValueOnce({ results: [{ status: "SYNCED", entity_id: "srv_product" }] });

    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1, failed: 0, skipped: 1 });
    expect(await statusOf("evt_price")).toBe("SYNCED");
    expect(await statusOf("evt_other")).toBe("PENDING");
  });

  it("settles neither edit on a legacy receipt that could mean either", async () => {
    await twoEdits();
    syncPush.mockResolvedValueOnce({ results: [{ status: "SYNCED", entity_id: "product_local", productId: "srv_product" }] });

    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 0, failed: 0, skipped: 2 });
    expect([await statusOf("evt_first"), await statusOf("evt_second")]).toEqual(["PENDING", "PENDING"]);
  });

  it("uses a legacy idempotency key to tell two edits to one product apart", async () => {
    await twoEdits();
    syncPush.mockResolvedValueOnce({ results: [{ status: "SYNCED", idempotency_key: "idem-evt_first", entity_id: "product_local" }] });

    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1, skipped: 1 });
    expect(await statusOf("evt_first")).toBe("SYNCED");
    expect(await statusOf("evt_second")).toBe("PENDING");
  });
});

it("settles a batch in one write, after every reference has moved to the server's ids", async () => {
  for (const name of ["one", "two"]) {
    await saveProduct(`product_${name}`);
    await queue(`evt_${name}`, "CREATE_PRODUCT", "product", `product_${name}`, { localProductId: `product_${name}`, product: { name } });
  }
  await dexieDB.bill_items.put({ ...scope, ...stamps, id: "item_1", bill_id: "bill_1", product_id: "product_one", sync_status: "synced" } as never);
  // Merged only through each result, so the end-of-batch reference pass has to do it.
  syncPush.mockResolvedValueOnce({
    results: ["one", "two"].map((name) => accepted(`evt_${name}`, { productId: `srv_${name}`, localProductId: `product_${name}` })),
  });
  const settles: { ids: string[]; itemProduct: unknown }[] = [];
  const write = offlineDB.updatePendingEventStatus.bind(offlineDB);
  vi.spyOn(offlineDB, "updatePendingEventStatus").mockImplementation(async (ids, status, message, options) => {
    if (status === "SYNCED") settles.push({ ids, itemProduct: ((await dexieDB.bill_items.get("item_1")) as unknown as Json).product_id });
    return write(ids, status, message, options);
  });

  await pushPendingOutboxOperations();

  expect(settles).toEqual([{ ids: ["evt_one", "evt_two"], itemProduct: "srv_one" }]);
});

/**
 * Loading the starter catalogue wrote to IndexedDB about 1,100 times per item
 * uploaded: 35 items cost 38,815 writes, and 164 took seven minutes. Counted at
 * the object store, because time depends on the machine and this does not.
 */
it("costs a few writes per item uploaded, not one per row the till holds", async () => {
  const HELD = 120;
  const SENT = 10;
  // Every real product carries arrays, which is what made each one look changed.
  const lists = { aliases: ["cheeni"], sellingUnits: [{ id: "unit", code: "PC", conversionToBase: 1 }] };
  for (let index = 0; index < HELD; index += 1) {
    await saveProduct(`srv_held_${index}`, { server_id: `srv_held_${index}`, sync_status: "synced", ...lists });
  }
  for (let index = 0; index < SENT; index += 1) {
    await saveProduct(`product_${index}`, lists);
    await queue(`evt_${index}`, "CREATE_PRODUCT", "product", `product_${index}`, { localProductId: `product_${index}`, product: { name: "Sugar", ...lists } });
  }
  await dexieDB.bills.put({ ...scope, ...stamps, id: "bill_1", sync_status: "pending_sync" } as never);
  await dexieDB.bill_items.put({ ...scope, ...stamps, id: "item_1", bill_id: "bill_1", product_id: "product_3", tags: ["loose"], sync_status: "pending_sync" } as never);
  const names = Array.from({ length: SENT }, (_, index) => index);
  syncPush.mockResolvedValueOnce({
    idMappings: { products: Object.fromEntries(names.map((index) => [`product_${index}`, `srv_${index}`])) },
    results: names.map((index) => accepted(`evt_${index}`, { productId: `srv_${index}`, localProductId: `product_${index}` })),
  });

  const writes: Record<string, number> = {};
  const nativePut = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function put(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
    writes[this.name] = (writes[this.name] ?? 0) + 1;
    return nativePut.apply(this, args);
  });
  // Nothing in this batch concerns expenses, so only a reference walk reads them.
  let walks = 0;
  for (const read of ["getAll", "openCursor"] as const) {
    const native = IDBObjectStore.prototype[read] as (...args: unknown[]) => IDBRequest;
    vi.spyOn(IDBObjectStore.prototype, read).mockImplementation(function walk(this: IDBObjectStore, ...args: unknown[]) {
      if (this.name === "expenses") walks += 1;
      return native.apply(this, args);
    } as never);
  }
  expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: SENT, failed: 0 });

  // Each product's own marks and merges, and no write to any of the 120 others.
  expect(writes.products).toBeLessThanOrEqual(SENT * 5);
  // SYNCING, the reference moving to the server's id, SYNCED.
  expect(writes.sync_outbox).toBeLessThanOrEqual(SENT * 3);
  expect(writes.bill_items).toBe(1);
  // One walk for the response's id map and one for its receipts, whatever the batch size.
  expect(walks).toBe(2);

  // Fewer writes, same result: one row per product, and the queued sale points at the server's.
  expect(await dexieDB.table("products").count()).toBe(HELD + SENT);
  expect(await dexieDB.table("products").get("product_3")).toBeUndefined();
  expect(await dexieDB.table("products").get("srv_3")).toMatchObject({ server_id: "srv_3", sync_status: "synced" });
  expect(await dexieDB.bill_items.get("item_1")).toMatchObject({ product_id: "srv_3" });
  expect((await readSyncQueueCounts()).pending).toBe(0);
});

describe("a sale with a matching old server receipt", () => {
  const refusal = {
    status: "CONFLICT", sync_status: "conflict",
    error_message: "This receipt ID already belongs to a different sale.",
  } as const;

  beforeEach(async () => {
    await queue("sale", "CREATE_BILL", "bill", "local-sale", { items: [{ quantity: 2 }] });
    await dexieDB.table("bills").put({ ...scope, ...stamps, id: "local-sale", server_id: "posted-sale", sync_status: "conflict" });
  });

  it("keeps a rejected sale visible after reload and queue repair", async () => {
    await dexieDB.sync_outbox.update("sale", refusal);
    await reload();
    expect(await readSyncQueueCounts()).toMatchObject({ conflict: 1, totalBlocking: 1 });
    expect(await row("sale")).toMatchObject(refusal);
  });

  it("does not overwrite a refusal received after the repair scan began", async () => {
    const read = offlineDB.getAll.bind(offlineDB);
    vi.spyOn(offlineDB, "getAll").mockImplementationOnce(async <T>(table: string) => {
      const snapshot = await read<T>(table);
      await dexieDB.sync_outbox.update("sale", refusal);
      return snapshot;
    });
    expect(await repairStaleSyncedBillOutboxFailures()).toBe(0);
    expect(await row("sale")).toMatchObject(refusal);
  });

  it("still recovers a failed local acknowledgement backed by a server ID", async () => {
    await dexieDB.sync_outbox.update("sale", { status: "FAILED", sync_status: "failed" });
    expect(await repairStaleSyncedBillOutboxFailures()).toBe(1);
    expect(await statusOf("sale")).toBe("SYNCED");
  });
});

describe("a return of a sale whose receipt never arrived", () => {
  const SERVER_SALE = "srv_sale";
  const line = (id: string, name: string, quantity: number, rate: number, extra: Json = {}) =>
    ({ id, name, quantity, ratePerRateUnit: rate, productId: `srv_${name}`, ...extra });

  // The app closed before the reply. The next pull brought the sale, so the till
  // knows the sale's server id but was never told the ids of its lines.
  async function pulledSale(posted: Json[], own: Json[], filedUnder = "bill_till") {
    await mapId("bill", "bill_till", SERVER_SALE);
    await dexieDB.table("bills").bulkPut([
      { ...scope, ...stamps, id: "bill_till", server_id: SERVER_SALE, merged_into_id: SERVER_SALE, sync_status: "synced" },
      { ...scope, ...stamps, id: SERVER_SALE, server_id: SERVER_SALE, sync_status: "synced", items: posted },
    ]);
    await dexieDB.table("bill_items").bulkPut(own.map((item) =>
      ({ ...scope, ...stamps, ...item, billId: filedUnder, bill_id: filedUnder, sync_status: "pending_sync" })));
  }
  const giveBack = (itemId: string, name: string) => queue("evt_return", "CREATE_SALE_RETURN", "bill", "bill_return", {
    localBillId: "bill_return", clientBillId: "bill_return", idempotencyKey: "return-key", refundMode: "cash",
    returnOfBillId: "bill_till", originalBillId: "bill_till",
    items: [{ originalBillItemId: itemId, productId: `srv_${name}`, name, quantity: 1, ratePerRateUnit: 100 }],
  });
  const returnedLine = () => (sent(0)[0].payload as { items: Json[] }).items[0].originalBillItemId;

  // The till lists its lines by random id and the server by cart order.
  it.each(["bill_till", SERVER_SALE])("is sent against the right line when the lines are filed under %s", async (filedUnder) => {
    syncPush.mockResolvedValue({ results: [] });
    await pulledSale(
      [line("srv_shirt_line", "shirt", 2, 100), line("srv_belt_line", "belt", 2, 100)],
      [line("bill_item_a", "belt", 2, 100), line("bill_item_b", "shirt", 2, 100)], filedUnder);
    await giveBack("bill_item_b", "shirt");
    await reload();
    await pushPendingOutboxOperations();
    expect(syncPush).toHaveBeenCalledTimes(1);
    expect(sent(0)[0].payload).toMatchObject({ returnOfBillId: SERVER_SALE, clientBillId: "bill_return", idempotencyKey: "return-key" });
    expect(returnedLine()).toBe("srv_shirt_line");
  });

  it("is held back rather than sent against a line that does not match", async () => {
    await pulledSale([line("srv_belt_line", "belt", 2, 100)], [line("bill_item_b", "shirt", 2, 100)]);
    await giveBack("bill_item_b", "shirt");
    await pushPendingOutboxOperations();
    expect(syncPush).not.toHaveBeenCalled();
    expect(await statusOf("evt_return")).toBe("PENDING");
    expect(await dexieDB.id_mappings.get("bill_item_b")).toBeUndefined();
  });

  it("does not borrow another shop's sale", async () => {
    await pulledSale([line("srv_shirt_line", "shirt", 2, 100)], [line("bill_item_b", "shirt", 2, 100)]);
    await dexieDB.table("bills").update(SERVER_SALE, { tenant_id: "shop-b", store_id: "store-b" });
    await giveBack("bill_item_b", "shirt");
    await pushPendingOutboxOperations();
    expect(syncPush).not.toHaveBeenCalled();
  });
});
