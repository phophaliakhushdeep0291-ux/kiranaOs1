import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => ({ tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" }),
}));
vi.mock("@/lib/offline/instant-cache", async (original) => ({
  ...await original<typeof import("@/lib/offline/instant-cache")>(),
  readInstantCache: (_key: string, fallback: unknown) => fallback,
  writeInstantCache: vi.fn(),
  emitLocalDataChanged: vi.fn(),
}));
const syncPush = vi.hoisted(() => vi.fn());
vi.mock("@/features/core/sync/api", () => ({ syncPush }));

import { dexieDB } from "@/lib/offline/db";
import { createExchangeLocalFirst } from "@/features/core/returns/exchange";
import { replaceReferencesMany } from "@/features/core/sync/sync-id-mapping";
import { pushPendingOutboxOperations } from "@/features/core/sync/sync-push";

const item = { name: "Shirt", productId: "sku", quantity: 1, ratePerRateUnit: 50, enteredUnit: "piece", gstRate: 0 };
const exchange = () => createExchangeLocalFirst({
  items: [item], refundMode: "cash", ownerPin: "1234", reason: "Size exchange",
}, [{ ...item, quantity: 2 }], "test-x");

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  syncPush.mockReset();
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
  await dexieDB.open();
  await dexieDB.table("products").put({
    tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a", id: "sku", name: "Shirt",
    stockBaseQty: 10, baseUnit: "piece", defaultPricePerRateUnit: 50, gstRate: 0,
  });
});
afterEach(async () => {
  vi.useRealTimers();
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
});

it("aborts the entire IndexedDB transaction if the second receipt cannot be stored", async () => {
  function rejectSale(_key: unknown, row: Record<string, unknown>) {
    if (row.billType === "normal_sale") throw new Error("Sale write failed");
  }
  dexieDB.bills.hook("creating", rejectSale);
  try {
    await expect(exchange()).rejects.toThrow("Sale write failed");
  } finally {
    dexieDB.bills.hook("creating").unsubscribe(rejectSale);
  }
  for (const table of ["bills", "bill_items", "payments", "inventory_movements", "sync_outbox"]) {
    expect(await dexieDB.table(table).count()).toBe(0);
  }
  expect(await dexieDB.table("products").get("sku")).toMatchObject({ stockBaseQty: 10 });
});

it("retries an incomplete acknowledgement after reload and reconciles the pair once", async () => {
  const { returned, replacement } = await exchange();
  expect(await dexieDB.table("products").get("sku")).toMatchObject({ stockBaseQty: 9 });
  const events = (await dexieDB.sync_outbox.toArray()).filter(e => e.operation_type !== "AUDIT_LOG_APPEND");
  expect(events).toHaveLength(1);
  const [event] = events;
  expect(event.operation_type).toBe("CREATE_EXCHANGE");
  expect(returned.businessDate).toBe(event.client_created_at);
  expect(replacement.businessDate).toBe(event.client_created_at);
  const bill = { ...returned, id: "server-return", billNo: "R-1" };
  const sale = { ...replacement, id: "server-sale", billNo: "S-1" };
  const idMappings = { bills: { [returned.id]: bill.id, [replacement.id]: sale.id } };
  const ack = { eventId: event.clientEventId, success: true, status: "synced" };
  syncPush.mockResolvedValueOnce({ idMappings, results: [{ ...ack, result: { bill } }] });
  const first = await pushPendingOutboxOperations();
  const sent = (i: number) => syncPush.mock.calls[i][0].operations.find((op: Record<string, unknown>) => op.type === "CREATE_EXCHANGE");
  expect(sent(0).payload.replacement.localBillId).toBe(replacement.id);
  expect(first).toMatchObject({ pushed: 0 });
  expect(syncPush).toHaveBeenCalledOnce();
  expect(await dexieDB.id_mappings.count()).toBe(0);
  expect((await dexieDB.bills.toArray()).map(row => row.sync_status)).toEqual(["pending_sync", "pending_sync"]);
  // A pull can learn the server ids before the push has received both receipts.
  await dexieDB.id_mappings.bulkPut(Object.entries(idMappings.bills).map(([local_id, server_id]) => ({
    local_id, server_id, entity_type: "bill", tenant_id: "shop-a", store_id: "store-a", updated_at: new Date().toISOString(),
  })));
  await replaceReferencesMany(new Map(Object.entries(idMappings.bills)));
  dexieDB.close();
  await dexieDB.open();
  vi.setSystemTime(Date.now() + 3600000);
  syncPush.mockResolvedValueOnce({ idMappings, results: [{ ...ack, status: "duplicate", result: { bill, replacement: { bill: sale } } }] });
  expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1, failed: 0 });
  expect(sent(1).payload).toEqual(sent(0).payload);
  expect((await dexieDB.sync_outbox.get(event.op_id))?.status).toBe("SYNCED");
  const active = (await dexieDB.bills.toArray()).filter(row => !row.merged_into_id);
  expect(active.map(row => row.id).sort()).toEqual(["server-return", "server-sale"]);
  expect(active.every(row => row.sync_status === "synced")).toBe(true);
  expect((await dexieDB.sync_outbox.get(event.op_id))?.payload).not.toHaveProperty("ownerPin");
  expect(await dexieDB.table("products").get("sku")).toMatchObject({ stockBaseQty: 9 });
});

it("keeps both receipts visible for review after a server conflict", async () => {
  await exchange();
  const event = (await dexieDB.sync_outbox.toArray()).find(e => e.operation_type === "CREATE_EXCHANGE")!;
  syncPush.mockResolvedValueOnce({ results: [{
    eventId: event.clientEventId, status: "conflict", success: false, error: "Replacement total changed",
  }] });
  expect(await pushPendingOutboxOperations()).toMatchObject({ conflicts: 1 });
  expect((await dexieDB.bills.toArray()).map(row => row.sync_status)).toEqual(["conflict", "conflict"]);
  expect(await dexieDB.id_mappings.count()).toBe(0);
});

it("refuses a changed refund before committing the exchange", async () => {
  await expect(createExchangeLocalFirst({
    items: [item], refundMode: "cash", ownerPin: "1234",
  }, [item], "changed-refund", 49)).rejects.toThrow("refund amount changed");
  expect(await dexieDB.bills.count()).toBe(0);
  expect(await dexieDB.sync_outbox.count()).toBe(0);
});

it("rolls back both local mappings if the second canonical receipt cannot be saved", async () => {
  const { returned, replacement } = await exchange();
  const event = (await dexieDB.sync_outbox.toArray()).find(e => e.operation_type === "CREATE_EXCHANGE")!;
  syncPush.mockResolvedValueOnce({
    idMappings: { bills: { [returned.id]: "server-return", [replacement.id]: "server-sale" } },
    results: [{
      eventId: event.clientEventId, status: "synced", success: true,
      result: { bill: { ...returned, id: "server-return" }, replacement: { bill: { ...replacement, id: "server-sale" } } },
    }],
  });
  function rejectSale(_key: unknown, row: Record<string, unknown>) {
    if (row.id === "server-sale") throw new Error("Receipt write failed");
  }
  dexieDB.bills.hook("creating", rejectSale);
  try {
    expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 0 });
  } finally {
    dexieDB.bills.hook("creating").unsubscribe(rejectSale);
  }
  expect(await dexieDB.id_mappings.count()).toBe(0);
  expect((await dexieDB.bills.toArray()).map(row => row.id).sort()).toEqual([returned.id, replacement.id].sort());
  expect((await dexieDB.sync_outbox.get(event.op_id))?.status).not.toBe("SYNCED");
});
