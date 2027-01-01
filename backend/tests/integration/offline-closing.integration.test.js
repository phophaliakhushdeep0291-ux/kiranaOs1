import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, assertSuccess } from "./setup.js";
import { activateDeviceViaApi, billPayload, createCustomer, createProduct, createTenant, login } from "./factories.js";
import { formatDateInTimeZone } from "../../src/utils/dates.js";

const ctx = await createIntegrationContext();
if (ctx.skip) test("offline daily closing", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());
  beforeEach(() => resetDatabase(ctx.db));

  async function counter() {
    const tenant = await createTenant(ctx.db);
    const shopId = tenant.shop.id;
    const { accessToken: token } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
    const { deviceId } = await activateDeviceViaApi(ctx, token);
    const auth = { token, headers: { "x-device-id": deviceId } };
    const customer = await createCustomer(ctx.db, shopId, { type: "udhar" });
    const product = await createProduct(ctx.db, shopId, { defaultPricePerRateUnit: 100, stockBaseQty: 10 });
    const push = async (...events) => assertSuccess(await ctx.post("/api/sync/push", { events }, auth));
    const closing = async (date, source = "live") => assertSuccess(await ctx.get(
      `/api/reports/daily-closing?date=${date}&source=${source}`, auth));
    return { auth, customer, product, push, closing, shopId, ownerPin: tenant.ownerPin };
  }

  const identity = id => ({ localBillId: id, clientBillId: id, idempotencyKey: "till:" + id });
  const day = daysAgo => formatDateInTimeZone(new Date(Date.now() - daysAgo * 86400000), "Asia/Kolkata");

  test("a refund beyond the clock tolerance changes neither stock nor the drawer", async () => {
    const { product, push, closing, shopId, ownerPin } = await counter();
    const result = await push({
      eventId: "future", type: "SALE_RETURN", client_created_at: new Date(Date.now() + 86400000).toISOString(),
      payload: { ...identity("future-return"), ownerPin, refundMode: "cash", reason: "Changed size",
        items: billPayload(product, { quantity: 1 }).items },
    });
    assert.equal(result.summary.synced, 0);
    assert.match(JSON.stringify(result.results), /OFFLINE_BILL_DATE_IN_FUTURE|too far in the future/);
    assert.equal(await ctx.db.bill.count({ where: { shopId } }), 0);
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 10);
    assert.equal((await closing(day(0))).expectedCashPaise, 0);
  });

  test("late refunds, an exchange and an udhar collection reconcile to one drawer day even after replay", async () => {
    const { auth, customer, product, push, closing, shopId, ownerPin } = await counter();
    // The second day begins while UTC is still on the first day.
    const soldOn = day(3);
    const returnedOn = day(2);
    const returnedAt = new Date(returnedOn + "T00:00:01+05:30").toISOString();
    const purchase = billPayload(product, {
      customerId: customer.id, customerName: customer.name, quantity: 4, buyerPaidAmount: 100,
      payments: [{ mode: "cash", amount: 100 }, { mode: "credit", amount: 300 }],
    });
    const sale = await push({
      eventId: "sale", type: "CREATE_BILL", client_created_at: soldOn + "T23:59:59+05:30",
      payload: { ...identity("original"), bill: { ...purchase, ...identity("original") } },
    });
    assert.equal(sale.summary.synced, 1, JSON.stringify(sale.results));
    const original = sale.results[0].result.bill;
    const originalDay = await closing(soldOn);
    assert.equal(originalDay.expectedCashPaise, 10000);
    assert.equal(originalDay.udharGivenPaise, 30000);
    const item = { ...purchase.items[0], quantity: 1, originalBillItemId: original.items[0].id };
    const refund = (id, refundMode) => ({
      eventId: id, type: "SALE_RETURN", client_created_at: returnedAt,
      payload: { ...identity(id), ownerPin, refundMode, reason: "Changed size", customerId: customer.id,
        returnOfBillId: original.id, items: [item] },
    });
    const exchange = refund("exchange", "cash");
    exchange.type = "CREATE_EXCHANGE";
    exchange.payload.refundAmount = 100;
    exchange.payload.replacement = {
      ...identity("new-shirt"), items: billPayload(product, { quantity: 1, ratePerRateUnit: 150 }).items,
      payments: [{ mode: "cash", amount: 150 }],
    };
    const collection = {
      eventId: "collected", type: "UDHAR_PAYMENT", client_created_at: returnedAt,
      payload: { customerId: customer.id, idempotencyKey: "collection", localLedgerEntryId: "ledger-recovered",
        payment: { amount: 75, mode: "cash", idempotencyKey: "collection" } },
    };
    assertSuccess(await ctx.post("/api/reports/daily-closing/snapshot", { date: returnedOn }, auth), 201);
    const cashRefund = refund("cash-return", "cash");
    const first = await push(cashRefund);
    assert.equal(first.summary.synced, 1, JSON.stringify(first.results));
    const snapshot = await closing(returnedOn, "snapshot");
    assert.equal(snapshot.snapshot.staleness.stale, true, "late cash refund must flag the earlier close");
    assert.equal((await closing(returnedOn)).expectedCashPaise, -10000);
    const creditRefund = refund("credit-return", "udhar");
    const rest = await push(exchange, collection, creditRefund);
    assert.equal(rest.summary.synced, 3, JSON.stringify(rest.results));
    assert.equal((await push(cashRefund, exchange, collection, creditRefund)).summary.duplicates, 4);
    // 10 opening, 4 sold, 3 returned and 1 replacement issued.
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 8);
    const result = await closing(returnedOn);
    // Cash out 100 + exchange difference in 50 + collection in 75. Debt relief is noncash.
    assert.equal(result.expectedCashPaise, 2500);
    assert.equal(result.cashReceivedPaise, 2500);
    assert.equal(result.totalSalesPaise, -15000);
    assert.equal(result.oldUdharRecoveredPaise, 7500);
    assert.equal(result.udharGivenPaise, -10000);
    assert.equal((await closing(soldOn)).expectedCashPaise, 10000);
    assert.equal((await closing(day(0))).expectedCashPaise, 0);
    assert.equal((await ctx.db.customer.findUniqueOrThrow({ where: { id: customer.id } })).udharAmount, 125);
    const entries = await ctx.db.udharLedger.findMany({ where: { shopId, customerId: customer.id, type: "payment" } });
    assert.equal(entries.length, 2);
    for (const entry of entries) assert.equal(entry.businessDate.toISOString(), returnedAt, entry.mode);
    const bills = await ctx.db.bill.findMany({ where: { shopId, id: { not: original.id } } });
    assert.equal(bills.length, 4);
    for (const bill of bills) assert.equal(bill.businessDate.toISOString(), returnedAt);
    const journal = await ctx.db.financialLedger.findMany({ where: { shopId, billId: { in: bills.map(b => b.id) } } });
    assert.equal(new Set(journal.map(entry => entry.billId)).size, 4);
    for (const entry of journal) assert.equal(entry.businessDate.toISOString(), returnedAt);
  });
}
