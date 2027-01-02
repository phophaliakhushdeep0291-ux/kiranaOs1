import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * No queued change may wait for an id that never comes.
 *
 * The push holds a change back while its payload names a local id with no server id yet.
 * That is right for a sale to a customer who is still in the queue. It is a trap for a
 * till-only id the server never answers for: the change waits for ever, and nothing says
 * so. Payment reversals shipped that way.
 *
 * Makes one of every kind of change with the real save code, all offline, and checks that
 * each names only ids the server gives back: those of the queued records themselves, of
 * the lines of a purchase and of the items of a bill.
 */

vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => ({ tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" }),
}));

import { dexieDB, type PendingSyncEvent } from "@/lib/offline/db";
import { createBillLocalFirst } from "@/features/core/billing/local-actions";
import { cancelBillWithOwnerPinLocalFirst, restoreBillWithOwnerPinLocalFirst, softDeleteBillWithOwnerPinLocalFirst } from "@/features/core/bills/local-actions";
import { createCustomerLocalFirst, deleteCustomerLocalFirst, updateCustomerLocalFirst } from "@/features/core/customers/local-actions";
import { createExpenseLocalFirst, deleteExpenseLocalFirst, updateExpenseLocalFirst } from "@/features/core/expenses/local-actions";
import { FinancialAggregationService } from "@/features/core/finance/services/FinancialAggregationService";
import { recordDamageLocalFirst, recordPurchaseBatchLocalFirst, recordPurchaseLocalFirst, recordSaleLocalFirst, stockCorrectionLocalFirst } from "@/features/core/inventory/local-actions";
import { createLedgerAdjustmentLocalFirst } from "@/features/core/ledger/local-actions";
import { recordPaymentLocalFirst, reversePaymentWithOwnerPinLocalFirst } from "@/features/core/payments/local-actions";
import { bindProductBarcodeLocalFirst, createProductLocalFirst, deleteProductLocalFirst, updateProductLocalFirst } from "@/features/core/products/local-actions";
import { deletePurchaseLocal, listSupplierPaymentsLocal, recordPurchasePaymentLocal, reverseSupplierPaymentLocal, updatePurchaseLocal } from "@/features/core/purchases/local-actions";
import { restoreEntityFromRecycleBinLocalFirst } from "@/features/core/recycle-bin/local-actions";
import { buildDrawerCount, saveDrawerCount } from "@/features/core/reports/drawer-counts";
import { createExchangeLocalFirst } from "@/features/core/returns/exchange";
import { createSaleReturnLocalFirst } from "@/features/core/returns/local-actions";
import { createSupplierLocalFirst, deleteSupplierLocalFirst, updateSupplierLocalFirst } from "@/features/core/suppliers/local-actions";
import { collectUnmappedLocalIds, putIdMapping } from "@/features/core/sync/sync-id-mapping";
import { buildBackendSyncOperation, isLocalOnlySyncEvent } from "@/features/core/sync/sync-operation-normalizer";
import { preparePendingOperations } from "@/features/core/sync/sync-push";

type Json = Record<string, any>;
const PIN = { ownerPin: "1234", reason: "asked for it" };
const piece = { baseUnit: "piece", displayUnit: "piece", rateUnit: "piece", purchaseRate: 60, gstRate: 0 };
let queued: PendingSyncEvent[] = [];

