import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * After the server refuses a purchase edit or delete, the till that sent it must
 * show the server's figures again.
 *
 * It used to keep its own. The edited row stayed pinned, the server's rows for that
 * purchase were ignored for good, and redoing the change sent the same out-of-date
 * `match`, so it was refused again: the owner had to walk to another counter.
 *
 * The till's own purchase, push, pull and report code runs here on a real Dexie
 * database (fake-indexeddb). Only the network is replaced, with the answers
 * `buildSyncResult` and `pullBySequence` give.
 */

const scope = { tenant_id: "shop-a", store_id: "shop-a", device_id: "till-1" };
vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => scope,
}));
const api = vi.hoisted(() => ({ syncPush: vi.fn(), syncPull: vi.fn() }));
vi.mock("@/features/core/sync/api", async (original) => ({
  ...await original<typeof import("@/features/core/sync/api")>(),
  syncPush: api.syncPush,
  syncPull: api.syncPull,
  acknowledgeSyncSequence: vi.fn(async () => ({})),
  reportSyncConflict: vi.fn(async () => { throw new Error("offline"); }),
}));

import { dexieDB, offlineDB, type PendingSyncEvent } from "@/lib/offline/db";
import { FinancialAggregationService } from "@/features/core/finance/services/FinancialAggregationService";
import { deletePurchaseLocal, recordPurchasePaymentLocal, updatePurchaseLocal } from "@/features/core/purchases/local-actions";
import { clearablePurchaseRefusals } from "@/features/core/sync/purchase-acknowledgement";
import { pullServerChanges } from "@/features/core/sync/sync-pull";
import { pushPendingOutboxOperations } from "@/features/core/sync/sync-push";
import { syncReviewRows } from "@/features/core/sync/sync-health";
import { readSyncQueueCounts, repairResolvedSyncStatusNoise } from "@/features/core/sync/sync-status-repair";

type Row = Record<string, unknown>;
type Money = { bill: number; paid: number };
type Answer = (event: Row) => Row;

const BOUGHT_AT = "2026-12-20T09:00:00.000Z";
const statusOf = ({ bill, paid }: Money) => (bill <= paid ? "paid" : paid > 0 ? "partial" : "due");

/** The server's copy of one purchase and of the stock movement it made. A movement's quantity is `changeBaseQty` there; `quantityDelta` is this till's own name for it, which the server never sends. */
function serverRows({ bill, paid }: Money, { id = "P1", stockId = "S1", quantity = 2, ...extra }: Row = {}): Row[] {
  const shared = { shopId: "shop-a", productId: "sugar", supplierName: "Acme Traders", invoiceNumber: "INV-1", purchasePaidAmount: paid, purchaseDueAmount: bill - paid, purchasePaymentStatus: statusOf({ bill, paid }), purchasePaymentMode: paid > 0 ? "cash" : null, createdAt: BOUGHT_AT, updatedAt: new Date().toISOString(), ...extra };
  return [
    { entity_type: "purchase_history", entity: { ...shared, id, billAmount: bill, qtyBase: 2 } },
    { entity_type: "stock_ledger", entity: { ...shared, id: stockId, action: "purchase", sourceType: "purchase", sourceId: id, purchaseBillAmount: bill, changeBaseQty: quantity } },
  ];
}

let sequence = 0;
async function pull(...changes: Row[]) {
  sequence += 1;
  api.syncPull.mockResolvedValueOnce({
    changes: changes.map((change) => ({ operation_type: "update", entity_id: (change.entity as Row).id, change_id: String(sequence), server_version: String(sequence), deleted_at: null, ...change })),
    sync: { protocol: "server_sequence_v2", hasMore: false, nextCursor: String(sequence), nextServerSeq: String(sequence) },
  });
  return pullServerChanges();
}

