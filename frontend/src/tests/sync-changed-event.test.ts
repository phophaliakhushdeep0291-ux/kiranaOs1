import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const scope = vi.hoisted(() => ({ tenant_id: "shop-a", store_id: "shop-a", device_id: "counter-a" }));
vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => ({ ...scope }),
}));

import { setAuthTokenGetter } from "@/lib/api/http";
import { dexieDB } from "@/lib/offline/db";
import { drainPendingOutboxOperations } from "@/features/core/sync/sync-push";
import { userSafeSyncReason } from "@/features/core/sync/sync-reason";
import { readSyncQueueCounts, repairResolvedSyncStatusNoise, repairRetryableBillValidationConflicts } from "@/features/core/sync/sync-status-repair";

/**
 * The server refuses an event id that comes back with other content. This feeds that answer
 * to the till's own push code, over a real local database: only the network is a stand-in.
 *
 * `answer` was captured from POST /api/sync/push for a bill first sent as ₹1,000 and then as
 * ₹1,500. `sync-event-intent.integration.test.js` in the backend holds the server to it.
 */
const { queued, answer } = JSON.parse(readFileSync(new URL("./fixtures/sync-changed-event.json", import.meta.url), "utf8"));
const refused = answer.data.results[0];
const eventId: string = queued.eventId;
const billId: string = queued.entity_id;
const known = [["product", queued.payload.items[0].productId], ["customer", queued.payload.customerId]];

let pushes: unknown[];
let respond: () => unknown;

beforeEach(async () => {
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
  await dexieDB.open();
  setAuthTokenGetter(() => "signed-in");
  pushes = [];
  respond = () => answer;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const isPush = String(url instanceof Request ? url.url : url).includes("/sync/push");
    if (isPush) pushes.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(isPush ? respond() : { success: true, data: {} }), { status: 200, headers: { "content-type": "application/json" } });
  }));

  const now = new Date().toISOString();
  const row = { ...scope, created_at: now, updated_at: now, deleted_at: null, version: 1, sync_status: "pending_sync", last_modified_by: null };
  // The products and the customer reached the server earlier, so the till sends their server ids.
  for (const [entity_type, local_id] of known) await dexieDB.table("id_mappings").put({ ...scope, entity_type, local_id, server_id: `server-${entity_type}`, updated_at: now });
  await dexieDB.table("bills").put({ ...row, id: billId, local_id: billId, localBillId: billId, clientBillId: billId, grandTotal: 1500 });
  await dexieDB.table("sync_outbox").put({
    ...row, op_id: eventId, clientEventId: eventId, idempotency_key: queued.idempotency_key, type: "CREATE_BILL", operation_type: "CREATE_BILL",
    entity_type: "bill", entity_id: billId, payload: queued.payload, status: "PENDING", retry_count: 0, attempts: 0, createdAt: Date.now(), client_created_at: queued.client_created_at,
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
});

const inQueue = () => dexieDB.table("sync_outbox").get(eventId);
/** What one sync cycle does around its push. */
async function cycle() {
  await repairResolvedSyncStatusNoise({ recoverAbandonedSyncing: true });
  await repairRetryableBillValidationConflicts();
  const outcome = await drainPendingOutboxOperations();
  await repairResolvedSyncStatusNoise();
  return outcome;
}

describe("a queued bill the server refuses because its event came first with other details", () => {
  it("is parked for review, not settled as saved", async () => {
    expect(await cycle()).toMatchObject({ pushed: 0, failed: 0, conflicts: 1 });

    expect(await inQueue()).toMatchObject({ status: "CONFLICT", sync_status: "conflict", error_message: refused.error });
    expect((await inQueue()).payload.actualAmount).toBe(1500);
    const bill = await dexieDB.table("bills").get(billId);
    expect(bill.server_id ?? bill.serverId ?? null).toBeNull();
    expect(bill.sync_status).not.toBe("synced");
    expect(await dexieDB.table("id_mappings").count()).toBe(known.length);
  });

  it("shows the owner both versions, once", async () => {
    await cycle();
    const [review, ...more] = await dexieDB.table("sync_conflicts").toArray();
    expect(more).toEqual([]);
    expect(review).toMatchObject({ entity_type: "bill", source_event_id: eventId, server_conflict_id: refused.result.conflict_id, resolution: "unresolved" });
    expect([review.local_snapshot.actualAmount, review.server_snapshot.actualAmount]).toEqual([1500, 1000]);
    expect(await readSyncQueueCounts()).toMatchObject({ pending: 0, failed: 0, conflict: 1, totalBlocking: 1 });
  });

  it("is not sent again by the next sync cycles", async () => {
    await cycle();
    await cycle();
    await cycle();
    expect(pushes).toHaveLength(1);
    expect(JSON.stringify(pushes[0])).toContain("server-product");
    expect(await inQueue()).toMatchObject({ status: "CONFLICT", retry_count: 0 });
  });

  it("tells the shopkeeper what happened in the server's own words", () => {
    expect(userSafeSyncReason((key) => key, refused.error)).toBe(refused.error);
  });

  it("does not hold up the next bill", async () => {
    await cycle();
    const other = await inQueue();
    await dexieDB.table("sync_outbox").put({ ...other, op_id: "event-2", clientEventId: "event-2", entity_id: "bill_local_2", payload: { ...queued.payload, localBillId: "bill_local_2", clientBillId: "bill_local_2" }, status: "PENDING", sync_status: "pending_sync" });
    respond = () => ({ success: true, data: { results: [{ clientEventId: "event-2", eventId: "event-2", type: "CREATE_BILL", status: "synced", success: true, serverId: "server-bill-2", result: { billId: "server-bill-2", localBillId: "bill_local_2" } }], idMappings: {} } });
    expect(await cycle()).toMatchObject({ pushed: 1, conflicts: 0 });
    expect(await dexieDB.table("sync_outbox").get("event-2")).toMatchObject({ status: "SYNCED" });
    expect(await inQueue()).toMatchObject({ status: "CONFLICT" });
  });

  it("would have been settled by the answer the server used to give", async () => {
    respond = () => ({ success: true, data: { results: [{ clientEventId: eventId, eventId, type: "CREATE_BILL", status: "duplicate", success: true, code: "ALREADY_SYNCED", serverId: "server-bill-1", result: { billId: "server-bill-1", localBillId: billId, grandTotal: 1000 } }], idMappings: {} } });
    expect(await cycle()).toMatchObject({ pushed: 1, conflicts: 0 });
    expect(await inQueue()).toMatchObject({ status: "SYNCED" });
  });

  it("is still in front of the owner after the till has pulled the first bill", async () => {
    await cycle();
    await dexieDB.table("bills").update(billId, { server_id: "server-bill-1", grandTotal: 1000 });
    await cycle();
    expect(pushes).toHaveLength(1);
    expect(await readSyncQueueCounts()).toMatchObject({ conflict: 1, totalBlocking: 1 });
  });

  // `repairStaleSyncedBillOutboxFailures` marks any CREATE_BILL as synced once its bill has a
  // server id, a parked one too. The review above stays open, but the queue row reads SYNCED.
  it.todo("keeps the queue row parked too, once the till has pulled the first bill");
});
