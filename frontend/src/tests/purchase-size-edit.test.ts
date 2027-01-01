import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const scope = { tenant_id: "shop-a", store_id: "shop-a", device_id: "till-1" };
vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => scope,
}));

import { offlineDB, dexieDB } from "@/lib/offline/db";
import { updatePurchaseLocal } from "@/features/core/purchases/local-actions";
import { purchaseRowLines } from "@/features/core/purchases/purchase-row-lines";
import { acknowledgeCompletedPurchaseRows } from "@/features/core/sync/purchase-acknowledgement";
import type { Product } from "@/types/api";
import type { SupplierDueRow } from "@/features/core/finance/services/FinancialAggregationService";

/**
 * Ten S and ten M of one shirt at one price are two purchases that look the same.
 * Paying for one must not mark the other paid, and the change sent to the server must
 * name one purchase: naming both is refused as unclear.
 */
type Row = Record<string, unknown>;
const at = "2026-12-27T10:00:00.000Z";
const shared = { ...scope, productId: "shirt", supplierId: "sup", supplierName: "Surat Textiles", invoiceNumber: "ST-1", billAmount: 4000, purchasePaidAmount: 0, purchaseDueAmount: 4000, purchasePaymentStatus: "due", sync_status: "synced", createdAt: at, created_at: at };
const bill = (size: string) => ({ ...shared, id: `bill-${size}`, server_id: `bill-${size}` });
const movement = (size: string, extra: Row = {}) => ({ ...shared, id: `move-${size}`, server_id: `move-${size}`, action: "purchase", type: "purchase", sourceType: "purchase", sourceId: `bill-${size}`, sellingUnitId: `unit-${size}`, quantityDelta: 10, ...extra });
const paid = { supplierName: "Surat Textiles", invoiceNumber: "ST-1", amount: 4000, paid: 4000, due: 0, paymentMode: "cash", status: "paid", ownerPin: "4242" };
const shown = (id: string, source: SupplierDueRow["source"]) => ({ id, source, supplierId: "sup", supplierName: "Surat Textiles", invoiceNumber: "ST-1", date: at, amount: 4000, paid: 0, due: 4000, paymentMode: "cash", status: "due" }) as SupplierDueRow;

async function dues() {
  const rows = [...await offlineDB.getAll<Row>("purchase_bills"), ...await offlineDB.getAll<Row>("inventory_movements")];
  return Object.fromEntries(rows.map((row) => [row.id, row.purchaseDueAmount]));
}

beforeEach(async () => {
  await Promise.all([dexieDB.purchase_bills.clear(), dexieDB.inventory_movements.clear(), dexieDB.sync_outbox.clear(), dexieDB.sync_conflicts.clear(), dexieDB.products.clear()]);
});

describe("editing one size of an invoice", () => {
  it.each(["s", "m"])("changes only size %s", async (size) => {
    await offlineDB.putMany("purchase_bills", [bill("s"), bill("m")]);
    await offlineDB.putMany("inventory_movements", [movement("s"), movement("m")]);
    await updatePurchaseLocal(shown(`bill-${size}`, "purchase_bill"), paid);

    const other = size === "s" ? "m" : "s";
    expect(await dues()).toEqual({ [`bill-${size}`]: 0, [`move-${size}`]: 0, [`bill-${other}`]: 4000, [`move-${other}`]: 4000 });
    const [event] = await dexieDB.sync_outbox.toArray();
    expect(event.payload).toMatchObject({ purchaseHistoryId: `bill-${size}`, stockLedgerId: `move-${size}` });
  });

  it("changes only that size on a till that has not synced yet", async () => {
    const pending = (size: string) => movement(size, { server_id: undefined, sourceType: "stock_purchase", sourceId: `move-${size}`, sellingUnitCode: size, sync_status: "pending_sync" });
    await offlineDB.putMany("inventory_movements", [pending("s"), pending("m")]);
    await updatePurchaseLocal(shown("move-m", "inventory_movement"), paid);
    expect(await dues()).toEqual({ "move-s": 4000, "move-m": 0 });
  });

  it("still changes both copies of one purchase that are not linked", async () => {
    await offlineDB.putMany("purchase_bills", [bill("s")]);
    await offlineDB.putMany("inventory_movements", [movement("s", { sourceType: undefined, sourceId: undefined })]);
    await updatePurchaseLocal(shown("bill-s", "purchase_bill"), paid);
    expect(await dues()).toEqual({ "bill-s": 0, "move-s": 0 });
  });
});

const unit = (code: string, onHandQty: number) => ({ id: `unit-${code}`, unitCode: code, name: code.toUpperCase(), conversionToBase: 1, onHandQty, isActive: true });
const shirt = { ...scope, id: "shirt", name: "Oxford Shirt", baseUnit: "piece", packagingMode: "per_pack", stockBaseQty: 20, updated_at: at, sync_status: "synced", sellingUnits: [unit("s", 10), unit("m", 10)] };
const stock = async () => {
  const [product] = await offlineDB.getAll<Row>("products");
  return { total: product.stockBaseQty, ...Object.fromEntries((product.sellingUnits as Row[]).map((size) => [size.unitCode, size.onHandQty])) };
};
const corrected = (quantity: number) => ({ ...paid, paid: 0, due: 4000, status: "due", quantity });