const accepted: Answer = (event) => ({ clientEventId: event.clientEventId, eventId: event.clientEventId, status: "synced", success: true, serverId: "P1", purchaseHistoryId: "P1", result: { type: event.type, purchaseHistoryId: "P1" } });
const unavailable: Answer = (event) => ({ clientEventId: event.clientEventId, eventId: event.clientEventId, status: "failed", success: false, code: "SERVER_ERROR", error: "Try again", result: { code: "SERVER_ERROR", retryable: true } });
const denied: Answer = (event) => ({ clientEventId: event.clientEventId, eventId: event.clientEventId, status: "failed", success: false, code: "PERMISSION_DENIED", error: "Owner PIN is wrong", result: { code: "PERMISSION_DENIED", retryable: false } });
const refused = (code: string, message: string, snapshot: Row = {}): Answer => (event) => {
  const conflict = { id: `review-${event.clientEventId}`, source_event_id: event.clientEventId, reason_code: code, message, status: "open", version: 1, server_version: "9", server_snapshot: { purchaseHistoryIds: ["P1"], stockLedgerIds: ["S1"], unknownReferences: [], ...snapshot } };
  return { clientEventId: event.clientEventId, eventId: event.clientEventId, status: "conflict", success: false, code, error: message, result: { code, retryable: false, conflict, conflict_id: conflict.id } };
};
const figures = (money: Money) => ({ billAmount: money.bill, purchasePaidAmount: money.paid, purchaseDueAmount: money.bill - money.paid, purchasePaymentStatus: statusOf(money) });
const changedTo = (money: Money) => refused("PURCHASE_BILL_CHANGED", `Not saved: this bill is now ₹${money.bill} with ₹${money.paid} paid and ₹${money.bill - money.paid} due. Make the change on a counter that shows these figures.`, figures(money));
const unclear = refused("PURCHASE_BILL_UNCLEAR", "This change names more than one purchase, so it is not clear which purchase to change. Check the purchase bills, then make the change again.", { purchaseHistoryIds: ["P1", "P2"] });

/** Pushes what is queued; the answers are given in the order the changes were made. */
async function push(...answers: Answer[]) {
  api.syncPush.mockImplementationOnce(async ({ operations }: { operations: Row[] }) => ({ results: operations.map((event, index) => answers[index](event)) }));
  return pushPendingOutboxOperations();
}

const shown = async () => (await FinancialAggregationService.buildSnapshot()).supplierDueRows;
const shownMoney = async () => (await shown()).map(({ amount, paid, due, status }) => ({ amount, paid, due, status }));
const events = async (status?: string) => (await dexieDB.sync_outbox.toArray()).filter((event) => !status || event.status === status) as PendingSyncEvent[];

async function edit(changes: { amount?: number; paid?: number; quantity?: number; invoiceNumber?: string; supplierName?: string }) {
  const [row] = await shown();
  const amount = changes.amount ?? row.amount;
  const paid = changes.paid ?? row.paid;
  await updatePurchaseLocal(row, { supplierName: row.supplierName, invoiceNumber: row.invoiceNumber, paymentMode: "cash", status: "due", ownerPin: "1234", due: amount - paid, ...changes, amount, paid });
}
const stock = async () => (await dexieDB.products.get("sugar"))?.stockBaseQty;
/** A movement's quantity as the till's screens read it: its own name first, then the server's. */
const quantity = async (id = "S1") => { const row = await dexieDB.inventory_movements.get(id) as unknown as Row; return row.quantityDelta ?? row.quantity_delta ?? row.changeBaseQty; };
/** The server's own count for the product, which a pull brings after any stock change. */
const count = (stockBaseQty: number) => ({ entity_type: "product", entity: { id: "sugar", shopId: "shop-a", name: "Sugar", baseUnit: "piece", stockBaseQty, updatedAt: new Date().toISOString() } });
const tables = [dexieDB.purchase_bills, dexieDB.inventory_movements];
const rows = async () => (await Promise.all(tables.map((table) => table.toArray()))).flat() as Row[];
const markers = async () => (await rows()).flatMap((row) => Object.keys(row).filter((key) => /^local_?purchase/i.test(key)));
const remove = async () => deletePurchaseLocal((await shown())[0], { ownerPin: "1234", reason: "Entered twice" });

const DUE = { amount: 1000, paid: 0, due: 1000, status: "due" };
const PAID_250 = { amount: 1000, paid: 250, due: 750, status: "partial" };

beforeEach(async () => {
  vi.clearAllMocks();
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
  await dexieDB.open();
  await dexieDB.products.put({ ...scope, id: "sugar", server_id: "sugar", name: "Sugar", baseUnit: "piece", unit: "piece", stockBaseQty: 10, created_at: BOUGHT_AT, updated_at: BOUGHT_AT, sync_status: "synced" } as never);
  await pull(...serverRows({ bill: 1000, paid: 0 }));
  expect(await shownMoney()).toEqual([DUE]);
});
afterEach(async () => { dexieDB.close(); await Dexie.delete(dexieDB.name); });

