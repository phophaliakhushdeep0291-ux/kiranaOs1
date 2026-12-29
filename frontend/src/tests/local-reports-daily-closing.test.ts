import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  tenantId: "tenant_reports",
  storeId: "store_reports",
  rows: {} as Record<string, Array<Record<string, unknown>>>,
}));

function inScope<T>(rows: T[]): T[] {
  return rows.filter((row) => {
    const record = row as Record<string, unknown>;
    return (
      record.tenant_id === state.tenantId && record.store_id === state.storeId
    );
  });
}

vi.mock("@/lib/offline/context", () => ({
  getOfflineScope: vi.fn(() => ({
    tenant_id: state.tenantId,
    store_id: state.storeId,
    device_id: "device_reports",
  })),
  nowIso: vi.fn(() => new Date().toISOString()),
}));

vi.mock("@/lib/offline/db", () => ({
  offlineDB: {
    getAll: vi.fn(async (table: string) => state.rows[table] ?? []),
  },
  filterRowsForCurrentScope: vi.fn(inScope),
}));

import {
  buildDailyClosingReport,
  buildLocalReportSnapshot,
} from "@/features/core/reports/local-reporting";
import { offlineDB } from "@/lib/offline/db";

describe("financial read failures cannot become confirmed zero totals", () => {
  it.each(["bills", "bill_items", "payments", "customer_ledger", "products", "customers", "suppliers", "inventory_movements", "purchase_bills", "sync_outbox", "sync_conflicts"])("rejects reports and closing if %s cannot be read, then recovers", async (table) => {
    const getAll = vi.mocked(offlineDB.getAll);
    const original = getAll.getMockImplementation()!;
    getAll.mockImplementation(async (name) => {
      if (name === table) throw new Error(`unreadable:${table}`);
      return original(name);
    });
    try {
      await expect(buildLocalReportSnapshot({ from: "2026-06-06", to: "2026-06-06" })).rejects.toThrow(`unreadable:${table}`);
      await expect(buildDailyClosingReport("2026-06-06")).rejects.toThrow(`unreadable:${table}`);
    } finally { getAll.mockImplementation(original); }
    await expect(buildDailyClosingReport("2026-06-06")).resolves.toHaveProperty("date", "2026-06-06");
  });
});

const scope = {
  tenant_id: "tenant_reports",
  store_id: "store_reports",
  device_id: "device_reports",
};

function bill(
  id: string,
  createdAt: string,
  overrides: Record<string, unknown> = {},
) {
  const grandTotal = Number(
    overrides.grandTotal ?? overrides.totalAmount ?? 100,
  );
  const paidAmount = Number(overrides.paidAmount ?? grandTotal);
  return {
    id,
    billNo: id,
    billNumber: id,
    billType: "normal_sale",
    status: "paid",
    grandTotal,
    totalAmount: grandTotal,
    paidAmount,
    buyerPaidAmount: paidAmount,
    creditAmount: Math.max(0, grandTotal - paidAmount),
    discount: 0,
    createdAt,
    created_at: createdAt,
    sync_status: "synced",
    ...scope,
    ...overrides,
  };
}

function payment(
  id: string,
  paidAt: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    mode: "cash",
    amount: 100,
    paidAt,
    paid_at: paidAt,
    createdAt: paidAt,
    created_at: paidAt,
    status: "active",
    sync_status: "synced",
    ...scope,
    ...overrides,
  };
}

function billItem(
  id: string,
  billId: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    billId,
    bill_id: billId,
    productId: "product_sugar",
    product_id: "product_sugar",
    name: "Sugar",
    quantity: 1,
    ratePerRateUnit: 100,
    rate_per_rate_unit: 100,
    line_total: 100,
    sync_status: "synced",
    ...scope,
    ...overrides,
  };
}

function product(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: "Sugar",
    category: "grocery",
    defaultPricePerRateUnit: 100,
    costPrice: 60,
    stockBaseQty: 20,
    lowStockThreshold: 5,
    sync_status: "synced",
    ...scope,
    ...overrides,
  };
}

function ledger(
  id: string,
  createdAt: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    customerId: "customer_1",
    customer_id: "customer_1",
    type: "PAYMENT",
    source_type: "payment",
    amount: -50,
    entry_at: createdAt,
    createdAt,
    created_at: createdAt,
    sync_status: "synced",
    ...scope,
    ...overrides,
  };
}

function setRows(rows: Record<string, Array<Record<string, unknown>>>) {
  state.rows = {
    bills: [],
    bill_items: [],
    payments: [],
    customer_ledger: [],
    products: [],
    customers: [],
    inventory_movements: [],
    sync_outbox: [],
    ...rows,
  };
}