/** One of everything, on records that are themselves still in the queue. */
async function aDayOffline() {
  const product = (name: string) => createProductLocalFirst({ ...piece, ...PIN, name, defaultPricePerRateUnit: 100, stockBaseQty: 100, ownerPinReason: "stock taking" } as never) as Promise<Json>;
  const tea = await product("Tea");
  await updateProductLocalFirst(tea.id, { ...piece, ...PIN, name: "Tea", defaultPricePerRateUnit: 101, stockBaseQty: 100, ownerPinReason: "price" } as never);
  await bindProductBarcodeLocalFirst(tea.id, "8901234567894");
  const soap = await product("Soap");
  await deleteProductLocalFirst(soap.id, "1234", "not sold");
  await restoreEntityFromRecycleBinLocalFirst("product", soap.id, "1234", "sold again");

  const ravi = await createCustomerLocalFirst({ name: "Ravi", mobile: "9876500020" } as never) as Json;
  await updateCustomerLocalFirst(ravi.id, { name: "Ravi", mobile: "9876500021" } as never);
  const gone = await createCustomerLocalFirst({ name: "Gone", mobile: "9876500022" } as never) as Json;
  await deleteCustomerLocalFirst({ id: gone.id, ...PIN });
  await restoreEntityFromRecycleBinLocalFirst("customer", gone.id, "1234", "came back");

  const line = { productId: tea.id, name: "Tea", enteredUnit: "piece", ratePerRateUnit: 100, gstRate: 0 };
  const sell = (extra: Json) => createBillLocalFirst({ billType: "normal_sale", discount: 0, items: [{ ...line, quantity: 5 }], actualAmount: 500, buyerPaidAmount: 500, payments: [{ mode: "cash", amount: 500 }], ...extra } as never) as Promise<Json>;
  const who = { customerId: ravi.id, customerName: "Ravi", customerMobile: "9876500021" };
  const credit = await sell({ ...who, buyerPaidAmount: 0, payments: [{ mode: "credit", amount: 500 }] });
  const twice = await sell({});
  await cancelBillWithOwnerPinLocalFirst(twice.id, "1234", "typed twice");
  const binned = await sell({});
  await softDeleteBillWithOwnerPinLocalFirst(binned.id, "1234", "by mistake");
  await restoreBillWithOwnerPinLocalFirst(binned.id, "1234", "needed after all");
  const lineOf = async (bill: Json) => ((await dexieDB.table("bill_items").toArray()) as Json[]).find((row) => row.billId === bill.id)!;
  const soldLine = await lineOf(credit);
  await createSaleReturnLocalFirst({ items: [{ ...line, quantity: 1, originalBillItemId: soldLine.id }], refundMode: "udhar", originalBillId: credit.id, ...who, ...PIN } as never);
  const swapped = await sell(who);
  await createExchangeLocalFirst({ items: [{ ...line, quantity: 1, originalBillItemId: (await lineOf(swapped)).id }], refundMode: "cash", originalBillId: swapped.id, ...who, ...PIN } as never, [{ ...line, quantity: 2 }] as never, "test-exchange");

  const paid = await recordPaymentLocalFirst(ravi.id, { amount: 150, mode: "cash" });
  await reversePaymentWithOwnerPinLocalFirst({ paymentId: paid.paymentId, ...PIN });
  await createLedgerAdjustmentLocalFirst({ customerId: ravi.id, amount: -25, note: "rounding", ownerPin: "1234" });

  const gupta = await createSupplierLocalFirst({ name: "Gupta" } as never) as Json;
  await updateSupplierLocalFirst(gupta.id, { name: "Gupta", mobile: "9876512345" } as never);
  const closed = await createSupplierLocalFirst({ name: "Closed" } as never) as Json;
  await deleteSupplierLocalFirst({ id: closed.id, ...PIN });
  await restoreEntityFromRecycleBinLocalFirst("supplier", closed.id, "1234", "open again");

  const bought = (invoiceNumber: string) => ({ productId: tea.id, quantity: 10, enteredUnit: "piece", costPerRateUnit: 60, supplierId: gupta.id, supplierName: "Gupta", invoiceNumber, purchasePaymentStatus: "due", purchasePaidAmount: 0, ...PIN });
  const invoice = async (number: string) => (await FinancialAggregationService.buildSnapshot()).supplierDueRows.find((row) => row.invoiceNumber === number)!;
  const payAndUndo = async (number: string) => {
    await recordPurchasePaymentLocal(await invoice(number), { amount: 100, mode: "cash" });
    const row = await invoice(number);
    const [payment] = await listSupplierPaymentsLocal(row);
    await reverseSupplierPaymentLocal(row, payment, { reason: "wrong bill", ownerPin: "1234" });
  };
  await recordPurchaseLocalFirst(bought("A") as never);
  await payAndUndo("A");
  const row = await invoice("A");
  await updatePurchaseLocal(row, { supplierName: "Gupta", invoiceNumber: "A", amount: 660, paid: row.paid, due: 660 - row.paid, paymentMode: "cash", status: "due", ...PIN } as never);
  await recordPurchaseBatchLocalFirst([bought("B")] as never);
  await payAndUndo("B");
  await deletePurchaseLocal(await invoice("B"), PIN);
  const stock = { productId: tea.id, quantity: 1, enteredUnit: "piece", ...PIN };
  await stockCorrectionLocalFirst({ ...stock, quantityDelta: -1, movementType: "correction" } as never);
  await recordDamageLocalFirst(stock as never);
  await recordSaleLocalFirst(stock as never);

  const rent = await createExpenseLocalFirst({ title: "Rent", amount: 500, category: "rent", paymentMode: "cash" } as never) as Json;
  await updateExpenseLocalFirst(rent.id, { title: "Rent", amount: 550, category: "rent", paymentMode: "cash" } as never, "1234");
  await deleteExpenseLocalFirst(rent.id, "1234");
  await saveDrawerCount(buildDrawerCount("2026-12-27", 1000, 990));
}