describe("a purchase change the server refused", () => {
  it("shows the server's bill, paid and due after an edit, and accepts it when redone there", async () => {
    await edit({ amount: 1200 });
    // Another counter pays ₹250. This till is still waiting, so it keeps its own edit.
    await pull(...serverRows({ bill: 1000, paid: 250 }));
    expect(await shownMoney()).toEqual([{ amount: 1200, paid: 0, due: 1200, status: "due" }]);

    expect(await push(changedTo({ bill: 1000, paid: 250 }))).toMatchObject({ conflicts: 1 });
    expect(await shownMoney()).toEqual([PAID_250]);
    expect(await readSyncQueueCounts()).toMatchObject({ conflict: 1, totalBlocking: 1 });

    await edit({ amount: 1200 });
    const [redone] = await events("PENDING");
    expect(redone.payload.match).toMatchObject({ billAmount: 1000, purchasePaidAmount: 250, purchaseDueAmount: 750 });
    expect(redone.payload).toMatchObject({ billAmount: 1200, purchasePaidAmount: 250, purchaseDueAmount: 950 });
    await push(accepted);
    await pull(...serverRows({ bill: 1200, paid: 250 }));
    expect(await shownMoney()).toEqual([{ amount: 1200, paid: 250, due: 950, status: "partial" }]);
    // The first, refused attempt is still there for the owner to look at.
    expect(await readSyncQueueCounts()).toMatchObject({ conflict: 1, totalBlocking: 1 });
  });

  it("brings a purchase back after its delete is refused", async () => {
    await remove();
    expect(await shown()).toEqual([]);
    await push(unclear);
    expect(await shownMoney()).toEqual([DUE]);
    expect(await readSyncQueueCounts()).toMatchObject({ conflict: 1 });
  });

  it("takes back a quantity change, and its stock, when the refusal carries no figures", async () => {
    await edit({ quantity: 5, amount: 2500 });
    expect(await stock()).toBe(13);
    await edit({ quantity: 6 });
    expect(await stock()).toBe(14);
    await push(unclear, unclear);
    expect(await shownMoney()).toEqual([DUE]);
    expect(await stock()).toBe(10);
    expect(await quantity()).toBe(2);
    expect(await markers()).toEqual([]);
  });

  it("leaves the stock alone once the server's own count has come in", async () => {
    await edit({ quantity: 5 });
    await pull({ entity_type: "product", entity: { id: "sugar", shopId: "shop-a", name: "Sugar", baseUnit: "piece", stockBaseQty: 7, updatedAt: "2026-12-26T09:00:00.000Z" } });
    expect(await stock()).toBe(7);
    await push(unclear);
    expect(await stock()).toBe(7);
  });

  it.each([["waiting for the server", unavailable, "PENDING"], ["turned away for a wrong PIN", denied, "FAILED"]])("keeps an edit that is %s", async (_why, answer, status) => {
    await edit({ amount: 1200, paid: 100 });
    await push(answer);
    await pull(...serverRows({ bill: 1000, paid: 250 }));
    await repairResolvedSyncStatusNoise();
    expect(await events(status)).toHaveLength(1);
    expect(await shownMoney()).toEqual([{ amount: 1200, paid: 100, due: 1100, status: "partial" }]);
    expect(await readSyncQueueCounts()).toMatchObject({ conflict: 0 });
  });

  it("waits for a later payment to settle before it lets a refused edit go", async () => {
    await edit({ amount: 1200 });
    await recordPurchasePaymentLocal((await shown())[0], { amount: 100, mode: "cash" });
    await push(changedTo({ bill: 1000, paid: 250 }), unavailable);
    expect(await shownMoney()).toEqual([{ amount: 1200, paid: 100, due: 1100, status: "partial" }]);

    await dexieDB.sync_outbox.toCollection().modify({ next_retry_at: null });
    await push(accepted);
    await pull(...serverRows({ bill: 1000, paid: 350 }));
    expect(await shownMoney()).toEqual([{ amount: 1000, paid: 350, due: 650, status: "partial" }]);
  });

  it("does not put a refusal's figures over newer ones the pull has brought", async () => {
    await edit({ amount: 1200 });
    await recordPurchasePaymentLocal((await shown())[0], { amount: 100, mode: "cash" });
    await push(changedTo({ bill: 1000, paid: 250 }), unavailable);
    sequence = 20;
    await pull(...serverRows({ bill: 1000, paid: 600 }));
    await dexieDB.sync_outbox.toCollection().modify({ next_retry_at: null });
    await push(accepted);
    expect(await shownMoney()).toEqual([{ amount: 1000, paid: 600, due: 400, status: "partial" }]);
  });

  it("finishes on the next sync if the till closed between the refusal and the release", async () => {
    await edit({ amount: 1200 });
    const pinned = await Promise.all(tables.map((table) => table.toArray()));
    await push(changedTo({ bill: 1000, paid: 250 }));
    await Promise.all(tables.map((table, index) => table.bulkPut(pinned[index] as never)));
    expect((await shownMoney())[0].amount).toBe(1200);
    await repairResolvedSyncStatusNoise();
    expect(await shownMoney()).toEqual([PAID_250]);
  });

  it("gives a look-alike purchase its own figures back, not the ones in the refusal", async () => {
    await pull(...serverRows({ bill: 1000, paid: 0 }, { id: "P2", stockId: "S2" }));
    await edit({ amount: 1200 });
    await push(changedTo({ bill: 1000, paid: 250 }));
    const paid = Object.fromEntries((await rows()).map((row) => [row.id, row.purchasePaidAmount]));
    expect(paid).toEqual({ P1: 250, S1: 250, P2: 0, S2: 0 });
  });

  it("drops a purchase that was deleted on another counter", async () => {
    await edit({ amount: 1200 });
    await push(refused("PURCHASE_BILL_CHANGED", "Not saved: this bill has been deleted. Enter it again if it is still needed.", { ...figures({ bill: 1000, paid: 0 }), purchasePaymentStatus: "deleted" }));
    expect(await shown()).toEqual([]);
    expect(await readSyncQueueCounts()).toMatchObject({ conflict: 1 });
  });

  it("lets go of an accepted edit even though an earlier one was refused", async () => {
    await edit({ amount: 1200 });
    await push(changedTo({ bill: 1000, paid: 250 }));
    await edit({ amount: 1300 });
    expect(await markers()).not.toEqual([]);
    await push(accepted);
    expect(await markers()).toEqual([]);
    expect(await shownMoney()).toEqual([{ amount: 1300, paid: 250, due: 1050, status: "partial" }]);
  });

  describe("on a purchase changed before this till was updated", () => {
    const forget = async () => {
      for (const table of tables) await table.toCollection().modify((row: Row) => { delete row.local_purchase_base; delete row.local_purchase_operations; });
    };

    it("uses the refusal's figures", async () => {
      await edit({ amount: 1200 });
      await forget();
      await push(changedTo({ bill: 1000, paid: 250 }));
      expect(await shownMoney()).toEqual([PAID_250]);
    });

    it("uses the next copy the server sends when the refusal has none", async () => {
      await edit({ amount: 1200 });
      await forget();
      await push(unclear);
      expect((await shownMoney())[0].amount).toBe(1200);
      await pull(...serverRows({ bill: 1000, paid: 250 }));
      await repairResolvedSyncStatusNoise();
      expect(await shownMoney()).toEqual([PAID_250]);
    });
  });

  it("still pairs a purchase with its stock after another counter changes a bill this one had edited", async () => {
    await edit({ amount: 1200 });
    await push(accepted);
    await pull(...serverRows({ bill: 1500, paid: 250 }));
    expect(await shownMoney()).toEqual([{ amount: 1500, paid: 250, due: 1250, status: "partial" }]);
    await edit({ amount: 1600 });
    const [redone] = await events("PENDING");
    expect(redone.payload).toMatchObject({ purchaseHistoryId: "P1", stockLedgerId: "S1", match: { billAmount: 1500, purchasePaidAmount: 250 } });
  });

  it("keeps the server's code with the review, so its reason can be shown", async () => {
    await edit({ amount: 1200 });
    await push(changedTo({ bill: 1000, paid: 250 }));
    const review = { reason_code: "PURCHASE_BILL_CHANGED", error_message: expect.stringContaining("₹250 paid") };
    expect(await dexieDB.sync_conflicts.toArray()).toMatchObject([review]);
    // "Leave it" on the backup page closes this row. The change is still refused, and still listed.
    await dexieDB.sync_conflicts.toCollection().modify({ resolution: "ignored_by_owner", sync_status: "synced" });
    expect(syncReviewRows(await events() as never[], await dexieDB.sync_conflicts.toArray() as never[])).toMatchObject([review]);
  });

  describe("clearing it from review", () => {
    const clearable = async () => [...await clearablePurchaseRefusals()];

    it("is offered once the server's figures are back, and leaves the purchase alone", async () => {
      await edit({ amount: 1200 });
      const [{ clientEventId }] = await events();
      expect(await clearable()).toEqual([]);
      await push(changedTo({ bill: 1000, paid: 250 }));
      expect(await clearable()).toEqual([clientEventId]);

      // What the backup page does when the owner presses the button.
      await dexieDB.sync_conflicts.toCollection().modify({ resolution: "dismiss", sync_status: "synced" });
      await offlineDB.removePendingEvent(clientEventId);
      await repairResolvedSyncStatusNoise();
      expect(await readSyncQueueCounts()).toMatchObject({ conflict: 0, retryable: 0, totalBlocking: 0 });
      expect(await shownMoney()).toEqual([PAID_250]);
    });

    it("clears the old refusal without touching the redone change that is still waiting", async () => {
      await edit({ amount: 1200 });
      const [first] = await events();
      await push(changedTo({ bill: 1000, paid: 250 }));
      await edit({ amount: 1300 });
      expect(await clearable()).toEqual([first.clientEventId]);
      await offlineDB.removePendingEvent(first.clientEventId);
      await push(accepted);
      expect(await shownMoney()).toEqual([{ amount: 1300, paid: 250, due: 1050, status: "partial" }]);
    });

    it("waits while a later payment keeps the refused figures on screen", async () => {
      await edit({ amount: 1200 });
      await recordPurchasePaymentLocal((await shown())[0], { amount: 100, mode: "cash" });
      await push(changedTo({ bill: 1000, paid: 250 }), unavailable);
      expect((await shownMoney())[0].amount).toBe(1200);
      expect(await clearable()).toEqual([]);
      await dexieDB.sync_outbox.toCollection().modify({ next_retry_at: null });
      await push(accepted);
      expect(await clearable()).toHaveLength(1);
    });

    it("is only for a refused edit or delete, not for money or stock the server lacks", async () => {
      await edit({ amount: 1200 });
      await recordPurchasePaymentLocal((await shown())[0], { amount: 100, mode: "cash" });
      await push(changedTo({ bill: 1000, paid: 250 }), refused("SUPPLIER_PAYMENT_PURCHASE_NOT_FOUND", "This payment names a purchase that this shop does not have."));
      // Both were refused, so the row has let go of both. A new purchase never had a row to hold.
      expect(await markers()).toEqual([]);
      const first = (await events()).find((event) => event.operation_type === "UPDATE_PURCHASE_BILL")!;
      await dexieDB.sync_outbox.put({ ...first, clientEventId: "new-purchase", op_id: "new-purchase", operation_type: "STOCK_PURCHASE" });
      expect(await events("CONFLICT")).toHaveLength(3);
      expect(await clearable()).toEqual([first.clientEventId]);

      await dexieDB.sync_outbox.update(first.clientEventId, { status: "FAILED" });
      expect(await clearable()).toEqual([]);
    });
  });
});

