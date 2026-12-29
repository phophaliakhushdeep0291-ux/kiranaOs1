/**
 * A wrong owner PIN has to be refused before the till changes anything.
 *
 * These actions save locally and sync later, and only the bill cancellation asked
 * the server first. Everywhere else four digits were enough: a cashier typing 0000
 * got "Refund ₹100 via cash", handed the money over, and the refusal turned up
 * later on the Sync Status screen.
 *
 * Real actions over a real (in-memory) IndexedDB; only the server's answer about
 * the PIN is substituted. Every action runs twice: refused, where no table may
 * change, and accepted, which proves the refused run had something to stop.
 */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const verifyOwnerPin = vi.hoisted(() => vi.fn());
vi.mock("@/features/core/settings/api", async (original) => ({
  ...(await original<typeof import("@/features/core/settings/api")>()),
  verifyOwnerPin,
}));
vi.mock("@/lib/offline/context", async (original) => ({
  ...(await original<typeof import("@/lib/offline/context")>()),
  getOfflineScope: () => ({ tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" }),
}));

import { ApiClientError } from "@/lib/api/http";
import { dexieDB } from "@/lib/offline/db";
import { assertOwnerPinBeforeLocalChange, forgetOwnerPinCheck } from "@/features/core/settings/owner-pin-check";
import { cancelBillWithOwnerPinLocalFirst, restoreBillWithOwnerPinLocalFirst, softDeleteBillWithOwnerPinLocalFirst } from "@/features/core/bills/local-actions";
import { editFinalizedBillLocalFirst } from "@/features/core/bills/edit-actions";
import { createBillLocalFirst } from "@/features/core/billing/local-actions";
import { createExchangeLocalFirst } from "@/features/core/returns/exchange";
import { createSaleReturnLocalFirst } from "@/features/core/returns/local-actions";
import { createLedgerAdjustmentLocalFirst } from "@/features/core/ledger/local-actions";
import { recordPaymentLocalFirst, reversePaymentWithOwnerPinLocalFirst } from "@/features/core/payments/local-actions";
import { createProductLocalFirst, deleteProductLocalFirst, importProductsLocalFirst, patchProductLocalFirst, updateProductLocalFirst } from "@/features/core/products/local-actions";
import { runBulkProductDelete } from "@/features/core/products/bulk-delete";
import { deleteCustomerLocalFirst } from "@/features/core/customers/local-actions";
import { deleteSupplierLocalFirst } from "@/features/core/suppliers/local-actions";
import { deleteExpenseLocalFirst, updateExpenseLocalFirst } from "@/features/core/expenses/local-actions";
import { recordDamageLocalFirst, stockCorrectionLocalFirst } from "@/features/core/inventory/local-actions";
import { restoreEntityFromRecycleBinLocalFirst } from "@/features/core/recycle-bin/local-actions";
import { deletePurchaseLocal, listSupplierPaymentsLocal, markPurchasePaidLocal, recordPurchasePaymentLocal, reverseSupplierPaymentLocal } from "@/features/core/purchases/local-actions";

type Json = Record<string, unknown>;
const PIN = "2468";
const refused = () => new ApiClientError("Wrong owner PIN", 403, { code: "OWNER_PIN_INVALID" });
const scope = { tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" };
const stamps = { created_at: "2026-12-25T09:00:00.000Z", updated_at: "2026-12-25T09:00:00.000Z", version: 1, deleted_at: null, sync_status: "synced" };

const put = (table: string, row: Json) => dexieDB.table(table).put({ ...scope, ...stamps, ...row });
const productInput = (name: string) => ({
  name, category: "general", unit: "piece", displayUnit: "piece", baseUnit: "piece", rateUnit: "piece",
  defaultPricePerRateUnit: 100, sellingPrice: 100, minPricePerRateUnit: 0, costPerRateUnit: 60, stockBaseQty: 20,
});
const sale = (extra: Json = {}) => ({
  billType: "normal_sale", gstMode: "inclusive", customerName: "Walk-in",
  items: [{ productId: "p1", name: "Sugar", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 100, gstRate: 0 }],
  payments: [{ mode: "cash", amount: 100 }], ...extra,
}) as never;

/** Everything the till remembers, so "nothing changed" is not limited to the tables we thought of. */
async function snapshot() {
  const all: Json = {};
  for (const table of dexieDB.tables) all[table.name] = await table.toArray();
  return all;
}

async function seedShop() {
  await put("products", { id: "p1", local_id: "p1", server_id: "srv_p1", ...productInput("Sugar") });
  await put("products", { id: "p2", local_id: "p2", server_id: "srv_p2", ...productInput("Tea") });
  await put("customers", { id: "c1", local_id: "c1", server_id: "srv_c1", name: "Ramesh", udharAmount: 0, totalUdhar: 0 });
  await put("customers", { id: "c2", local_id: "c2", server_id: "srv_c2", name: "Suresh", udharAmount: 395, totalUdhar: 395 });
  await put("customer_ledger", { id: "l1", customerId: "c2", customer_id: "c2", type: "CREDIT", source_type: "bill", source_id: "old", amount: 395, balance_after: 395, entry_at: stamps.created_at });
  await put("suppliers", { id: "s1", local_id: "s1", server_id: "srv_s1", name: "Wholesaler" });
  await put("expenses", { id: "e1", local_id: "e1", server_id: "srv_e1", title: "Courier", amount: 200, category: "other", spentAt: stamps.created_at });
  await put("purchase_bills", { id: "pb1", local_id: "pb1", server_id: "srv_pb1", supplierName: "Wholesaler", purchaseBillNo: "INV-1", billAmount: 500, amount: 500, paidAmount: 0, purchasePaidAmount: 0, purchaseDueAmount: 500 });
}
const purchaseRow = { id: "pb1", supplierName: "Wholesaler", invoiceNumber: "INV-1", amount: 500, paid: 0, due: 500, paymentMode: "cash", status: "due", date: stamps.created_at, source: "purchase_bill" } as never;

/** The label, anything the action needs first (done offline, unasked), then the action. */
const ACTIONS: Array<[string, () => Promise<unknown>, (ready: never) => Promise<unknown>]> = [
  ["a refund", async () => undefined, () => createSaleReturnLocalFirst({ items: [{ productId: "p1", name: "Sugar", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 100 }], refundMode: "cash", ownerPin: PIN })],
  ["an exchange", async () => undefined, () => createExchangeLocalFirst(
    { items: sale().items, refundMode: "cash", ownerPin: PIN, reason: "Size exchange" },
    sale().items, "pin-check-exchange",
  )],
  ["an udhar adjustment", async () => undefined, () => createLedgerAdjustmentLocalFirst({ customerId: "c2", amount: -395, ownerPin: PIN, note: "clear it" })],
  ["cancelling a bill", () => createBillLocalFirst(sale()), (bill: { id: string }) => cancelBillWithOwnerPinLocalFirst(bill.id, PIN, "Mistake")],
  ["deleting a bill", () => createBillLocalFirst(sale()), (bill: { id: string }) => softDeleteBillWithOwnerPinLocalFirst(bill.id, PIN, "Mistake")],
  ["restoring a bill", async () => { const bill = await createBillLocalFirst(sale()); return softDeleteBillWithOwnerPinLocalFirst(bill.id, PIN, "Mistake"); }, (bill: { id: string }) => restoreBillWithOwnerPinLocalFirst(bill.id, PIN, "Wrong one")],
  ["editing a finalized bill", () => createBillLocalFirst(sale()), (bill: { id: string }) => editFinalizedBillLocalFirst({ originalBillId: bill.id, ownerPin: PIN, reason: "Wrong price", replacement: sale() })],
  ["a bill with a large discount", async () => undefined, () => createBillLocalFirst(sale({ items: [{ productId: "p1", name: "Sugar", quantity: 10, enteredUnit: "piece", ratePerRateUnit: 100, gstRate: 0 }], discount: 300, payments: [{ mode: "cash", amount: 700 }], ownerPin: PIN, reason: "Regular customer" }))],
  ["reversing a payment", () => recordPaymentLocalFirst("c2", { amount: 100, mode: "cash" } as never), (paid: { paymentId: string }) => reversePaymentWithOwnerPinLocalFirst({ paymentId: paid.paymentId, ownerPin: PIN, reason: "Bounced" })],
  ["creating a product that needed approval", async () => undefined, () => createProductLocalFirst({ ...productInput("Salt"), ownerPin: PIN } as never)],
  ["editing a protected product field", async () => undefined, () => updateProductLocalFirst("p1", { ...productInput("Sugar"), defaultPricePerRateUnit: 90, sellingPrice: 90, ownerPin: PIN } as never)],
  ["patching a protected product field", async () => undefined, () => patchProductLocalFirst("p1", { defaultPricePerRateUnit: 90 }, PIN, "Festival price")],
  ["importing products", async () => undefined, () => importProductsLocalFirst([{ action: "create", rowNumber: 2, input: productInput("Rice") as never }], { fingerprint: "f", fileName: "a.csv", source: "csv", totalRows: 1, skippedRows: 0, errorRows: 0 } as never, { ownerPin: PIN })],
  ["deleting a product", async () => undefined, () => deleteProductLocalFirst("p1", PIN, "Not sold")],
  ["deleting many products", async () => undefined, () => dexieDB.table("products").toArray().then((products) => runBulkProductDelete(products as never, { ownerPin: PIN, reason: "Not sold" }))],
  ["writing off damaged stock", async () => undefined, () => recordDamageLocalFirst({ productId: "p1", quantity: 2, unit: "piece", reason: "Leaked", ownerPin: PIN } as never)],
  ["correcting stock", async () => undefined, () => stockCorrectionLocalFirst({ productId: "p1", quantityDelta: 5, unit: "piece", reason: "Physical count", ownerPin: PIN } as never)],
  ["deleting a customer", async () => undefined, () => deleteCustomerLocalFirst({ id: "c1", ownerPin: PIN, reason: "Duplicate" })],
  ["restoring a customer", () => deleteCustomerLocalFirst({ id: "c1", ownerPin: PIN, reason: "Duplicate" }), () => restoreEntityFromRecycleBinLocalFirst("customer", "c1", PIN, "Not a duplicate")],
  ["deleting a supplier", async () => undefined, () => deleteSupplierLocalFirst({ id: "s1", ownerPin: PIN, reason: "Duplicate" })],
  ["editing an expense", async () => undefined, () => updateExpenseLocalFirst("e1", { title: "Courier", amount: 20 } as never, PIN)],
  ["deleting an expense", async () => undefined, () => deleteExpenseLocalFirst("e1", PIN)],
  ["marking a purchase paid", async () => undefined, () => markPurchasePaidLocal(purchaseRow, "cash", PIN)],
  ["deleting a purchase", async () => undefined, () => deletePurchaseLocal(purchaseRow, { ownerPin: PIN, reason: "Entered twice" })],
  ["reversing a supplier payment", async () => { await recordPurchasePaymentLocal(purchaseRow, { amount: 200, mode: "cash" } as never); return (await listSupplierPaymentsLocal(purchaseRow))[0]; }, (payment: never) => reverseSupplierPaymentLocal(purchaseRow, payment, { reason: "Paid twice", ownerPin: PIN })],
];

const online = (onLine: boolean) => vi.stubGlobal("navigator", { onLine });

beforeEach(async () => {
  verifyOwnerPin.mockReset();
  forgetOwnerPinCheck();
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
  await dexieDB.open();
  await seedShop();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
});

describe.each(ACTIONS)("%s", (_label, prepare, act) => {
  it("changes nothing when the server refuses the PIN, and goes through when it accepts", async () => {
    online(false);
    const ready = await prepare() as never;
    forgetOwnerPinCheck();
    online(true);

    const before = await snapshot();
    verifyOwnerPin.mockRejectedValue(refused());
    await expect(act(ready)).rejects.toThrow("Wrong owner PIN");
    expect(await snapshot()).toEqual(before);
    expect(verifyOwnerPin).toHaveBeenCalledTimes(1);

    forgetOwnerPinCheck();
    verifyOwnerPin.mockReset().mockResolvedValue({ valid: true });
    await act(ready);
    expect(await snapshot()).not.toEqual(before);
    expect(verifyOwnerPin).toHaveBeenCalledTimes(1);
  });
});

describe("the check itself", () => {
  const queuedReturns = async () => (await dexieDB.sync_outbox.toArray()).filter((row) => row.operation_type === "CREATE_SALE_RETURN").length;
  const refund = () => ACTIONS[0][2](undefined as never);

  it.each([
    ["the server cannot be reached", new ApiClientError("API unavailable", 0)],
    ["the request times out", new ApiClientError("Request timed out", 408, { code: "REQUEST_TIMEOUT" })],
    ["the server is failing", new ApiClientError("Bad gateway", 502)],
    ["the connection drops", new TypeError("Failed to fetch")],
  ])("still takes a refund when %s, for the server to decide on reconnect", async (_when, error) => {
    online(true);
    verifyOwnerPin.mockRejectedValue(error);
    await refund();
    expect(await queuedReturns()).toBe(1);
  });

  it("does not ask at all without a connection", async () => {
    online(false);
    await refund();
    expect(await queuedReturns()).toBe(1);
    expect(verifyOwnerPin).not.toHaveBeenCalled();
  });

  it.each([
    ["the PIN is locked", new ApiClientError("Owner PIN temporarily locked", 429, { code: "OWNER_PIN_LOCKED" }), /temporarily locked/],
    ["the shop has no PIN", new ApiClientError("Owner PIN not set yet", 400), /not set yet/],
    ["the answer is not a yes", null, /verification failed/],
  ])("refuses when %s", async (_when, error, message) => {
    online(true);
    if (error) verifyOwnerPin.mockRejectedValue(error);
    else verifyOwnerPin.mockResolvedValue({});
    await expect(refund()).rejects.toThrow(message);
    expect(await queuedReturns()).toBe(0);
  });

  it("spends one guess on a wrong PIN submitted for many rows, and asks again for a different one", async () => {
    online(true);
    verifyOwnerPin.mockRejectedValue(refused());
    const rows = await Promise.allSettled(Array.from({ length: 20 }, () => assertOwnerPinBeforeLocalChange("9999")));
    expect(rows.every((row) => row.status === "rejected")).toBe(true);
    expect(verifyOwnerPin).toHaveBeenCalledTimes(1);

    verifyOwnerPin.mockResolvedValue({ valid: true });
    await assertOwnerPinBeforeLocalChange(PIN);
    expect(verifyOwnerPin).toHaveBeenLastCalledWith(PIN);
    expect(verifyOwnerPin).toHaveBeenCalledTimes(2);
  });

  it("asks again once an earlier yes is a minute old or the PIN has changed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    online(true);
    verifyOwnerPin.mockResolvedValue({ valid: true });
    await assertOwnerPinBeforeLocalChange(PIN);
    vi.setSystemTime(Date.now() + 59_000);
    await assertOwnerPinBeforeLocalChange(PIN);
    expect(verifyOwnerPin).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2_000);
    await assertOwnerPinBeforeLocalChange(PIN);
    expect(verifyOwnerPin).toHaveBeenCalledTimes(2);
    forgetOwnerPinCheck();
    await assertOwnerPinBeforeLocalChange(PIN);
    expect(verifyOwnerPin).toHaveBeenCalledTimes(3);
  });
});