beforeAll(async () => {
  await dexieDB.open();
  await aDayOffline();
  queued = ((await dexieDB.table("sync_outbox").toArray()) as PendingSyncEvent[]).filter((event) => !isLocalOnlySyncEvent(event));
});

/** Every id the server answers for: the records themselves, a purchase's lines, a bill's items. */
async function idsTheServerGives() {
  const purchaseLines = queued.flatMap((event) => (event.payload.lines ?? []) as Json[]).map((line) => String(line.movementId));
  const billItems = (await dexieDB.table("bill_items").toArray()).map((row) => String(row.id));
  return new Set([...queued.map((event) => event.entity_id), ...purchaseLines, ...billItems]);
}

describe("every kind of queued change", () => {
  it("waits only for ids the server gives back", async () => {
    const answered = await idsTheServerGives();
    const stuck = queued
      .map((event) => ({ kind: event.operation_type, waitsFor: collectUnmappedLocalIds(buildBackendSyncOperation(event, event.payload)?.payload, {}, answered) }))
      .filter((row) => row.waitsFor.length > 0);
    expect(stuck).toEqual([]);
  });

  it("is made above, so a new kind cannot be added without this check", () => {
    const source = readFileSync(fileURLToPath(new URL("../features/core/sync/outbox.ts", import.meta.url)), "utf8");
    const kinds = [.../export type SyncOutboxOperationType\s*=([\s\S]*?);/.exec(source)![1].matchAll(/"([A-Z_]+)"/g)].map((match) => match[1]);
    const made = new Set<string>(queued.map((event) => event.operation_type));
    expect(kinds.filter((kind) => !made.has(kind) && !isLocalOnlySyncEvent({ operation_type: kind } as never))).toEqual([]);
  });

  // An exchange is sent apart from the rest: it never goes with the sale or customer it
  // names, and only some of its fields take a server id. So ask the push itself.
  it("goes out once the server has given those ids", async () => {
    const exchange = queued.find((event) => event.operation_type === "CREATE_EXCHANGE")!;
    const sent = async () => (await preparePendingOperations(1_000, Infinity)).prepared.map((row) => row.event.clientEventId);
    expect(await sent()).not.toContain(exchange.clientEventId);

    for (const id of await idsTheServerGives()) {
      if (id !== exchange.entity_id) await putIdMapping("any", id, `server-${id}`);
    }
    const went = new Set(await sent());
    expect(queued.filter((event) => !went.has(event.clientEventId)).map((event) => event.operation_type)).toEqual([]);
  });
});