/**
 * The till moves its own stock by the difference an edit makes, without waiting for
 * the server's count. It read the old quantity under its own name only, so a purchase
 * the server had sent counted as 0 and the whole new quantity was added: 2 to 5
 * pieces took 12 to 17 instead of 15.
 */
describe("the stock after a quantity edit", () => {
  it.each([["up", [5], 13], ["down", [1], 9], ["twice", [5, 3], 11], ["there and back", [5, 2], 10]] as [string, number[], number][])("moves by the difference when a pulled purchase goes %s", async (_way, edits, expected) => {
    for (const each of edits) await edit({ quantity: each });
    expect(await stock()).toBe(expected);
    expect(await quantity()).toBe(edits.at(-1));
    // The server is told the quantity itself, never a difference.
    expect((await events("PENDING")).map((event) => event.payload.quantity).sort()).toEqual([...edits].sort());
  });

  it.each([["up", [5]], ["down", [1]], ["twice", [5, 3]]] as [string, number[]][])("is given back exactly when an edit %s is refused, and moves by the difference when redone", async (_way, edits) => {
    for (const each of edits) await edit({ quantity: each });
    await push(...edits.map(() => unclear));
    expect(await stock()).toBe(10);
    expect(await quantity()).toBe(2);
    await edit({ quantity: 6 });
    expect(await stock()).toBe(14);
  });

  it("moves by the difference again after an accepted edit, before and after the server's copy of it arrives", async () => {
    await edit({ quantity: 5 });
    await push(accepted);
    expect(await markers()).toEqual([]);
    await edit({ quantity: 6 });
    expect(await stock()).toBe(14);
    await push(accepted);
    await pull(...serverRows({ bill: 1000, paid: 0 }, { quantity: 6 }), count(14));
    await edit({ quantity: 4 });
    expect(await stock()).toBe(12);
  });

  it("starts from another counter's quantity once that has come in, even on a purchase edited here before", async () => {
    await edit({ quantity: 5 });
    await push(accepted);
    await pull(...serverRows({ bill: 1000, paid: 0 }, { quantity: 8 }), count(16));
    expect(await quantity()).toBe(8);
    await edit({ quantity: 9 });
    expect(await stock()).toBe(17);
  });

  it("goes back to another counter's quantity when the edit here is refused", async () => {
    await edit({ quantity: 5 });
    await push(accepted);
    await edit({ quantity: 6 });
    await pull(...serverRows({ bill: 1000, paid: 0 }, { quantity: 8 }), count(16));
    expect(await quantity()).toBe(6);
    await push(unclear);
    expect(await quantity()).toBe(8);
    expect(await stock()).toBe(16);
  });

  it.each([14, 16])("keeps the server count of %i even if it arrived in the same millisecond as the edit", async (units) => {
    await edit({ quantity: 6 });
    expect(await stock()).toBe(14);
    const updatedAt = (await dexieDB.products.get("sugar"))!.updated_at;
    const product = count(units);
    await pull(...serverRows({ bill: 1000, paid: 0 }, { quantity: 8 }), {
      ...product, entity: { ...product.entity, updatedAt },
    });
    expect(await stock()).toBe(units);
    await push(unclear);
    expect(await quantity()).toBe(8);
    expect(await stock()).toBe(units);
    expect(await markers()).toEqual([]);
  });

  it("moves by the difference on a purchase pulled before this till was updated", async () => {
    await dexieDB.inventory_movements.toCollection().modify((row: Row) => { delete row.quantityDelta; delete row.quantity_delta; });
    await edit({ quantity: 5 });
    expect(await stock()).toBe(13);
  });

  describe("on a purchase made on this till", () => {
    /** Two pieces, saved here and not yet sent: the row has the till's own name for the quantity only. */
    const buyHere = async () => {
      await dexieDB.purchase_bills.clear();
      await dexieDB.inventory_movements.clear();
      await dexieDB.inventory_movements.put({ ...scope, id: "local-1", local_id: "local-1", productId: "sugar", product_id: "sugar", type: "purchase", action: "purchase", unit: "piece", quantityDelta: 2, quantity_delta: 2, supplierName: "Acme Traders", supplier_name: "Acme Traders", invoiceNumber: "INV-1", invoice_number: "INV-1", ...figures({ bill: 1000, paid: 0 }), createdAt: BOUGHT_AT, created_at: BOUGHT_AT, updated_at: BOUGHT_AT, sync_status: "pending_sync" } as never);
    };
    /** The server's copy of that purchase as it was first saved, matched to it by the till's own id. */
    const echo = (changes: Row = {}) => { const [, movement] = serverRows({ bill: 1000, paid: 0 }, changes); return { ...movement, entity: { ...movement.entity as Row, localId: "local-1" } }; };

    it("moves by the difference before it is sent", async () => {
      await buyHere();
      await edit({ quantity: 5 });
      expect(await stock()).toBe(13);
      await edit({ quantity: 1 });
      expect(await stock()).toBe(9);
    });

    it("keeps a waiting edit's quantity when the server's copy of the first save arrives", async () => {
      await buyHere();
      await edit({ quantity: 5 });
      await pull(echo());
      expect(await quantity()).toBe(5);
      await edit({ quantity: 6 });
      expect(await stock()).toBe(14);
    });

    it("starts from another counter's quantity once that has come in", async () => {
      await buyHere();
      await pull(echo());
      await pull(echo({ quantity: 8 }), count(16));
      await edit({ quantity: 9 });
      expect(await stock()).toBe(17);
    });
  });
});
