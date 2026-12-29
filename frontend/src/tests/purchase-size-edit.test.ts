import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const scope = { tenant_id: "shop-a", store_id: "shop-a", device_id: "till-1" };
vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => scope,
}));

import { offlineDB, dexieDB } from "@/lib/offline/db";
import { updatePurchaseLocal } from "@/features/core/purchases/local-actions";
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
  await Promise.all([dexieDB.purchase_bills.clear(), dexieDB.inventory_movements.clear(), dexieDB.sync_outbox.clear()]);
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
