import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BillInputBillType, BillPaymentMode, type BillInput, type Product } from "@/types/api";
import type { CustomerLedgerEntry } from "@/features/core/ledger/accounting";
import type { SupplierDueRow } from "@/features/core/finance/services/FinancialAggregationService";

const dbState = vi.hoisted(() => ({
  committed: {} as Record<string, Array<Record<string, unknown>>>,
  instant: {} as Record<string, unknown[]>,
  idCounter: 0,
  failTransactionBeforeCommit: false,
}));

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function rows(table: string) {
  return (dbState.committed[table] ?? []) as Array<Record<string, unknown>>;
}

function replaceRow(table: string, value: Record<string, unknown>, target = dbState.committed) {
  target[table] ??= [];
  const key = table === "settings" ? value.key : value.id;
  const index = target[table].findIndex((row) => row[table === "settings" ? "key" : "id"] === key);
  if (index >= 0) target[table][index] = clone(value);
  else target[table].push(clone(value));
}

vi.mock("@/lib/offline/db", () => ({
  filterRowsForCurrentScope: vi.fn((input: unknown[]) => input),
  offlineDB: {
    getAll: vi.fn(async (table: string) => clone(dbState.committed[table] ?? [])),
    put: vi.fn(async (table: string, value: unknown) => replaceRow(table, value as Record<string, unknown>)),
    enqueueOutboxOperation: vi.fn(async (event: unknown) => {
      dbState.committed.sync_outbox ??= [];
      dbState.committed.sync_outbox.push(clone(event as Record<string, unknown>));
    }),
    transaction: vi.fn(async (_tables: string[], callback: (tx: {
      put: (table: string, value: unknown) => Promise<void>;
      putMany: (table: string, values: unknown[]) => Promise<void>;
      enqueueOutboxOperation: (event: unknown) => Promise<void>;
      setSetting: (key: string, value: unknown, expiresAt?: number | null) => Promise<void>;
    }) => Promise<unknown>) => {
      const staged = clone(dbState.committed);
      const tx = {
        put: vi.fn(async (table: string, value: unknown) => replaceRow(table, value as Record<string, unknown>, staged)),
        putMany: vi.fn(async (table: string, values: unknown[]) => {
          for (const value of values) await tx.put(table, value);
        }),
        enqueueOutboxOperation: vi.fn(async (event: unknown) => {
          staged.sync_outbox ??= [];
          staged.sync_outbox.push(clone(event as Record<string, unknown>));
        }),
        setSetting: vi.fn(async (key: string, value: unknown, expiresAt?: number | null) => {
          await tx.put("settings", { key, value, expires_at: expiresAt ?? null });
        }),
      };

      const result = await callback(tx);
      if (dbState.failTransactionBeforeCommit) throw new Error("simulated transaction commit failure");
      dbState.committed = staged;
      return result;
    }),
  },
}));

vi.mock("@/lib/offline/instant-cache", () => ({
  createLocalId: vi.fn((prefix: string) => `${prefix}_${++dbState.idCounter}`),
  emitLocalDataChanged: vi.fn(),
  normaliseInstantCacheValue: vi.fn((value: unknown) => value),
  readIndexedRecentCache: vi.fn(async (key: string, fallback: unknown) => clone((dbState.instant[key] as unknown[]) ?? fallback)),
  readInstantCache: vi.fn((key: string, fallback: unknown) => clone((dbState.instant[key] as unknown[]) ?? fallback)),
  upsertCachedListItem: vi.fn((key: string, item: Record<string, unknown>, maxItems = 500) => {
    const current = (dbState.instant[key] ?? []) as Array<Record<string, unknown>>;
    dbState.instant[key] = [clone(item), ...current.filter((row) => row.id !== item.id)].slice(0, maxItems);
  }),
  writeInstantMemoryCache: vi.fn((key: string, value: unknown[]) => {
    dbState.instant[key] = clone(value);
  }),
  writeInstantCache: vi.fn((key: string, value: unknown[]) => {
    dbState.instant[key] = clone(value);
  }),
}));

import { createExchangeLocalFirst } from "@/features/core/returns/exchange";
import { createSaleReturnLocalFirst } from "@/features/core/returns/local-actions";
import { replacementIsCurrent, returnProducts, returnProductKey, replacementTotal } from "@/features/core/returns/return-products";
import { createBillLocalFirst } from "@/features/core/billing/local-actions";
vi.mock("@/features/core/settings/api", () => ({ verifyOwnerPin: vi.fn(async () => ({ valid: true })) }));
import { verifyOwnerPin } from "@/features/core/settings/api";
import { forgetOwnerPinCheck } from "@/features/core/settings/owner-pin-check";
import { ApiClientError } from "@/lib/api/http";
afterEach(() => vi.unstubAllGlobals());

import { cancelBillWithOwnerPinLocalFirst, restoreBillWithOwnerPinLocalFirst, softDeleteBillWithOwnerPinLocalFirst } from "@/features/core/bills/local-actions";
import { recordPaymentLocalFirst, reversePaymentWithOwnerPinLocalFirst } from "@/features/core/payments/local-actions";
import { recordPurchaseBatchLocalFirst, recordPurchaseLocalFirst } from "@/features/core/inventory/local-actions";
import { markPurchasePaidLocal, recordPurchasePaymentLocal, reverseSupplierPaymentLocal, updatePurchaseLocal } from "@/features/core/purchases/local-actions";
import { calculateLedgerBalance } from "@/features/core/ledger/accounting";
import { offlineDB } from "@/lib/offline/db";
import { withTargetedReads } from "./support/targeted-offline-reads";

