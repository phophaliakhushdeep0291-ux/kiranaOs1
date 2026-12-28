import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const scope = { tenant_id: "shop-1", store_id: "store-1", device_id: "old-till" };
vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => ({ ...scope }),
}));

import { dexieDB as db } from "@/lib/offline/db";
import {
  createEncryptedLocalBackup, LOCAL_BACKUP_CONFIRMATION, previewEncryptedLocalBackup,
  restoreEncryptedLocalBackup,
} from "@/features/core/recovery/local-backup";

const passphrase = "local recovery test only";
const backup = async () => (await createEncryptedLocalBackup(passphrase)).blob;
const restore = (file: Blob, replaceExisting = true) => restoreEncryptedLocalBackup(file, passphrase, {
  confirmation: LOCAL_BACKUP_CONFIRMATION, replaceExisting,
});
const put = (name: string, row: Record<string, unknown>) => db.table(name).put({ ...scope, ...row });
const sale = {
  clientEventId: "event-1", op_id: "event-1", operation_type: "CREATE_BILL", type: "CREATE_BILL",
  entity_type: "bill", entity_id: "bill-1", idempotency_key: "stable-sale-1",
  client_created_at: "2026-12-01T10:00:00.000Z", payload: { clientBillId: "bill-1", grandTotal: 240.75 },
};
async function resetTill() {
  db.close();
  await Dexie.delete(db.name);
  await db.open();
}

beforeEach(async () => {
  vi.stubGlobal("window", new EventTarget());
  scope.device_id = "old-till";
  await resetTill();
});
afterEach(async () => {
  vi.restoreAllMocks();
  db.close();
  await Dexie.delete(db.name);
  vi.unstubAllGlobals();
});

it("restores a split sale and interrupted push to an empty replacement till", async () => {
  await put("products", { id: "rice", stockBaseQty: 17.5 });
  await put("customers", { id: "buyer", udharAmount: 140.50 });
  await put("bills", { id: "bill-1", customerId: "buyer", grandTotal: 240.75, creditAmount: 140.50 });
  await put("bill_items", { id: "line", billId: "bill-1", productId: "rice", quantity: 3 });
  await put("inventory_movements", { id: "move", productId: "rice", quantityDelta: -3 });
  await put("payments", { id: "cash", billId: "bill-1", amount: 100.25 });
  await put("customer_ledger", { id: "debit", customerId: "buyer", amount: 140.50 });
  await put("sync_outbox", { ...sale, status: "SYNCING", sync_status: "syncing" });
  const file = await backup();
  await resetTill();
  scope.device_id = "new-till";
  expect(await previewEncryptedLocalBackup(file, passphrase)).toMatchObject({ totalRows: 8, pendingSyncCount: 1 });
  expect(await restore(file, false)).toMatchObject({ restoredRows: 8 });
  db.close();
  await db.open();
  expect(await db.products.get("rice")).toMatchObject({ stockBaseQty: 17.5 });
  expect(await db.customers.get("buyer")).toMatchObject({ udharAmount: 140.50 });
  expect(await db.bills.get("bill-1")).toMatchObject({ grandTotal: 240.75, creditAmount: 140.50 });
  expect(await db.bill_items.get("line")).toMatchObject({ quantity: 3 });
  expect(await db.inventory_movements.get("move")).toMatchObject({ quantityDelta: -3 });
  expect(await db.payments.get("cash")).toMatchObject({ amount: 100.25 });
  expect(await db.customer_ledger.get("debit")).toMatchObject({ amount: 140.50 });
  expect(await db.sync_outbox.toArray()).toMatchObject([{
    ...sale, device_id: "new-till", restored_from_device_id: "old-till", status: "PENDING", sync_status: "pending_sync",
  }]);
});

it("protects a sale queued after the backup preview even with replace enabled", async () => {
  await put("products", { id: "rice", stockBaseQty: 20.5 });
  const file = await backup();
  await previewEncryptedLocalBackup(file, passphrase);
  await put("products", { id: "rice", stockBaseQty: 17.5 });
  await put("bills", { id: "bill-1", grandTotal: 240.75 });
  await put("sync_outbox", { ...sale, status: "PENDING", sync_status: "pending_sync" });
  await expect(restore(file)).rejects.toThrow(/unsynced/i);
  expect(await db.products.get("rice")).toMatchObject({ stockBaseQty: 17.5 });
  expect(await db.bills.count()).toBe(1);
  expect(await db.sync_outbox.get("event-1")).toMatchObject(sale);
});

it("aborts the whole restore if a backup key is already in use outside the shop", async () => {
  await put("products", { id: "rice", stockBaseQty: 20.5 });
  await put("sync_outbox", { ...sale, status: "PENDING" });
  const file = await backup();
  await resetTill();
  await put("products", { id: "rice", stockBaseQty: 15 });
  await put("sync_outbox", { ...sale, tenant_id: "shop-2", store_id: "store-2", status: "FAILED" });
  await expect(restore(file)).rejects.toThrow();
  expect(await db.products.get("rice")).toMatchObject({ stockBaseQty: 15 });
  expect(await db.sync_outbox.get("event-1")).toMatchObject({ tenant_id: "shop-2", status: "FAILED" });
});

it("captures inventory and the queue on the same side of a concurrent sale", async () => {
  await put("products", { id: "rice", stockBaseQty: 20.5 });
  const products = db.tables.find((table) => table.name === "products")!;
  const readProducts = products.toArray.bind(products);
  let write: Promise<void> | undefined;
  vi.spyOn(products, "toArray").mockImplementationOnce(async () => {
    const result = await readProducts();
    // Schedule another till tab's atomic write between the export's two reads.
    write = Dexie.ignoreTransaction(() => db.transaction("rw", db.products, db.sync_outbox, async () => {
      await put("products", { id: "rice", stockBaseQty: 17.5 });
      await put("sync_outbox", { ...sale, status: "PENDING" });
    }));
    return result;
  });
  const file = await backup();
  expect(write).toBeDefined();
  await write;
  expect(await db.sync_outbox.count()).toBe(1);
  await resetTill();
  await restore(file, false);
  expect(await db.products.get("rice")).toMatchObject({ stockBaseQty: 20.5 });
  expect(await db.sync_outbox.count()).toBe(0);
});