describe("correcting how many of a size arrived", () => {
  beforeEach(async () => {
    await offlineDB.putMany("products", [shirt]);
    await offlineDB.putMany("purchase_bills", [bill("s"), bill("m")]);
    await offlineDB.putMany("inventory_movements", [movement("s"), movement("m", { sellingUnitQty: 10 })]);
  });

  it("moves that size's stock, and tells the server which size", async () => {
    await updatePurchaseLocal(shown("bill-m", "purchase_bill"), corrected(7));
    expect(await stock()).toEqual({ total: 17, s: 10, m: 7 });
    const [event] = await dexieDB.sync_outbox.toArray();
    expect(event.payload).toMatchObject({ stockLedgerId: "move-m", quantity: 7, enteredUnit: "piece", sellingUnitCode: "m", sellingUnitQty: 7 });
    expect(await dexieDB.inventory_movements.get("move-m")).toMatchObject({ quantityDelta: 7, sellingUnitQty: 7 });

    await updatePurchaseLocal(shown("bill-m", "purchase_bill"), corrected(9));
    expect(await stock()).toEqual({ total: 19, s: 10, m: 9 });
  });

  it("puts that size back when the server refuses", async () => {
    await updatePurchaseLocal(shown("bill-m", "purchase_bill"), corrected(7));
    await updatePurchaseLocal(shown("bill-m", "purchase_bill"), corrected(4));
    await dexieDB.sync_outbox.toCollection().modify({ status: "CONFLICT" });
    await acknowledgeCompletedPurchaseRows();
    expect(await stock()).toEqual({ total: 20, s: 10, m: 10 });
    const row = await dexieDB.inventory_movements.get("move-m") as Row | undefined;
    expect(row).toMatchObject({ quantityDelta: 10, sellingUnitQty: 10 });
    expect(Object.keys(row ?? {}).filter((key) => key.startsWith("local_purchase"))).toEqual([]);
  });

  it("keeps a six-piece pack's own conversion", async () => {
    await offlineDB.putMany("products", [{ ...shirt, stockBaseQty: 70, sellingUnits: [unit("s", 10), { ...unit("m", 10), conversionToBase: 6 }] }]);
    await offlineDB.putMany("inventory_movements", [movement("m", { sellingUnitQty: 10, quantityDelta: 60 })]);
    await updatePurchaseLocal(shown("bill-m", "purchase_bill"), corrected(8));
    expect(await stock()).toEqual({ total: 58, s: 10, m: 8 });
  });

  it("asks for a stock count when the purchase never said which size arrived", async () => {
    await offlineDB.putMany("inventory_movements", [movement("m", { sellingUnitId: undefined })]);
    await expect(updatePurchaseLocal(shown("bill-m", "purchase_bill"), corrected(7))).rejects.toThrow(/which size arrived/);
    expect(await stock()).toEqual({ total: 20, s: 10, m: 10 });
  });
});

describe("what each purchase on the list received", () => {
  const products = new Map([["shirt", shirt as unknown as Product]]);
  const lines = (rows: SupplierDueRow[], movements: Row[]) => Object.fromEntries([...purchaseRowLines(rows, movements, products)]
    .map(([id, found]) => [id, found.map((line) => [line.name, line.size, line.qty])]));

  it("gives each size of one invoice its own quantity, not the invoice's total", () => {
    expect(lines([shown("bill-s", "purchase_bill"), shown("bill-m", "purchase_bill")], [movement("s"), movement("m", { quantityDelta: 4 })]))
      .toEqual({ "bill-s": [["Oxford Shirt", "S", 10]], "bill-m": [["Oxford Shirt", "M", 4]] });
  });

  it("counts a line once when its till copy and its synced copy are both stored", () => {
    const tillCopy = movement("m", { id: "till-m", server_id: undefined, purchaseHistoryId: "bill-m", sellingUnitId: undefined, sellingUnitCode: "m" });
    expect(lines([shown("bill-m", "purchase_bill")], [tillCopy, movement("m")])).toEqual({ "bill-m": [["Oxford Shirt", "M", 10]] });
  });

  it("falls back to the invoice only when no other purchase shares it", () => {
    const unlinked = movement("s", { sourceType: undefined, sourceId: undefined });
    expect(lines([shown("bill-s", "purchase_bill")], [unlinked])).toEqual({ "bill-s": [["Oxford Shirt", "S", 10]] });
    expect(lines([shown("bill-s", "purchase_bill"), shown("bill-m", "purchase_bill")], [unlinked])).toEqual({ "bill-s": [], "bill-m": [] });
  });
});
