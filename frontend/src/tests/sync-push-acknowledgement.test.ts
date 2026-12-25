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
  emitLocalDataChanged: vi.fn(),
  pruneRecentRows: (rows: unknown[]) => rows,
}));
const syncPush = vi.hoisted(() => vi.fn());
vi.mock("@/features/core/sync/api", () => ({ syncPush }));

import { dexieDB, offlineDB, type PendingSyncEvent } from "@/lib/offline/db";
import { applyRecoveredSyncEventResult, pushPendingOutboxOperations } from "@/features/core/sync/sync-push";
import { readSyncQueueCounts } from "@/features/core/sync/sync-status-repair";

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

describe("matching a receipt to its operation", () => {
  const twoEdits = async () => {
    await mapId("product", "product_local", "srv_product");
    await saveProduct("srv_product", { server_id: "srv_product", local_id: "product_local", sellingPrice: 60 });
    await editProduct("evt_first", "product_local", 55);
    await editProduct("evt_second", "product_local", 60);
  };

  // Remaps the product if it is ever applied, and names one edit by its legacy key too.
  const verdicts = {
    accepted: { status: "synced", success: true, result: { productId: "srv_wrong", localProductId: "product_local" } },
    rejected: { status: "failed", success: false, error: "Price refused", result: { retryable: false } },
    conflict: { status: "conflict", success: false, error: "Changed elsewhere", result: { retryable: false, conflict_id: "conflict_1", conflict: { id: "conflict_1", version: 1 } } },
  };
  const localState = async () => ({
    products: await dexieDB.table("products").toArray(),
    mappings: await dexieDB.id_mappings.toArray(),
    conflicts: await dexieDB.sync_conflicts.toArray(),
  });
  const expectNeitherTouched = async (receipt: Json) => {
    await twoEdits();
    const before = await localState();
    syncPush.mockResolvedValueOnce({ results: [{ idempotencyKey: "idem-evt_first", ...receipt }] });

    expect(await pushPendingOutboxOperations()).toEqual({ pushed: 0, failed: 0, conflicts: 0, skipped: 2 });
    for (const id of ["evt_first", "evt_second"]) {
      expect(await row(id)).toMatchObject({
        status: "PENDING", retry_count: 0, transient_failures: 1, error_message: "No sync result returned by server",
        next_retry_at: new Date(START + 1_000).toISOString(), clientEventId: id, op_id: id, idempotency_key: `idem-${id}`,
      });
    }
    expect(await localState()).toEqual(before);
  };

  describe.each(Object.entries(verdicts))("when the receipt says %s", (_verdict, body) => {
    it.each([
      [{ clientEventId: "evt_first", eventId: "evt_second" }],
      [{ clientEventId: "evt_second", eventId: "evt_first" }],
      [{ clientEventId: "evt_first", eventId: "evt_first", op_id: "evt_second" }],
      [{ clientEventId: "evt_second", eventId: "evt_second", opId: "evt_first" }],
    ])("touches neither edit when its event ids name both: %o", (ids) => expectNeitherTouched({ ...body, ...ids }));

    it.each([
      [{ clientEventId: "evt_first", eventId: "evt_from_elsewhere" }],
      [{ clientEventId: "evt_from_elsewhere", eventId: "evt_first" }],
    ])("touches neither edit when only one of its event ids is in the batch: %o", (ids) => expectNeitherTouched({ ...body, ...ids }));
  });

  it("sends both edits again under the same ids after a contradictory receipt, and settles them on honest ones", async () => {
    await expectNeitherTouched({ ...verdicts.accepted, clientEventId: "evt_first", eventId: "evt_second" });

    waitOutBackoff();
    syncPush.mockResolvedValueOnce({ results: ["evt_first", "evt_second"].map((id) => accepted(id, { productId: "srv_product" })) });
    expect(await pushPendingOutboxOperations()).toEqual({ pushed: 2, failed: 0, conflicts: 0, skipped: 0 });
    const identity = (call: number) => sent(call).map(({ clientEventId, op_id, idempotency_key }) => ({ clientEventId, op_id, idempotency_key }));
    expect(identity(1)).toEqual(identity(0));
    expect(sent(1).map((operation) => operation.clientEventId)).toEqual(["evt_first", "evt_second"]);
    expect([await statusOf("evt_first"), await statusOf("evt_second")]).toEqual(["SYNCED", "SYNCED"]);
  });

  it("settles an edit whose op id and client event id differ but both name it", async () => {
    await twoEdits();
    await dexieDB.sync_outbox.update("evt_first", { op_id: "op_first" });
    syncPush.mockResolvedValueOnce({ results: [{ ...accepted("evt_first", { productId: "srv_product" }), op_id: "op_first" }] });

    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1, failed: 0, skipped: 1 });
    expect(sent(0)[0]).toMatchObject({ clientEventId: "evt_first", op_id: "op_first" });
    expect([await statusOf("evt_first"), await statusOf("evt_second")]).toEqual(["SYNCED", "PENDING"]);
  });

  it("settles a recovered conflict, whose replay the server ran under a fresh event id", async () => {
    await editProduct("evt_price", "srv_product", 55);
    const event = (await dexieDB.sync_outbox.get("evt_price"))!;

    expect(await applyRecoveredSyncEventResult(event, accepted("evt_price:recovery:2", { productId: "srv_product" }) as never)).toBe(true);
    expect(await statusOf("evt_price")).toBe("SYNCED");
  });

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