function seedFrontOffice() {
  dbState.failTransactionBeforeCommit = false;
  const product: Product & Record<string, unknown> = {
    id: "product_sugar",
    name: "Sugar",
    category: "Grocery",
    unit: "kg",
    displayUnit: "kg",
    baseUnit: "kg",
    rateUnit: "kg",
    stockBaseQty: 10,
    costPerRateUnit: 40,
    averageCostPrice: 40,
    defaultPricePerRateUnit: 50,
    lowStockThreshold: 1,
    status: "active",
  };
  const customer = {
    id: "customer_ramesh",
    name: "Ramesh",
    mobile: "9876543210",
    type: "regular",
    udharAmount: 0,
    totalUdhar: 0,
    trustScore: 80,
  };
  dbState.committed = {
    products: [product],
    customers: [customer],
    bills: [],
    bill_items: [],
    payments: [],
    customer_ledger: [],
    inventory_movements: [],
    purchase_bills: [],
    local_audit_logs: [],
    sync_outbox: [],
    settings: [],
    id_mappings: [],
  };
  dbState.instant = {
    products: [product],
    inventory: [product],
    customers: [customer],
    bills: [],
    payments: [],
    customer_ledger: [],
    inventory_movements: [],
  };
}

function billInput(overrides: Partial<BillInput> = {}): BillInput {
  return {
    billType: BillInputBillType.normal_sale,
    customerId: "customer_ramesh",
    customerName: "Ramesh",
    customerMobile: "9876543210",
    items: [
      {
        productId: "product_sugar",
        name: "Sugar",
        quantity: 4,
        enteredUnit: "kg",
        ratePerRateUnit: 50,
        gstRate: 0,
      },
    ],
    discount: 0,
    actualAmount: 200,
    buyerPaidAmount: 0,
    payments: [{ mode: BillPaymentMode.credit, amount: 200 }],
    ...overrides,
  };
}

function ledgerFor(customerId: string) {
  return rows("customer_ledger").filter((entry) => entry.customerId === customerId || entry.customer_id === customerId) as unknown as CustomerLedgerEntry[];
}

function purchaseDisplayRow(overrides: Partial<SupplierDueRow> = {}): SupplierDueRow {
  return {
    id: "stock_purchase_1",
    source: "inventory_movement",
    supplierId: undefined,
    supplierName: "Govind Traders",
    invoiceNumber: "INV-100",
    date: "2026-06-18T10:00:00.000Z",
    amount: 500,
    paid: 100,
    due: 400,
    paymentMode: "cash",
    status: "partial",
    ...overrides,
  } as SupplierDueRow;
}

withTargetedReads(offlineDB);