describe("local reports and daily closing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-06T12:00:00.000Z"));
    state.tenantId = "tenant_reports";
    state.storeId = "store_reports";
    setRows({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconciles a hand-calculated day across reports, profit detail and cash closing", async () => {
    const at = "2026-06-06T10:00:00";
    setRows({
      bills: [
        bill("sale", at, { subtotal: 300, grandTotal: 270, discount: 30, waivedAmount: 2.5, paidAmount: 220,
          creditAmount: 47.5, cashAmount: 100.25, upiAmount: 69.75, bankAmount: 50,
          items: [{ productId: "a", quantity: 1, lineTotal: 100, lineCost: 60 }, { productId: "b", quantity: 1, lineTotal: 200, lineCost: 100 }],
        }),
        bill("return", at, { billType: "sales_return", grandTotal: -30.5, paidAmount: -20.25, cashAmount: -20.25, creditAmount: -10.25,
          items: [{ productId: "a", quantity: -0.305, lineTotal: -30.5, lineCost: -18.3 }],
        }),
      ],
      customer_ledger: [
        ledger("old-debt", "2026-06-05T10:00:00", { type: "BILL", source_type: "bill", amount: 100 }),
        ledger("new-debt", at, { type: "BILL", source_type: "bill", billId: "sale", amount: 47.5 }),
        ledger("refund-debt", at, { type: "ADJUSTMENT", source_type: "sales_return", amount: -10.25 }),
        ledger("old-payment", at, { type: "PAYMENT", amount: -20.25, mode: "cash" }),
      ],
      purchase_bills: [{ id: "purchase", billAmount: 100, purchasePaidAmount: 70.5, purchaseDueAmount: 29.5, purchasePaymentMode: "cash", createdAt: at, ...scope }],
    });
    const drawer = { openingCash: 100, cashIn: 25, cashOut: 10.25, cashExpenses: 12.25 };
    const report = await buildLocalReportSnapshot({ from: "2026-06-06", to: "2026-06-06" }, drawer);
    const closing = await buildDailyClosingReport("2026-06-06", drawer);
    // Net sales 270 - 30.50; profit 300 - 160 - 30 - 2.50 - (30.50 - 18.30).
    expect(report.selected).toMatchObject({ sales: 239.5, profitEstimate: 95.3, cashSales: 80, upiSales: 69.75, bankSales: 50, udharSales: 37.25 });
    expect(report.pendingUdhar).toBe(117);
    expect(report.topProducts.reduce((sum, row) => Math.round(sum + row.profitEstimate * 100), 0)).toBe(9530);
    // 100 opening + 25 pay-in + 80 sales + 20.25 recovery - 70.50 supplier - 12.25 expense - 10.25 pay-out.
    expect(closing).toMatchObject({ totalSales: 239.5, profitEstimate: 95.3, cashReceived: 100.25, upiReceived: 69.75,
      bankReceived: 50, udharGiven: 37.25, oldUdharCashReceived: 20.25, purchaseCashPaid: 70.5, expectedCashInDrawer: 132.25 });
    expect(report.paymentBreakdown.netCashInHand).toBe(132.25);
  });

  it("prepares fresh history after a local edit and never reuses another shop's rows", async () => {
    const sale = { ...bill("same-id", "2026-06-06T10:00:00.000Z", { grandTotal: 100 }), cashAmount: 100 };
    setRows({ bills: [sale] });
    const range = { from: "2026-06-06", to: "2026-06-06" };
    expect((await buildLocalReportSnapshot(range)).selected.sales).toBe(100);
    sale.grandTotal = 125;
    sale.cashAmount = 125;
    expect((await buildLocalReportSnapshot(range)).paymentBreakdown.cash).toBe(125);
    state.tenantId = "other-tenant";
    state.storeId = "other-store";
    state.rows.bills.push({ ...sale, tenant_id: state.tenantId, store_id: state.storeId, grandTotal: 50, cashAmount: 50 });
    const otherShop = await buildLocalReportSnapshot(range);
    expect(otherShop.selected.sales).toBe(50);
    expect(otherShop.paymentBreakdown.cash).toBe(50);
  });

  it("buckets stock by the counter's calendar day using business date before upload time", async () => {
    const start = new Date(2026, 5, 6).getTime();
    const next = new Date(2026, 5, 7).getTime();
    setRows({ inventory_movements: [
      { id: "first", action: "purchase", changeBaseQty: 1, purchaseBillAmount: 10.25,
        createdAt: new Date(start).toISOString(), ...scope },
      { id: "last", action: "purchase", changeBaseQty: 1, purchaseBillAmount: 20.25,
        businessDate: new Date(next - 1).toISOString(), createdAt: new Date(next).toISOString(), ...scope },
      { id: "next", action: "purchase", changeBaseQty: 1, purchaseBillAmount: 99,
        createdAt: new Date(next).toISOString(), ...scope },
    ] });
    const report = await buildLocalReportSnapshot({ from: "2026-06-06", to: "2026-06-07" });
    expect(report.dailyTrend.map((point) => point.stockIn)).toEqual([30.50, 99]);
  });

  it("builds a 7-day report from local Dexie data", async () => {
    setRows({
      bills: [
        bill("bill_today", "2026-06-06T10:00:00.000Z", { grandTotal: 150 }),
        bill("bill_inside_window", "2026-05-31T10:00:00.000Z", {
          grandTotal: 100,
        }),
        bill("bill_old", "2026-05-30T10:00:00.000Z", { grandTotal: 999 }),
      ],
      payments: [
        payment("pay_today", "2026-06-06T10:00:00.000Z", {
          bill_id: "bill_today",
          amount: 150,
        }),
        payment("pay_inside_window", "2026-05-31T10:00:00.000Z", {
          bill_id: "bill_inside_window",
          amount: 100,
        }),
        payment("pay_old", "2026-05-30T10:00:00.000Z", {
          bill_id: "bill_old",
          amount: 999,
        }),
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.sevenDay.sales).toBe(250);
    expect(snapshot.sevenDay.bills).toBe(2);
  });

  it("keeps late sale, exchange, refund and collection copies off the reconnect day's drawer", async () => {
    const synced = "2026-06-08T10:00:00.000Z";
    const sold = "2026-06-05T10:00:00.000Z";
    const returned = "2026-06-06T10:00:00.000Z";
    const tender = (id: string, amount: number) => payment("pay-" + id, synced, {
      billId: id, bill_id: id, amount, status: "confirmed",
    });
    const refund = (id: string) => bill(id, synced, {
      business_date: returned, grandTotal: -100, billType: "sales_return", payments: [tender(id, -100)],
    });
    setRows({
      bills: [
        bill("original", synced, { businessDate: sold, grandTotal: 400, paidAmount: 100, creditAmount: 300 }),
        refund("cash-return"), refund("exchange"),
        bill("replacement", synced, { businessDate: returned, grandTotal: 150 }),
        bill("credit-return", synced, { businessDate: returned, grandTotal: -100, billType: "sales_return", paidAmount: 0, creditAmount: -100 }),
      ],
      payments: [
        tender("original", 100), tender("cash-return", -100), tender("exchange", -100), tender("replacement", 150),
        payment("recovered", synced, { customer_id: "customer_1", amount: 75 }),
      ],
      customer_ledger: [
        ledger("debt-relief", synced, { businessDate: returned, bill_id: "credit-return", mode: "return", amount: -100 }),
        ledger("collection", synced, { business_date: returned, payment_id: "recovered", amount: -75, mode: "cash" }),
      ],
    });
    expect(await buildDailyClosingReport("2026-06-05")).toMatchObject({
      totalSales: 400, udharGiven: 300, expectedCashInDrawer: 100,
    });
    expect(await buildDailyClosingReport("2026-06-06")).toMatchObject({
      totalSales: -150, oldUdharPaymentReceived: 75, udharGiven: -100, expectedCashInDrawer: 25,
    });
    expect(await buildDailyClosingReport("2026-06-08")).toMatchObject({
      totalSales: 0, oldUdharPaymentReceived: 0, expectedCashInDrawer: 0,
    });
  });

  it("daily closing calculates cash correctly", async () => {
    setRows({
      bills: [bill("bill_cash", "2026-06-06T09:00:00.000Z")],
      payments: [
        payment("payment_cash", "2026-06-06T09:05:00.000Z", {
          bill_id: "bill_cash",
          mode: "cash",
          amount: 100,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.cashReceived).toBe(100);
    expect(closing.expectedCashInDrawer).toBe(100);
  });

  it("daily closing calculates UPI correctly", async () => {
    setRows({
      bills: [bill("bill_upi", "2026-06-06T09:00:00.000Z", { grandTotal: 75 })],
      payments: [
        payment("payment_upi", "2026-06-06T09:05:00.000Z", {
          bill_id: "bill_upi",
          mode: "upi",
          amount: 75,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.upiReceived).toBe(75);
    expect(closing.cashReceived).toBe(0);
  });

  it("daily closing calculates udhar correctly", async () => {
    setRows({
      bills: [
        bill("bill_udhar", "2026-06-06T10:00:00.000Z", {
          grandTotal: 100,
          paidAmount: 40,
          buyerPaidAmount: 40,
          creditAmount: 60,
          customerId: "customer_1",
          customer_id: "customer_1",
        }),
      ],
      payments: [
        payment("payment_cash", "2026-06-06T10:05:00.000Z", {
          bill_id: "bill_udhar",
          customer_id: "customer_1",
          mode: "cash",
          amount: 40,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.totalSales).toBe(100);
    expect(closing.cashReceived).toBe(40);
    expect(closing.udharGiven).toBe(60);
  });

  it("includes old udhar payments correctly", async () => {
    setRows({
      bills: [
        bill("bill_today", "2026-06-06T10:00:00.000Z", { grandTotal: 80 }),
      ],
      payments: [
        payment("payment_sale", "2026-06-06T10:05:00.000Z", {
          bill_id: "bill_today",
          mode: "cash",
          amount: 80,
        }),
        payment("payment_old_udhar", "2026-06-06T11:00:00.000Z", {
          bill_id: null,
          customer_id: "customer_1",
          mode: "cash",
          amount: 35,
        }),
      ],
      customer_ledger: [
        ledger("ledger_old_udhar", "2026-06-06T11:00:00.000Z", {
          bill_id: null,
          payment_id: "payment_old_udhar",
          amount: -35,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.cashReceived).toBe(115);
    expect(closing.oldUdharPaymentReceived).toBe(35);
  });

  it("does not count orphan sale payment echoes as old udhar recovery", async () => {
    setRows({
      bills: [
        bill("bill_today_udhar", "2026-06-06T10:00:00.000Z", {
          grandTotal: 49500,
          paidAmount: 45000,
          buyerPaidAmount: 45000,
          creditAmount: 4500,
          customerId: "customer_1",
          customer_id: "customer_1",
          payments: [{ mode: "cash", amount: 45000 }],
        }),
      ],
      payments: [
        payment("payment_sale_orphan_echo", "2026-06-06T10:02:00.000Z", {
          bill_id: null,
          customer_id: "customer_1",
          mode: "cash",
          amount: 45000,
        }),
        payment("payment_old_udhar_real", "2026-06-06T11:00:00.000Z", {
          bill_id: null,
          customer_id: "customer_1",
          mode: "cash",
          amount: 4000,
        }),
      ],
      customer_ledger: [
        ledger("ledger_old_udhar_real", "2026-06-06T11:00:00.000Z", {
          bill_id: null,
          payment_id: "payment_old_udhar_real",
          source_id: "payment_old_udhar_real",
          amount: -4000,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.totalSales).toBe(49500);
    expect(closing.udharGiven).toBe(4500);
    expect(closing.oldUdharPaymentReceived).toBe(4000);
    expect(closing.oldUdharCashReceived).toBe(4000);
    expect(closing.oldUdharUpiReceived).toBe(0);
    expect(closing.cashSales).toBe(45000);
    expect(closing.upiSales).toBe(0);
    expect(closing.cashReceived).toBe(49000);
    expect(closing.expectedCashInDrawer).toBe(49000);
  });

  it("subtracts same-day sale cash before treating loose payment rows as old udhar", async () => {
    setRows({
      bills: [
        bill("bill_today_cash_udhar", "2026-06-06T10:00:00.000Z", {
          grandTotal: 49590,
          paidAmount: 45090,
          buyerPaidAmount: 45090,
          creditAmount: 4500,
          customerId: "customer_1",
          customer_id: "customer_1",
          payments: [{ mode: "cash", amount: 45090, paidAt: "2026-06-06T10:00:00.000Z" }],
        }),
      ],
      payments: [
        payment("payment_sale_loose_late_echo", "2026-06-06T17:30:00.000Z", {
          bill_id: null,
          customer_id: "customer_1",
          mode: "cash",
          amount: 45090,
        }),
        payment("payment_old_udhar_loose", "2026-06-06T18:00:00.000Z", {
          bill_id: null,
          customer_id: "customer_1",
          mode: "cash",
          amount: 4000,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.totalSales).toBe(49590);
    expect(closing.udharGiven).toBe(4500);
    expect(closing.oldUdharPaymentReceived).toBe(4000);
    expect(closing.oldUdharCashReceived).toBe(4000);
    expect(closing.oldUdharUpiReceived).toBe(0);
    expect(closing.cashSales).toBe(45090);
    expect(closing.upiSales).toBe(0);
    expect(closing.cashReceived).toBe(49090);
    expect(closing.expectedCashInDrawer).toBe(49090);
  });

  it("matches synced payment rows through bill id aliases before old udhar classification", async () => {
    setRows({
      bills: [
        bill("bill_local", "2026-06-06T10:00:00.000Z", {
          server_id: "bill_server",
          grandTotal: 100,
          paidAmount: 100,
          buyerPaidAmount: 100,
        }),
      ],
      payments: [
        payment("payment_server_alias", "2026-06-06T10:04:00.000Z", {
          bill_id: null,
          server_bill_id: "bill_server",
          mode: "cash",
          amount: 100,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.cashReceived).toBe(100);
    expect(closing.oldUdharPaymentReceived).toBe(0);
  });

  it("subtracts supplier purchase cash paid and tracks purchase due", async () => {
    setRows({
      bills: [
        bill("bill_today", "2026-06-06T10:00:00.000Z", { grandTotal: 100 }),
      ],
      payments: [
        payment("payment_sale", "2026-06-06T10:05:00.000Z", {
          bill_id: "bill_today",
          mode: "cash",
          amount: 100,
        }),
        payment("payment_old_udhar", "2026-06-06T11:00:00.000Z", {
          bill_id: null,
          customer_id: "customer_1",
          mode: "cash",
          amount: 50,
        }),
      ],
      inventory_movements: [
        {
          id: "purchase_1",
          productId: "product_sugar",
          product_id: "product_sugar",
          productName: "Sugar",
          type: "purchase",
          action: "purchase",
          billAmount: 120,
          bill_amount: 120,
          purchasePaidAmount: 70,
          purchase_paid_amount: 70,
          purchaseDueAmount: 50,
          purchase_due_amount: 50,
          purchasePaymentMode: "cash",
          purchase_payment_mode: "cash",
          createdAt: "2026-06-06T12:00:00.000Z",
          created_at: "2026-06-06T12:00:00.000Z",
          sync_status: "pending_sync",
          ...scope,
        },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });
    const closing = await buildDailyClosingReport("2026-06-06");

    expect(snapshot.paymentBreakdown.cashIn).toBe(150);
    expect(snapshot.paymentBreakdown.purchaseCashPaid).toBe(70);
    expect(snapshot.paymentBreakdown.purchaseDue).toBe(50);
    expect(snapshot.paymentBreakdown.netCashInHand).toBe(80);
    expect(closing.expectedCashInDrawer).toBe(80);
    expect(closing.purchaseDue).toBe(50);
  });

  it("values stock-out movements in the product rate unit, not raw base grams", async () => {
    setRows({
      products: [
        product("product_sugar", {
          displayUnit: "kg",
          rateUnit: "kg",
          stockBaseQty: 10_000,
          costPerRateUnit: 60,
          costPrice: 60,
        }),
      ],
      inventory_movements: [
        {
          id: "sale_stock_out_20kg",
          productId: "product_sugar",
          product_id: "product_sugar",
          productName: "Sugar",
          type: "sale",
          action: "sale",
          changeBaseQty: -20_000,
          change_base_qty: -20_000,
          quantityDelta: -20_000,
          quantity_delta: -20_000,
          createdAt: "2026-06-06T12:00:00.000Z",
          created_at: "2026-06-06T12:00:00.000Z",
          sync_status: "synced",
          ...scope,
        },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.stockMovement.totalOut).toBe(1200);
    expect(snapshot.dailyTrend.at(-1)?.stockOut).toBe(1200);
  });

  it("values named-pack opening stock with the same conversion as Inventory", async () => {
    setRows({
      products: [
        product("product_named_pack", {
          displayUnit: "Gram 1 Piece",
          rateUnit: "Gram 1 Piece",
          baseUnit: "gram",
          stockBaseQty: 10_000,
          costPerRateUnit: 680,
          costPrice: 680,
          sellingUnits: [
            {
              id: "unit_named_pack",
              unitCode: "gram-1-piece",
              name: "Gram 1 Piece",
              unitType: "kg",
              conversionToBase: 1_000,
              isDefault: true,
              isActive: true,
            },
          ],
        }),
      ],
      inventory_movements: [
        {
          id: "opening_named_pack",
          productId: "product_named_pack",
          product_id: "product_named_pack",
          productName: "Named pack",
          type: "opening_stock",
          action: "opening_stock",
          changeBaseQty: 10_000,
          change_base_qty: 10_000,
          createdAt: "2026-06-06T12:00:00.000Z",
          created_at: "2026-06-06T12:00:00.000Z",
          sync_status: "synced",
          ...scope,
        },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.stockMovement.totalIn).toBe(6_800);
    expect(snapshot.dailyTrend.at(-1)?.stockIn).toBe(6_800);
  });

  it("uses Inventory's average-cost priority for derived movement values", async () => {
    setRows({
      products: [
        product("product_average_cost", {
          baseUnit: "gram",
          rateUnit: "kg",
          displayUnit: "kg",
          stockBaseQty: 10_000,
          averageCostPrice: 70,
          costPerRateUnit: 60,
          costPrice: 50,
        }),
      ],
      inventory_movements: [
        {
          id: "opening_average_cost",
          productId: "product_average_cost",
          action: "opening_stock",
          changeBaseQty: 10_000,
          createdAt: "2026-06-06T12:00:00.000Z",
          ...scope,
        },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({ from: "2026-06-06", to: "2026-06-06" });

    expect(snapshot.stockMovement.totalIn).toBe(700);
  });

  it("uses a recorded purchase amount when an earlier ledger alias is zero", async () => {
    setRows({
      products: [product("product_sugar", { baseUnit: "gram", rateUnit: "kg", costPrice: 60 })],
      inventory_movements: [
        {
          id: "purchase_with_zero_alias",
          productId: "product_sugar",
          action: "purchase",
          changeBaseQty: 1_000,
          totalCost: 0,
          purchaseBillAmount: 85,
          createdAt: "2026-06-06T12:00:00.000Z",
          ...scope,
        },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({ from: "2026-06-06", to: "2026-06-06" });

    expect(snapshot.stockMovement.totalIn).toBe(85);
  });

  it("uses the moved pack quantity and its own cost for per-pack stock", async () => {
    setRows({
      products: [
        product("product_per_pack", {
          packagingMode: "per_pack",
          baseUnit: "gram",
          stockBaseQty: 10_000,
          costPerRateUnit: 100,
          sellingUnits: [
            {
              id: "unit_1kg",
              unitCode: "bag-1kg",
              name: "Bag 1 kg",
              unitType: "kg",
              conversionToBase: 1_000,
              costPrice: 100,
              isDefault: true,
              isActive: true,
            },
            {
              id: "unit_5kg",
              unitCode: "bag-5kg",
              name: "Bag 5 kg",
              unitType: "kg",
              conversionToBase: 5_000,
              costPrice: 450,
              isDefault: false,
              isActive: true,
            },
          ],
        }),
      ],
      inventory_movements: [
        {
          id: "opening_5kg_bags",
          productId: "product_per_pack",
          action: "opening_stock",
          changeBaseQty: 10_000,
          sellingUnitId: "unit_5kg",
          sellingUnitQty: 2,
          createdAt: "2026-06-06T12:00:00.000Z",
          ...scope,
        },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({ from: "2026-06-06", to: "2026-06-06" });

    expect(snapshot.stockMovement.totalIn).toBe(900);
  });

  it("excludes merged movement tombstones and sync conflicts", async () => {
    const movement = {
      productId: "product_sugar",
      action: "opening_stock",
      changeBaseQty: 1_000,
      createdAt: "2026-06-06T12:00:00.000Z",
      ...scope,
    };
    setRows({
      products: [product("product_sugar", { baseUnit: "gram", rateUnit: "kg", costPrice: 60 })],
      inventory_movements: [
        { ...movement, id: "server_movement", sync_status: "synced" },
        { ...movement, id: "local_tombstone", deleted_at: "2026-06-06T12:01:00.000Z", merged_into_id: "server_movement" },
        { ...movement, id: "rejected_movement", sync_status: "conflict" },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({ from: "2026-06-06", to: "2026-06-06" });

    expect(snapshot.stockMovement.totalIn).toBe(60);
  });

  it("profit estimate uses item cost before product cost", async () => {
    setRows({
      bills: [
        bill("bill_profit", "2026-06-06T10:00:00.000Z", { grandTotal: 200 }),
      ],
      bill_items: [
        billItem("item_profit", "bill_profit", {
          product_id: "product_sugar",
          quantity: 2,
          rate_per_rate_unit: 100,
          line_total: 200,
          cost_per_rate_unit: 70,
        }),
      ],
      products: [product("product_sugar", { costPrice: 999 })],
      payments: [
        payment("payment_profit", "2026-06-06T10:05:00.000Z", {
          bill_id: "bill_profit",
          amount: 200,
        }),
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.selected.profitEstimate).toBe(60);
    expect(snapshot.topProducts[0]).toEqual(
      expect.objectContaining({
        productId: "product_sugar",
        profitEstimate: 60,
      }),
    );
  });

  it("excludes cancelled bills and their payments", async () => {
    setRows({
      bills: [
        bill("bill_valid", "2026-06-06T10:00:00.000Z", { grandTotal: 100 }),
        bill("bill_cancelled", "2026-06-06T11:00:00.000Z", {
          grandTotal: 500,
          status: "cancelled",
        }),
      ],
      payments: [
        payment("payment_valid", "2026-06-06T10:05:00.000Z", {
          bill_id: "bill_valid",
          amount: 100,
        }),
        payment("payment_cancelled", "2026-06-06T11:05:00.000Z", {
          bill_id: "bill_cancelled",
          amount: 500,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.totalSales).toBe(100);
    expect(closing.cashReceived).toBe(100);
  });

  it("keeps a history-deleted bill in financial calculations", async () => {
    setRows({
      bills: [
        bill("bill_deleted_from_history", "2026-06-06T10:00:00.000Z", {
          grandTotal: 500,
          deletedAt: "2026-06-06T12:00:00.000Z",
          deleted_at: "2026-06-06T12:00:00.000Z",
        }),
      ],
      payments: [
        payment("payment_deleted_bill", "2026-06-06T10:05:00.000Z", {
          bill_id: "bill_deleted_from_history",
          mode: "upi",
          amount: 500,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.totalSales).toBe(500);
    expect(closing.upiReceived).toBe(500);
  });

  it("counts estimate (kacha) bills and their payments like real sales", async () => {
    setRows({
      bills: [
        bill("bill_valid", "2026-06-06T10:00:00.000Z", { grandTotal: 100 }),
        bill("bill_estimate", "2026-06-06T11:00:00.000Z", {
          grandTotal: 400,
          billType: "estimate",
        }),
        bill("bill_rough", "2026-06-06T12:00:00.000Z", {
          grandTotal: 300,
          billType: "rough_estimate",
        }),
      ],
      payments: [
        payment("payment_valid", "2026-06-06T10:05:00.000Z", {
          bill_id: "bill_valid",
          mode: "cash",
          amount: 100,
        }),
        payment("payment_estimate", "2026-06-06T11:05:00.000Z", {
          bill_id: "bill_estimate",
          mode: "upi",
          amount: 400,
        }),
        payment("payment_rough", "2026-06-06T12:05:00.000Z", {
          bill_id: "bill_rough",
          mode: "cash",
          amount: 300,
        }),
      ],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    // Estimates work the same as real bills — money counts in the day's totals.
    expect(closing.totalSales).toBe(800);
    expect(closing.cashReceived).toBe(400);
    expect(closing.upiReceived).toBe(400);
  });

  it("flags low stock only when stock is truly at/under the alert (thresholds are base units)", async () => {
    setRows({
      products: [
        // Weighed items: stockBaseQty and lowStockThreshold are BOTH base units (g).
        product("product_atta", { name: "Atta", unit: "kg", displayUnit: "kg", stockBaseQty: 5000, lowStockThreshold: 2000 }), // 5 kg vs 2 kg → healthy
        product("product_dal", { name: "Dal", unit: "kg", displayUnit: "kg", stockBaseQty: 1000, lowStockThreshold: 2000 }), // 1 kg vs 2 kg → low
        product("product_biscuit", { name: "Biscuit", unit: "piece", displayUnit: "piece", stockBaseQty: 50, lowStockThreshold: 10 }),
        product("product_match", { name: "Matchbox", unit: "piece", displayUnit: "piece", stockBaseQty: 3, lowStockThreshold: 10 }), // low
        product("product_noalert", { name: "No Alert", unit: "piece", displayUnit: "piece", stockBaseQty: 0, lowStockThreshold: 0 }), // no threshold → never low
      ],
    });

    const snapshot = await buildLocalReportSnapshot({ from: "2026-06-06", to: "2026-06-06" });
    const names = snapshot.lowStock.map((row) => row.name);

    expect(names).toContain("Dal");
    expect(names).toContain("Matchbox");
    // The old display-vs-base comparison flagged EVERY weighed product as low (5 <= 2000).
    expect(names).not.toContain("Atta");
    expect(names).not.toContain("Biscuit");
    expect(names).not.toContain("No Alert");
    // Numbers surface in display units so the list reads "1 of 2 kg", not "1 of 2000".
    expect(snapshot.lowStock.find((row) => row.name === "Dal")).toEqual(
      expect.objectContaining({ stock: 1, threshold: 2, unit: "kg" }),
    );
  });

  it("honours litre base units, named packs, and unrounded alert comparisons", async () => {
    setRows({ products: [
      product("litre", { name: "Oil", baseUnit: "litre", displayUnit: "litre", stockBaseQty: 1, lowStockThreshold: 2 }),
      product("pack", { name: "Oil bottles", baseUnit: "ml", stockUnit: "bottle-100-ml", stockBaseQty: 600, lowStockThreshold: 1000,
        sellingUnits: [{ unitCode: "bottle-100-ml", name: "bottle 100 ml", unitType: "bottle", conversionToBase: 100, isDefault: true }] }),
      product("rounded", { name: "Spice", baseUnit: "gram", displayUnit: "kg", stockBaseQty: 14, lowStockThreshold: 11 }),
    ] });
    const snapshot = await buildLocalReportSnapshot({ from: "2026-06-06", to: "2026-06-06" });
    expect(snapshot.lowStock.find((row) => row.name === "Oil")).toMatchObject({ stock: 1, threshold: 2 });
    expect(snapshot.lowStock.find((row) => row.name === "Oil bottles")).toMatchObject({ stock: 6, threshold: 10 });
    expect(snapshot.lowStock.some((row) => row.name === "Spice")).toBe(false);
  });

  it("marks reports as local estimates when pending sync exists", async () => {
    setRows({
      bills: [bill("bill_pending", "2026-06-06T10:00:00.000Z")],
      payments: [
        payment("payment_pending", "2026-06-06T10:05:00.000Z", {
          bill_id: "bill_pending",
        }),
      ],
      sync_outbox: [
        {
          op_id: "op_bill_pending",
          clientEventId: "op_bill_pending",
          entity_type: "bill",
          operation_type: "CREATE_BILL",
          status: "PENDING",
          sync_status: "pending_sync",
          ...scope,
        },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });
    const closing = await buildDailyClosingReport("2026-06-06");

    expect(snapshot.pendingSyncCount).toBe(1);
    expect(snapshot.dataSourceLabel).toBe("Local estimate");
    expect(closing.isLocalEstimate).toBe(true);
  });

  it("keeps daily closing provisional while a change is actively syncing", async () => {
    setRows({ sync_outbox: [{ ...scope, clientEventId: "uploading", status: "SYNCING", sync_status: "syncing" }] });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.pendingSyncCount).toBe(1);
    expect(closing.isLocalEstimate).toBe(true);
  });

  it("includes stored reviews without a local outbox event in closing health", async () => {
    setRows({ sync_conflicts: [
      { ...scope, id: "product-review", entity_type: "product", entity_id: "product-1", resolution: "unresolved", sync_status: "conflict" },
      { ...scope, id: "other-shop", tenant_id: "other", resolution: "unresolved", sync_status: "conflict" },
      { ...scope, id: "resolved", resolution: "use_server", sync_status: "synced" },
    ] });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.conflictCount).toBe(1);
    expect(closing.isLocalEstimate).toBe(true);
  });

  it("counts one rejection once in closing even when both conflict and outbox rows exist", async () => {
    setRows({
      sync_outbox: [{ ...scope, clientEventId: "rejected", status: "CONFLICT", sync_status: "conflict" }],
      sync_conflicts: [{ ...scope, id: "review", source_event_id: "rejected", resolution: "unresolved", sync_status: "conflict" }],
    });

    const closing = await buildDailyClosingReport("2026-06-06");

    expect(closing.conflictCount).toBe(1);
  });

  it("dashboard report totals dedupe pending local bill and synced server bill", async () => {
    const createdAt = "2026-06-06T10:00:00.000Z";
    setRows({
      bills: [
        bill("server_bill_1", createdAt, {
          grandTotal: 250,
          paidAmount: 200,
          buyerPaidAmount: 200,
          creditAmount: 50,
          grossProfit: 80,
          localBillId: "local_bill_1",
          local_bill_id: "local_bill_1",
          clientBillId: "local_bill_1",
          client_bill_id: "local_bill_1",
          idempotencyKey: "create-bill:tenant_reports:store_reports:device_reports:local_bill_1",
          idempotency_key: "create-bill:tenant_reports:store_reports:device_reports:local_bill_1",
          isSynced: true,
          is_synced: true,
          sync_status: "synced",
        }),
        bill("local_bill_1", createdAt, {
          grandTotal: 250,
          paidAmount: 200,
          buyerPaidAmount: 200,
          creditAmount: 50,
          grossProfit: 80,
          localBillId: "local_bill_1",
          local_bill_id: "local_bill_1",
          clientBillId: "local_bill_1",
          client_bill_id: "local_bill_1",
          idempotencyKey: "create-bill:tenant_reports:store_reports:device_reports:local_bill_1",
          idempotency_key: "create-bill:tenant_reports:store_reports:device_reports:local_bill_1",
          isSynced: false,
          is_synced: false,
          status: "pending_sync",
          sync_status: "pending_sync",
        }),
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.today.sales).toBe(250);
    expect(snapshot.today.bills).toBe(1);
    expect(snapshot.today.profitEstimate).toBe(80);
    expect(snapshot.today.udharSales).toBe(50);
  });

  it("dashboard profit uses deduped bill profit instead of duplicate raw bill items", async () => {
    const createdAt = "2026-06-06T10:00:00.000Z";
    setRows({
      bills: [
        bill("server_bill_1", createdAt, {
          grandTotal: 250,
          grossProfit: 80,
          localBillId: "local_bill_1",
          local_bill_id: "local_bill_1",
          idempotencyKey: "create-bill:tenant_reports:store_reports:device_reports:local_bill_1",
          idempotency_key: "create-bill:tenant_reports:store_reports:device_reports:local_bill_1",
        }),
        bill("local_bill_1", createdAt, {
          grandTotal: 250,
          grossProfit: 80,
          localBillId: "local_bill_1",
          local_bill_id: "local_bill_1",
          idempotencyKey: "create-bill:tenant_reports:store_reports:device_reports:local_bill_1",
          idempotency_key: "create-bill:tenant_reports:store_reports:device_reports:local_bill_1",
          sync_status: "pending_sync",
        }),
      ],
      bill_items: [
        billItem("local_item_1", "local_bill_1", { line_total: 250, local_id: "local_item_1" }),
        billItem("server_item_1", "server_bill_1", { line_total: 250, local_id: "local_item_1", server_id: "server_item_1" }),
      ],
      products: [product("product_sugar", { costPrice: 60 })],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.today.sales).toBe(250);
    expect(snapshot.today.bills).toBe(1);
    expect(snapshot.today.profitEstimate).toBe(80);
  });

  it("dashboard profit fallback dedupes local/server item echoes for a bill without stored grossProfit", async () => {
    const createdAt = "2026-06-06T10:00:00.000Z";
    setRows({
      bills: [bill("local_bill_1", createdAt, { grandTotal: 100 })],
      bill_items: [
        billItem("local_item_1", "local_bill_1", { local_id: "local_item_1" }),
        billItem("server_item_1", "local_bill_1", { local_id: "local_item_1", server_id: "server_item_1" }),
      ],
      products: [product("product_sugar", { costPrice: 60 })],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.today.sales).toBe(100);
    expect(snapshot.today.profitEstimate).toBe(40);
  });

  it("dashboard pending udhar falls back to customer balances when ledger rows are not present yet", async () => {
    setRows({
      customers: [
        { id: "customer_1", name: "Ramesh", udharAmount: 120, totalUdhar: 120, ...scope },
        { id: "customer_2", name: "Suresh", udharAmount: 80, totalUdhar: 80, ...scope },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.pendingUdhar).toBe(200);
  });

  it("dashboard pending udhar uses the same deduped ledger balance as Udhar page", async () => {
    setRows({
      customers: [
        { id: "customer_1", name: "Khushdeep", mobile: "9571738238", udharAmount: 2070, totalUdhar: 2070, ...scope },
      ],
      customer_ledger: [
        ledger("server_ledger_540", "2026-06-06T10:00:00.000Z", {
          customerId: "customer_1",
          customer_id: "customer_1",
          type: "DEBIT",
          source_type: "BILL",
          source_id: "server_bill_540",
          billId: "server_bill_540",
          bill_id: "server_bill_540",
          amount: 540,
          sync_status: "synced",
        }),
        ledger("ledger_local_bill_540_credit", "2026-06-06T10:01:00.000Z", {
          customerId: "customer_1",
          customer_id: "customer_1",
          type: "BILL",
          source_type: "BILL",
          source_id: "PENDING-E7EE28",
          billId: "PENDING-E7EE28",
          bill_id: "PENDING-E7EE28",
          amount: 540,
          sync_status: "pending_sync",
          note: "Udhar from PENDING-E7EE28",
        }),
        ledger("server_ledger_450", "2026-06-06T10:10:00.000Z", {
          customerId: "customer_1",
          customer_id: "customer_1",
          type: "DEBIT",
          source_type: "BILL",
          source_id: "server_bill_450",
          billId: "server_bill_450",
          bill_id: "server_bill_450",
          amount: 450,
          sync_status: "synced",
        }),
        ledger("ledger_local_bill_450_credit", "2026-06-06T10:11:00.000Z", {
          customerId: "customer_1",
          customer_id: "customer_1",
          type: "BILL",
          source_type: "BILL",
          source_id: "PENDING-5A9BDF",
          billId: "PENDING-5A9BDF",
          bill_id: "PENDING-5A9BDF",
          amount: 450,
          sync_status: "pending_sync",
          note: "Udhar from PENDING-5A9BDF",
        }),
        ledger("server_ledger_45", "2026-06-06T10:20:00.000Z", {
          customerId: "customer_1",
          customer_id: "customer_1",
          type: "DEBIT",
          source_type: "BILL",
          source_id: "server_bill_45",
          billId: "server_bill_45",
          bill_id: "server_bill_45",
          amount: 45,
          sync_status: "synced",
        }),
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.pendingUdhar).toBe(1035);
    expect(snapshot.topCustomers[0]).toEqual(expect.objectContaining({
      customerId: "customer_1",
      balance: 1035,
    }));
  });


  it("dashboard report payment bars do not double count local/server payment echoes", async () => {
    setRows({
      bills: [
        bill("server_bill_split", "2026-06-06T10:00:00.000Z", {
          grandTotal: 1980,
          paidAmount: 800,
          buyerPaidAmount: 800,
          creditAmount: 1180,
          customerId: "customer_1",
          customer_id: "customer_1",
          payments: [
            payment("local_cash_echo", "2026-06-06T10:00:00.000Z", {
              bill_id: "PENDING-LOCAL",
              customer_id: "customer_1",
              mode: "cash",
              amount: 650,
              sync_status: "pending_sync",
            }),
            payment("server_cash", "2026-06-06T10:00:02.000Z", {
              bill_id: "server_bill_split",
              customer_id: "customer_1",
              mode: "cash",
              amount: 650,
              sync_status: "synced",
            }),
            payment("local_upi_echo", "2026-06-06T10:00:00.000Z", {
              bill_id: "PENDING-LOCAL",
              customer_id: "customer_1",
              mode: "upi",
              amount: 150,
              sync_status: "pending_sync",
            }),
            payment("server_upi", "2026-06-06T10:00:02.000Z", {
              bill_id: "server_bill_split",
              customer_id: "customer_1",
              mode: "upi",
              amount: 150,
              sync_status: "synced",
            }),
          ],
        }),
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.paymentBreakdown.cash).toBe(650);
    expect(snapshot.paymentBreakdown.upi).toBe(150);
    expect(snapshot.paymentBreakdown.udhar).toBe(1180);
    expect(snapshot.selected.cashSales).toBe(650);
    expect(snapshot.selected.upiSales).toBe(150);
  });

  it("reports are tenant/store scoped", async () => {
    setRows({
      bills: [
        bill("bill_current", "2026-06-06T10:00:00.000Z", { grandTotal: 100 }),
        {
          ...bill("bill_other_tenant", "2026-06-06T10:00:00.000Z", {
            grandTotal: 900,
          }),
          tenant_id: "tenant_other",
        },
        {
          ...bill("bill_other_store", "2026-06-06T10:00:00.000Z", {
            grandTotal: 700,
          }),
          store_id: "store_other",
        },
      ],
      payments: [
        payment("payment_current", "2026-06-06T10:05:00.000Z", {
          bill_id: "bill_current",
          amount: 100,
        }),
        {
          ...payment("payment_other_tenant", "2026-06-06T10:05:00.000Z", {
            bill_id: "bill_other_tenant",
            amount: 900,
          }),
          tenant_id: "tenant_other",
        },
        {
          ...payment("payment_other_store", "2026-06-06T10:05:00.000Z", {
            bill_id: "bill_other_store",
            amount: 700,
          }),
          store_id: "store_other",
        },
      ],
      sync_outbox: [
        {
          op_id: "current",
          status: "PENDING",
          sync_status: "pending_sync",
          ...scope,
        },
        {
          op_id: "other_tenant",
          status: "PENDING",
          sync_status: "pending_sync",
          ...scope,
          tenant_id: "tenant_other",
        },
      ],
    });

    const snapshot = await buildLocalReportSnapshot({
      from: "2026-06-06",
      to: "2026-06-06",
    });

    expect(snapshot.selected.sales).toBe(100);
    expect(snapshot.selected.bills).toBe(1);
    expect(snapshot.paymentBreakdown.cash).toBe(100);
    expect(snapshot.pendingSyncCount).toBe(1);
  });
});


it("adds rental receipts and refunds to tender balances without turning deposits into sales or profit", async () => {
  const before = await buildDailyClosingReport("2026-06-06");
  const after = await buildDailyClosingReport("2026-06-06", { rentalTenders: { cash: -200, upi: 10, bank: 0, other: 0 } });
  expect(after.expectedCashInDrawer).toBe(before.expectedCashInDrawer - 200);
  expect(after.cashReceived).toBe(before.cashReceived - 200);
  expect(after.upiReceived).toBe(before.upiReceived + 10);
  expect(after.totalSales).toBe(before.totalSales);
  expect(after.profitEstimate).toBe(before.profitEstimate);
});

it("includes furniture refunds and advance applications in closing without adding revenue", async () => {
  const before = await buildDailyClosingReport("2026-06-06");
  const after = await buildDailyClosingReport("2026-06-06", { furnitureTenders: { cash: -40, upi: 60, bank: 10, other: 0 } });
  expect(after.expectedCashInDrawer).toBe(before.expectedCashInDrawer - 40);
  expect(after.cashReceived).toBe(before.cashReceived - 40);
  expect(after.upiReceived).toBe(before.upiReceived + 60);
  expect(after.bankReceived).toBe(before.bankReceived + 10);
  expect(after.totalSales).toBe(before.totalSales);
  expect(after.profitEstimate).toBe(before.profitEstimate);
});