describe("front office local-first cashier flow", () => {
  it.each(["synced", "pending_sync", "failed", undefined])("keeps product edit status %s while a purchase awaits sync", async (status) => {
    rows("products")[0].sync_status = status;
    await recordPurchaseBatchLocalFirst([
      { productId: "product_sugar", quantity: 2, enteredUnit: "kg", costPerRateUnit: 40 },
      { productId: "product_sugar", quantity: 3, enteredUnit: "kg", costPerRateUnit: 40 },
    ]);

    expect(rows("products")[0]).toMatchObject({ stockBaseQty: 15, sync_status: status ?? "synced" });
    expect(rows("inventory_movements")).toHaveLength(2);
    expect(rows("inventory_movements").every((row) => row.sync_status === "pending_sync")).toBe(true);
    expect(rows("sync_outbox").filter((row) => row.operation_type === "STOCK_PURCHASE_BATCH")).toHaveLength(1);
    expect(rows("sync_outbox").some((row) => row.entity_type === "product")).toBe(false);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    forgetOwnerPinCheck(); // an answer is remembered for a while, across tests too
    dbState.idCounter = 0;
    seedFrontOffice();
  });

  function shirtChoices() {
    const shirt: Product = {
      id: "shirt", name: "Blue shirt", defaultPricePerRateUnit: 500, gstRate: 5, baseUnit: "piece",
      stockBaseQty: 5, packagingMode: "per_pack",
      sellingUnits: ["S", "L", "XL"].map((size, i) => ({
        id: "blue-" + size, name: size, unitType: "piece", unitCode: size, defaultPrice: 500 + i * 100,
        isDefault: i === 0, isActive: i !== 2, conversionToBase: 1, onHandQty: [3, 2, 0][i],
      })),
    };
    dbState.committed.products = [{ ...shirt }];
    dbState.instant.products = [shirt];
    return returnProducts([shirt]);
  }

  it("rolls back the refund and both stock changes if replacement persistence fails", async () => {
    const [small, large] = shirtChoices();
    const before = clone(dbState.committed);
    const cache = clone(dbState.instant);
    const original = vi.mocked(offlineDB.transaction).getMockImplementation()!;
    const failOnSale = vi.spyOn(offlineDB, "transaction").mockImplementation(async (stores, callback) =>
      original(stores, tx => callback({
        ...tx,
        put: async (store, row) => {
          if (store === "bills" && (row as BillInput).billType === "normal_sale") throw new Error("Sale write failed");
          await tx.put(store, row);
        },
      })));
    try {
      const exchange = () => createExchangeLocalFirst({
        items: [{ ...small, quantity: 1 }], refundMode: "cash", ownerPin: "1234",
      }, [{ ...large, quantity: 1 }], "rollback");
      await expect(exchange()).rejects.toThrow("Sale write failed");
      expect(dbState.committed).toEqual(before);
      expect(dbState.instant).toEqual(cache);
    } finally {
      failOnSale.mockImplementation(original);
    }
  });

  it("exchanges S for L offline, with separate size counts, prices and exact replacement tender", async () => {
    const choices = shirtChoices();
    expect(choices.map(item => item.sellingUnitCode)).toEqual(["S", "L"]);
    expect(new Set(choices.map(returnProductKey)).size).toBe(2);
    const [small, large] = choices;
    const items = [{ ...large, quantity: 1 }];
    const replacement = replacementTotal(items, "exclusive");
    expect(replacementTotal(items, "inclusive")).toBe(600);
    expect(replacementTotal(items, "none")).toBe(600);
    expect(replacement).toBe(630);
    const exchange = () => createExchangeLocalFirst({
      items: [{ ...small, quantity: 1 }], gstMode: "exclusive", refundMode: "cash", ownerPin: "1234",
    }, items, "exchange-size");
    const { returned, replacement: sale } = await exchange();
    await expect(exchange()).rejects.toThrow(/already saved/);
    expect(rows("bills")).toHaveLength(2);
    expect(returned.grandTotal).toBe(-525);
    expect(sale.grandTotal).toBe(630);
    expect(rows("payments").reduce((sum, row) => sum + Number(row.amount), 0)).toBe(105);
    expect(rows("products")[0]).toMatchObject({
      stockBaseQty: 5, sellingUnits: [{ onHandQty: 4 }, { onHandQty: 1 }, { onHandQty: 0 }],
    });
    expect(rows("bill_items").map(row => row.sellingUnitId)).toEqual(["blue-S", "blue-L"]);
    const financial = rows("sync_outbox").filter(row => row.entity_type === "bill");
    expect(financial).toHaveLength(1);
    expect(financial[0]).toMatchObject({
      operation_type: "CREATE_EXCHANGE",
      payload: {
        localBillId: returned.id, refundAmount: 525, items: [{ sellingUnitId: "blue-S" }],
        replacement: { localBillId: sale.id, items: [{ sellingUnitId: "blue-L", sellingUnitCode: "L", conversionToBase: 1 }] },
      },
    });
  });

  it("catches size and price changes before the refund half of an exchange", () => {
    const [small, large] = shirtChoices();
    expect(replacementIsCurrent(large, [small, large])).toBe(true);
    expect(replacementIsCurrent(large, [small])).toBe(false);
    expect(replacementIsCurrent(large, [{ ...large, ratePerRateUnit: 650 }])).toBe(false);
    expect(replacementIsCurrent(large, [{ ...large, conversionToBase: 2 }])).toBe(false);
  });

  it("rejects a retired size before writing a local receipt or a standalone refund", async () => {
    const [small] = shirtChoices();
    const items = [{ ...small, sellingUnitId: "blue-XL", sellingUnitCode: "XL", quantity: 1 }];
    const before = clone(dbState.committed);
    await expect(createBillLocalFirst({
      billType: BillInputBillType.normal_sale, items, payments: [{ mode: BillPaymentMode.cash, amount: 500 }],
    })).rejects.toMatchObject({ code: "SELLING_UNIT_UNAVAILABLE" });
    await expect(createSaleReturnLocalFirst({ items, refundMode: "cash", ownerPin: "1234" }))
      .rejects.toMatchObject({ code: "SELLING_UNIT_UNAVAILABLE" });
    expect(dbState.committed).toEqual(before);
  });

  it("keeps a hidden size deficit under review until that same size comes back", async () => {
    const [small, large] = shirtChoices();
    await createBillLocalFirst({
      billType: BillInputBillType.normal_sale, items: [{ ...large, quantity: 3 }],
      payments: [{ mode: BillPaymentMode.cash, amount: 1800 }],
    });
    expect(rows("products")[0]).toMatchObject({
      stockBaseQty: 2, stockNeedsReview: true, sellingUnits: [{ onHandQty: 3 }, { onHandQty: -1 }, { onHandQty: 0 }],
    });
    const restock = (line: typeof large) => createSaleReturnLocalFirst({
      items: [{ ...line, quantity: 1 }], refundMode: "cash", ownerPin: "1234",
    });
    await restock(small);
    expect(rows("products")[0].stockNeedsReview).toBe(true);
    await restock(large);
    expect(rows("products")[0]).toMatchObject({ stockBaseQty: 4, stockNeedsReview: false });
  });

  it("moves only the chosen size even before the server assigns IDs", async () => {
    const [, large] = shirtChoices();
    const units = rows("products")[0].sellingUnits as Array<{ id?: string }>;
    for (const unit of units) delete unit.id;
    const items = [{ ...large, sellingUnitId: undefined, quantity: 1 }];
    await createSaleReturnLocalFirst({ items, refundMode: "cash", ownerPin: "1234" });
    expect(rows("products")[0]).toMatchObject({
      stockBaseQty: 6, sellingUnits: [{ onHandQty: 3 }, { onHandQty: 3 }, { onHandQty: 0 }],
    });
    const sale = await createBillLocalFirst({
      billType: BillInputBillType.normal_sale, items, payments: [{ mode: BillPaymentMode.cash, amount: 600 }],
    });
    expect(rows("products")[0]).toMatchObject({
      stockBaseQty: 5, sellingUnits: [{ onHandQty: 3 }, { onHandQty: 2 }, { onHandQty: 0 }],
    });
    await cancelBillWithOwnerPinLocalFirst(sale.id, "1234", "Wrong size selected");
    expect(rows("products")[0]).toMatchObject({
      stockBaseQty: 6, sellingUnits: [{ onHandQty: 3 }, { onHandQty: 3 }, { onHandQty: 0 }],
    });
  });

  it("keeps loose products available and separates different pack sizes of the same product", () => {
    const loose = { id: "tea", name: "Tea", defaultPricePerRateUnit: 90, rateUnit: "kg" };
    const pack = { name: "Box", unitType: "box", unitCode: "box", conversionToBase: 6,
      defaultPrice: 120, isActive: true, isDefault: true };
    const choices = returnProducts([loose, { ...loose, id: "boxes", sellingUnits: [
      pack, { ...pack, name: "Carton", unitCode: "carton", conversionToBase: 24, isDefault: false },
    ] }]);
    expect(choices[0]).toMatchObject({ enteredUnit: "kg", ratePerRateUnit: 90 });
    expect(choices[1]).toMatchObject({ enteredUnit: "Box", conversionToBase: 6, ratePerRateUnit: 120 });
    expect(new Set(choices.map(returnProductKey)).size).toBe(3);
  });

  it("commits every line of a supplier invoice atomically and rolls all lines back on failure", async () => {
    const common = { productId: "product_sugar", enteredUnit: "kg", supplierName: "Govind Traders", invoiceNumber: "INV-BATCH" };
    await recordPurchaseBatchLocalFirst([
      { ...common, quantity: 2, costPerRateUnit: 41, billAmount: 82 },
      { ...common, quantity: 1, costPerRateUnit: 42, billAmount: 42 },
    ]);
    expect(rows("products")[0]).toEqual(expect.objectContaining({ stockBaseQty: 13 }));
    expect(rows("inventory_movements").filter((row) => row.invoiceNumber === "INV-BATCH")).toHaveLength(2);
    expect(rows("sync_outbox").filter((row) => row.operation_type === "STOCK_PURCHASE_BATCH")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ lines: expect.arrayContaining([expect.any(Object), expect.any(Object)]) }) }),
    ]);

    const before = clone(dbState.committed);
    await expect(recordPurchaseBatchLocalFirst([
      { ...common, invoiceNumber: "INV-ROLLBACK", quantity: 1, costPerRateUnit: 43, billAmount: 43 },
      { ...common, invoiceNumber: "INV-ROLLBACK", quantity: 1, costPerRateUnit: 0, billAmount: 0 },
    ])).rejects.toThrow(/purchase cost or bill amount/i);
    expect(dbState.committed).toEqual(before);
  });

  it("treats an udhar estimate exactly like an udhar pakka bill, just under the EST- series", async () => {
    const estimate = await createBillLocalFirst(billInput({
      billType: BillInputBillType.estimate,
      payments: [{ mode: BillPaymentMode.credit, amount: 200 }],
    }));

    expect(rows("bills")).toHaveLength(1);
    expect(rows("bills")[0]).toEqual(expect.objectContaining({
      id: estimate.id,
      billNo: expect.stringMatching(/^EST-\d{4}-LOCAL-/),
      billNumber: expect.stringMatching(/^EST-\d{4}-LOCAL-/),
      billType: BillInputBillType.estimate,
      paidAmount: 0,
      creditAmount: 200,
    }));
    expect(rows("bill_items")).toHaveLength(1);
    // Full sale side effects: stock moves and the customer owes the udhar.
    expect(rows("inventory_movements")).toEqual([
      expect.objectContaining({ action: "sale", product_id: "product_sugar", quantity_delta: -4 }),
    ]);
    expect(rows("customers")[0]).toEqual(expect.objectContaining({ udharAmount: 200, totalUdhar: 200 }));
    expect(calculateLedgerBalance(ledgerFor("customer_ramesh"))).toBe(200);
    expect(rows("sync_outbox").find((row) => row.operation_type === "CREATE_BILL")).toEqual(expect.objectContaining({
      entity_id: estimate.id,
      payload: expect.objectContaining({
        billType: BillInputBillType.estimate,
        paidAmount: 0,
        creditAmount: 200,
        dueAmount: 200,
        paymentStatus: "credit",
      }),
    }));
  });

  it("records tender + stock on a paid estimate like any real bill", async () => {
    const estimate = await createBillLocalFirst(billInput({
      billType: BillInputBillType.estimate,
      payments: [
        { mode: BillPaymentMode.cash, amount: 120 },
        { mode: BillPaymentMode.upi, amount: 80 },
      ],
      buyerPaidAmount: 200,
    }));

    const stored = rows("bills")[0];
    expect(stored).toEqual(expect.objectContaining({
      id: estimate.id,
      billType: BillInputBillType.estimate,
      billNo: expect.stringMatching(/^EST-\d{4}-LOCAL-/),
      paidAmount: 200,
      buyerPaidAmount: 200,
      creditAmount: 0,
    }));
    expect(rows("payments")).toHaveLength(2);
    // Same sale side effects as a pakka bill: stock deducts; no credit means no udhar.
    expect(rows("inventory_movements")).toEqual([
      expect.objectContaining({ action: "sale", product_id: "product_sugar", quantity_delta: -4 }),
    ]);
    expect(rows("customer_ledger")).toHaveLength(0);
    expect(rows("sync_outbox").find((row) => row.operation_type === "CREATE_BILL")).toEqual(expect.objectContaining({
      payload: expect.objectContaining({
        billType: BillInputBillType.estimate,
        paidAmount: 200,
        creditAmount: 0,
        dueAmount: 0,
        paymentStatus: "paid",
      }),
    }));
  });

  it("cancels the surviving server bill instead of its retired local twin", async () => {
    const bill = await createBillLocalFirst(billInput());
    const original = rows("bills").find((row) => row.id === bill.id)!;
    const retired = { ...original, server_id: "server_sale", merged_into_id: "server_sale", deleted_at: "2026-10-01T10:00:00Z", sync_status: "synced" };
    const live = { ...original, id: "server_sale", local_id: bill.id, server_id: "server_sale", sync_status: "synced" };
    dbState.committed.bills = [retired, live];
    dbState.instant.bills = [original];
    const result = await cancelBillWithOwnerPinLocalFirst("server_sale", "1234", "Canonical cancellation");
    expect(result.id).toBe("server_sale");
    expect(result.status).toBe("cancelled");
    expect(result.deleted_at).toBeFalsy();
    expect(result.merged_into_id).toBeFalsy();
    expect(rows("bills").find((row) => row.id === bill.id)).toEqual(retired);
    expect(rows("sync_outbox").find((row) => row.operation_type === "CANCEL_BILL_PENDING")?.entity_id).toBe("server_sale");
  });

  it("rejects a wrong online cancellation PIN without changing bills, stock, ledgers, or the queue", async () => {
    const bill = await createBillLocalFirst(billInput());
    const before = clone(dbState.committed);
    vi.stubGlobal("navigator", { onLine: true });
    vi.mocked(verifyOwnerPin).mockRejectedValueOnce(new ApiClientError("Invalid owner PIN", 403));
    await expect(cancelBillWithOwnerPinLocalFirst(bill.id, "9999", "Wrong PIN proof")).rejects.toThrow("Invalid owner PIN");
    expect(dbState.committed).toEqual(before);
  });

  it("still queues cancellation during an API outage for server approval on reconnect", async () => {
    const bill = await createBillLocalFirst(billInput());
    vi.stubGlobal("navigator", { onLine: true });
    vi.mocked(verifyOwnerPin).mockRejectedValueOnce(new ApiClientError("API unavailable", 0));
    expect((await cancelBillWithOwnerPinLocalFirst(bill.id, "1234", "Outage proof")).status).toBe("cancelled");
    expect(rows("sync_outbox").some((row) => row.operation_type === "CANCEL_BILL_PENDING")).toBe(true);
  });

  it("accepts a verified PIN before projecting an online cancellation", async () => {
    const bill = await createBillLocalFirst(billInput());
    vi.stubGlobal("navigator", { onLine: true });
    expect((await cancelBillWithOwnerPinLocalFirst(bill.id, "1234", "Verified proof")).status).toBe("cancelled");
    expect(verifyOwnerPin).toHaveBeenCalledWith("1234");
  });

  it.each(["synced", "pending_sync", "conflict"])("keeps product status %s when cancellation owns the stock reversal", async (status) => {
    const bill = await createBillLocalFirst(billInput());
    rows("products")[0].sync_status = status;
    await cancelBillWithOwnerPinLocalFirst(bill.id, "1234", "Stock projection proof");
    expect(rows("products")[0]).toMatchObject({ stockBaseQty: 10, sync_status: status });
    expect(rows("sync_outbox").some((row) => row.operation_type.includes("PRODUCT"))).toBe(false);
  });

  it("cancels stock and udhar locally exactly once before the server acknowledges it", async () => {
    const bill = await createBillLocalFirst(billInput());

    expect(rows("products")[0]).toEqual(expect.objectContaining({ stockBaseQty: 6, stockQuantity: 6 }));
    expect(rows("customers")[0]).toEqual(expect.objectContaining({ udharAmount: 200, totalUdhar: 200 }));

    const cancelled = await cancelBillWithOwnerPinLocalFirst(bill.id, "1234", "Customer changed the order");

    expect(cancelled).toEqual(expect.objectContaining({
      status: "cancelled",
      cancelledReason: "Customer changed the order",
      sync_status: "pending_sync",
    }));
    expect(rows("products")[0]).toEqual(expect.objectContaining({ stockBaseQty: 10, stockQuantity: 10, stockNeedsReview: false }));
    expect(rows("customers")[0]).toEqual(expect.objectContaining({ udharAmount: 0, totalUdhar: 0 }));
    expect(calculateLedgerBalance(ledgerFor("customer_ramesh"))).toBe(0);
    expect(rows("inventory_movements")).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "sale", billId: bill.id, quantity_delta: -4 }),
      expect.objectContaining({ action: "cancel_reversal", billId: bill.id, quantity_delta: 4, stock_before: 6, stock_after: 10 }),
    ]));
    expect(rows("sync_outbox").filter((row) => row.operation_type === "CANCEL_BILL_PENDING")).toHaveLength(1);
    expect(rows("local_audit_logs").filter((row) => row.action === "bill_cancelled")).toEqual([
      expect.objectContaining({ entity_id: bill.id, reason: "Customer changed the order", owner_pin_provided: true }),
    ]);

    const countsAfterFirstCancel = {
      movements: rows("inventory_movements").length,
      ledger: rows("customer_ledger").length,
      outbox: rows("sync_outbox").length,
      audit: rows("local_audit_logs").length,
    };
    await cancelBillWithOwnerPinLocalFirst(bill.id, "1234", "Duplicate tap");

    expect(rows("products")[0]).toEqual(expect.objectContaining({ stockBaseQty: 10, stockQuantity: 10 }));
    expect({
      movements: rows("inventory_movements").length,
      ledger: rows("customer_ledger").length,
      outbox: rows("sync_outbox").length,
      audit: rows("local_audit_logs").length,
    }).toEqual(countsAfterFirstCancel);
  });

  it("cancels a cooked dish locally without inventing counted plates", async () => {
    const dish = { ...rows("products")[0], stockBaseQty: -12, stockTrackingEnabled: false, trackStock: false };
    dbState.committed.products = [dish];
    dbState.instant.products = [dish];
    const bill = await createBillLocalFirst(billInput());
    await cancelBillWithOwnerPinLocalFirst(bill.id, "1234", "Wrong table");
    expect(rows("products")[0]).toMatchObject({ stockBaseQty: -12, stockTrackingEnabled: false });
    expect(rows("inventory_movements")).toEqual([]);
    expect(rows("bills")[0]).toMatchObject({ status: "cancelled" });
  });

  it("projects per-pack stock on offline sale and restores the same pack on cancellation", async () => {
    const packetProduct: Product & Record<string, unknown> = {
      ...rows("products")[0],
      id: "product_packets",
      name: "Noodles",
      packagingMode: "per_pack",
      baseUnit: "piece",
      stockBaseQty: 60,
      stockQuantity: 60,
      defaultPricePerRateUnit: 60,
      sellingUnits: [
        { id: "unit_pack_6", name: "Pack of 6", unitType: "pack", unitCode: "pack6", conversionToBase: 6, defaultPrice: 60, onHandQty: 10, isDefault: true, isActive: true },
      ],
    };
    dbState.committed.products = [packetProduct];
    dbState.instant.products = [packetProduct];
    dbState.instant.inventory = [packetProduct];

    const bill = await createBillLocalFirst(billInput({
      customerId: undefined,
      customerName: "Walk-in",
      customerMobile: undefined,
      items: [{
        productId: packetProduct.id,
        sellingUnitId: "unit_pack_6",
        sellingUnitCode: "pack6",
        sellingUnitLabel: "Pack of 6",
        conversionToBase: 6,
        name: packetProduct.name,
        quantity: 2,
        enteredUnit: "Pack of 6",
        ratePerRateUnit: 60,
        gstRate: 0,
      }],
      actualAmount: 120,
      buyerPaidAmount: 120,
      payments: [{ mode: BillPaymentMode.cash, amount: 120 }],
    }));

    expect(rows("products")[0]).toEqual(expect.objectContaining({
      stockBaseQty: 48,
      sellingUnits: [expect.objectContaining({ id: "unit_pack_6", onHandQty: 8 })],
    }));

    await cancelBillWithOwnerPinLocalFirst(bill.id, "1234", "Wrong pack selected");

    expect(rows("products")[0]).toEqual(expect.objectContaining({
      stockBaseQty: 60,
      sellingUnits: [expect.objectContaining({ id: "unit_pack_6", onHandQty: 10 })],
    }));
    expect(rows("inventory_movements").filter((row) => row.billId === bill.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "sale", quantity_delta: -12 }),
      expect.objectContaining({ action: "cancel_reversal", quantity_delta: 12 }),
    ]));
  });

  it("reverses a server-hydrated snake-case Udhar bill locally", async () => {
    dbState.committed.customers = [{
      ...rows("customers")[0],
      udharAmount: undefined,
      totalUdhar: undefined,
      udhar_amount: 206,
      total_udhar: 206,
    }];
    dbState.committed.bills = [{
      id: "server_bill_snake",
      local_id: "bill_local_snake",
      server_id: "server_bill_snake",
      billNumber: "KOS-2026-000099",
      billType: "normal_sale",
      status: "completed",
      sync_status: "synced",
      customer_id: "customer_ramesh",
      customer_name: "Ramesh",
      grand_total: 6,
      paid_amount: 0,
      items: [],
    }];

    await cancelBillWithOwnerPinLocalFirst("server_bill_snake", "1234", "Server bill QA");

    expect(rows("customers")[0]).toEqual(expect.objectContaining({
      udharAmount: 200,
      udhar_amount: 200,
      totalUdhar: 200,
      total_udhar: 200,
    }));
    expect(rows("customer_ledger")).toEqual([
      expect.objectContaining({
        id: "ledger_cancel_bill_local_snake",
        customerId: "customer_ramesh",
        amount: -6,
        type: "bill_cancel_correction",
      }),
    ]);
  });

  it("allows sale beyond available stock and carries the negative balance until stock is added", async () => {
    const bill = await createBillLocalFirst(billInput({
      items: [{
        productId: "product_sugar",
        name: "Sugar",
        quantity: 20,
        enteredUnit: "kg",
        ratePerRateUnit: 50,
        gstRate: 0,
      }],
      actualAmount: 1000,
      buyerPaidAmount: 1000,
      payments: [{ mode: BillPaymentMode.cash, amount: 1000 }],
    }));

    expect(rows("products")[0]).toEqual(expect.objectContaining({
      id: "product_sugar",
      stockBaseQty: -10,
      stockQuantity: -10,
      stockNeedsReview: true,
    }));
    expect(rows("inventory_movements").find((row) => row.billId === bill.id)).toEqual(expect.objectContaining({
      action: "sale",
      product_id: "product_sugar",
      quantity_delta: -20,
      stock_before: 10,
      stock_after: -10,
      negative_stock_warning: expect.stringContaining("Stock negative after bill"),
    }));

    await recordPurchaseLocalFirst({
      productId: "product_sugar",
      quantity: 15,
      enteredUnit: "kg",
      supplierName: "Govind Traders",
      invoiceNumber: "INV-NEG-RESTOCK",
      billAmount: 750,
      purchasePaymentStatus: "paid",
      purchasePaymentMode: "cash",
      purchasePaidAmount: 750,
      purchaseDueAmount: 0,
      costPerRateUnit: 50,
      note: "Restock after negative sale",
    });

    expect(rows("products")[0]).toEqual(expect.objectContaining({
      id: "product_sugar",
      stockBaseQty: 5,
      stockQuantity: 5,
      stockNeedsReview: false,
    }));
  });

  it("pays a purchase due in small partial payments until settled, rejecting overpay", async () => {
    await recordPurchaseLocalFirst({
      productId: "product_sugar",
      quantity: 10,
      enteredUnit: "kg",
      supplierName: "Govind Traders",
      invoiceNumber: "INV-100",
      billAmount: 500,
      purchasePaymentStatus: "partial",
      purchasePaymentMode: "cash",
      purchasePaidAmount: 100,
      purchaseDueAmount: 400,
    });
    const movement = rows("inventory_movements").find((row) => row.action === "purchase");
    const purchaseRowId = String(movement?.id);

    // First small payment: ₹150 cash → paid 250, due 250, still partial.
    await recordPurchasePaymentLocal(purchaseDisplayRow({ id: purchaseRowId }), { amount: 150, mode: "cash" });
    expect(rows("inventory_movements").find((row) => row.action === "purchase")).toEqual(expect.objectContaining({
      purchase_paid_amount: 250,
      purchase_due_amount: 250,
      purchase_payment_status: "partial",
    }));

    // Overpaying the remaining due is rejected before any write.
    await expect(
      recordPurchasePaymentLocal(purchaseDisplayRow({ id: purchaseRowId, paid: 250, due: 250 }), { amount: 300, mode: "cash" }),
    ).rejects.toThrow(/exceed the due/i);

    // Second payment clears the rest via UPI → fully paid.
    await recordPurchasePaymentLocal(purchaseDisplayRow({ id: purchaseRowId, paid: 250, due: 250 }), { amount: 250, mode: "upi" });
    expect(rows("inventory_movements").find((row) => row.action === "purchase")).toEqual(expect.objectContaining({
      purchase_paid_amount: 500,
      purchase_due_amount: 0,
      purchase_payment_status: "paid",
      // How the purchase was first settled, not how it was last topped up.
      // Each payment carries its own mode, and the money statement splits the
      // opening amount by this field — letting a later UPI settlement rewrite
      // it moved the original cash into the UPI column.
      purchase_payment_mode: "cash",
    }));
    // Every payment has an immutable local row and its own exactly-once server operation.
    expect(rows("payments").filter((row) => row.kind === "supplier_payment")).toHaveLength(2);
    expect(rows("sync_outbox").filter((row) => row.operation_type === "RECORD_SUPPLIER_PAYMENT")).toHaveLength(2);

    const lastPayment = rows("payments").filter((row) => row.kind === "supplier_payment")[1];
    await reverseSupplierPaymentLocal(
      purchaseDisplayRow({ id: purchaseRowId, paid: 500, due: 0 }),
      { ...lastPayment, server_id: "reconciled_purchase_history_id" },
      { reason: "Duplicate UPI entry", ownerPin: "1234" },
    );
    expect(rows("inventory_movements").find((row) => row.action === "purchase")).toEqual(expect.objectContaining({
      purchase_paid_amount: 250,
      purchase_due_amount: 250,
      purchase_payment_status: "partial",
    }));
    expect(rows("payments").find((row) => row.id === lastPayment.id)).toEqual(expect.objectContaining({ status: "reversed" }));
    expect(rows("sync_outbox").filter((row) => row.operation_type === "REVERSE_SUPPLIER_PAYMENT")).toHaveLength(1);
    expect(rows("sync_outbox").find((row) => row.operation_type === "REVERSE_SUPPLIER_PAYMENT")?.payload).toEqual(expect.objectContaining({ paymentId: lastPayment.id }));
  });

  it("serializes stale supplier payments so two tabs cannot overpay one purchase", async () => {
    await recordPurchaseLocalFirst({
      productId: "product_sugar",
      quantity: 6,
      enteredUnit: "kg",
      supplierName: "Govind Traders",
      invoiceNumber: "INV-RACE",
      billAmount: 300,
      purchasePaymentStatus: "due",
      purchasePaidAmount: 0,
      purchaseDueAmount: 300,
    });
    const movement = rows("inventory_movements").find((row) => row.action === "purchase");
    const stale = purchaseDisplayRow({ id: String(movement?.id), amount: 300, paid: 0, due: 300 });

    const results = await Promise.allSettled([
      recordPurchasePaymentLocal(stale, { amount: 200, mode: "cash" }),
      recordPurchasePaymentLocal(stale, { amount: 200, mode: "upi" }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(String((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/₹100|due amount/i);
    expect(rows("inventory_movements").find((row) => row.id === movement?.id)).toEqual(expect.objectContaining({
      purchase_paid_amount: 200,
      purchase_due_amount: 100,
    }));
    expect(rows("payments").filter((row) => row.kind === "supplier_payment")).toHaveLength(1);
    expect(rows("sync_outbox").filter((row) => row.operation_type === "RECORD_SUPPLIER_PAYMENT")).toHaveLength(1);
  });

  it("keeps udhar unchanged when a bill is hidden or restored from history", async () => {
    const bill = await createBillLocalFirst(billInput());
    expect(rows("customers")[0]).toEqual(expect.objectContaining({ udharAmount: 200 }));

    await softDeleteBillWithOwnerPinLocalFirst(bill.id, "1234", "wrong bill");
    expect(rows("customers")[0]).toEqual(expect.objectContaining({ udharAmount: 200, totalUdhar: 200 }));
    expect(rows("customer_ledger").some((entry) => entry.type === "bill_cancel_correction")).toBe(false);
    expect(rows("sync_outbox").at(-1)).toEqual(expect.objectContaining({ operation_type: "SOFT_DELETE_BILL_PENDING" }));

    await restoreBillWithOwnerPinLocalFirst(bill.id, "1234", "restore it");
    expect(rows("customers")[0]).toEqual(expect.objectContaining({ udharAmount: 200, totalUdhar: 200 }));
    expect(rows("customer_ledger").some((entry) => entry.type === "bill_restore_correction")).toBe(false);
    expect(rows("sync_outbox").at(-1)).toEqual(expect.objectContaining({ operation_type: "RESTORE_BILL_PENDING" }));
  });

  it("rolls back bill hiding, audit, and sync intent together", async () => {
    const bill = await createBillLocalFirst(billInput());
    const beforeAuditCount = rows("local_audit_logs").length;
    const beforeOutboxCount = rows("sync_outbox").length;
    dbState.failTransactionBeforeCommit = true;

    await expect(
      softDeleteBillWithOwnerPinLocalFirst(bill.id, "1234", "wrong duplicate"),
    ).rejects.toThrow("simulated transaction commit failure");

    expect(rows("bills").find((row) => row.id === bill.id)).not.toEqual(
      expect.objectContaining({ deletedAt: expect.any(String) }),
    );
    expect(rows("local_audit_logs")).toHaveLength(beforeAuditCount);
    expect(rows("sync_outbox")).toHaveLength(beforeOutboxCount);
  });

  it("keeps bill credit, same-amount udhar payments, reversal, purchase, and outbox output consistent", async () => {
    const bill = await createBillLocalFirst(billInput());

    expect(rows("bills")).toHaveLength(1);
    expect(rows("bill_items")).toHaveLength(1);
    expect(rows("payments")).toHaveLength(0);
    expect(rows("inventory_movements")).toEqual([
      expect.objectContaining({ action: "sale", product_id: "product_sugar", quantity_delta: -4 }),
    ]);
    expect(rows("customers")[0]).toEqual(expect.objectContaining({ id: "customer_ramesh", udharAmount: 200, totalUdhar: 200 }));
    expect(calculateLedgerBalance(ledgerFor("customer_ramesh"))).toBe(200);
    expect(rows("sync_outbox").filter((row) => row.operation_type === "CREATE_BILL")).toHaveLength(1);
    expect(rows("sync_outbox").find((row) => row.operation_type === "CREATE_BILL")).toEqual(expect.objectContaining({
      entity_id: bill.id,
      payload: expect.objectContaining({
        paidAmount: 0,
        creditAmount: 200,
        dueAmount: 200,
        payments: [],
        ledgerEntries: [expect.objectContaining({ amount: 200, customerId: "customer_ramesh" })],
      }),
    }));

    const firstPayment = await recordPaymentLocalFirst("customer_ramesh", { amount: 100, mode: "cash", note: "First half" });
    const secondPayment = await recordPaymentLocalFirst("customer_ramesh", { amount: 100, mode: "cash", note: "Second half" });

    expect(rows("payments").filter((row) => row.status === "active")).toHaveLength(2);
    expect(rows("customer_ledger").filter((row) => row.type === "PAYMENT")).toHaveLength(2);
    expect(calculateLedgerBalance(ledgerFor("customer_ramesh"))).toBe(0);
    expect(rows("customers")[0]).toEqual(expect.objectContaining({ udharAmount: 0, totalUdhar: 0 }));
    expect(rows("sync_outbox").filter((row) => row.operation_type === "RECORD_PAYMENT")).toHaveLength(2);
    const paymentOutboxKeys = rows("sync_outbox")
      .filter((row) => row.operation_type === "RECORD_PAYMENT")
      .map((row) => String(row.idempotency_key));
    expect(paymentOutboxKeys).toHaveLength(2);
    expect(new Set(paymentOutboxKeys).size).toBe(2);
    expect(paymentOutboxKeys.every((key) => key.startsWith("record-payment:customer_ramesh:payment_"))).toBe(true);

    await expect(recordPaymentLocalFirst("customer_ramesh", { amount: 1, mode: "cash" }))
      .rejects.toMatchObject({ code: "UDHAR_PAYMENT_EXCEEDS_OUTSTANDING" });

    await reversePaymentWithOwnerPinLocalFirst({
      paymentId: secondPayment.paymentId,
      ownerPin: "1234",
      reason: "Wrong tender selected",
    });

    expect(rows("payments").find((row) => row.id === secondPayment.paymentId)).toEqual(expect.objectContaining({ status: "reversed" }));
    expect(calculateLedgerBalance(ledgerFor("customer_ramesh"))).toBe(100);
    expect(rows("customers")[0]).toEqual(expect.objectContaining({ udharAmount: 100, totalUdhar: 100 }));
    expect(rows("sync_outbox").filter((row) => row.operation_type === "REVERSE_PAYMENT")).toHaveLength(1);

    const purchase = await recordPurchaseLocalFirst({
      productId: "product_sugar",
      quantity: 10,
      enteredUnit: "kg",
      supplierName: "Govind Traders",
      invoiceNumber: "INV-100",
      billAmount: 500,
      purchasePaymentStatus: "partial",
      purchasePaymentMode: "cash",
      purchasePaidAmount: 100,
      purchaseDueAmount: 400,
      purchaseDueDate: "2026-06-30",
      costPerRateUnit: 50,
      note: "Counter test purchase",
    });
    // Use the id the engine actually assigned (a global counter) instead of guessing it,
    // so the edit/mark-paid flow resolves the same row the purchase just created.
    const purchaseRowId = (purchase.movement as { id: string }).id;

    expect(rows("products")[0]).toEqual(expect.objectContaining({ id: "product_sugar", stockBaseQty: 16, stockQuantity: 16, costPerRateUnit: 46.25 }));
    expect(rows("inventory_movements").find((row) => row.action === "purchase")).toEqual(expect.objectContaining({
      product_id: "product_sugar",
      invoice_number: "INV-100",
      purchase_payment_status: "partial",
      purchase_paid_amount: 100,
      purchase_due_amount: 400,
      purchase_due_date: "2026-06-30",
    }));
    expect(rows("sync_outbox").find((row) => row.operation_type === "STOCK_PURCHASE")).toEqual(expect.objectContaining({
      payload: expect.objectContaining({
        purchasePaymentStatus: "partial",
        purchasePaidAmount: 100,
        purchaseDueAmount: 400,
        purchaseDueDate: "2026-06-30",
      }),
    }));

    await updatePurchaseLocal(purchaseDisplayRow({ id: purchaseRowId }), {
      supplierName: "Govind Traders",
      invoiceNumber: "INV-100",
      amount: 500,
      paid: 250,
      due: 250,
      paymentMode: "cash",
      status: "partial",
      ownerPin: "1234",
    });
    expect(rows("inventory_movements").find((row) => row.action === "purchase")).toEqual(expect.objectContaining({
      purchase_paid_amount: 250,
      purchase_due_amount: 250,
      purchase_payment_status: "partial",
    }));

    await markPurchasePaidLocal(purchaseDisplayRow({ id: purchaseRowId, paid: 250, due: 250 }), "upi", "1234");
    expect(rows("inventory_movements").find((row) => row.action === "purchase")).toEqual(expect.objectContaining({
      purchase_paid_amount: 500,
      purchase_due_amount: 0,
      purchase_payment_status: "paid",
      purchase_payment_mode: "upi",
    }));
    expect(rows("sync_outbox").filter((row) => row.operation_type === "UPDATE_PURCHASE_BILL")).toHaveLength(2);

    expect(firstPayment.amount).toBe(100);
    expect(secondPayment.amount).toBe(100);
    expect(new Set(rows("sync_outbox").map((row) => row.op_id)).size).toBe(rows("sync_outbox").length);
  });
});
