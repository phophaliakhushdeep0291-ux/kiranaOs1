import { evaluateEntity } from "../../src/modules/assurance/evaluation.service.js";
import { ENTITY_TYPES } from "../../src/modules/assurance/assurance.constants.js";
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createIntegrationContext, resetDatabase, assertFailure, assertSuccess } from "./setup.js";
import { activateDeviceViaApi, billPayload, createProduct, createTenant, login } from "./factories.js";

const ctx = await createIntegrationContext();
if (ctx.skip) {
  test("till stock integration", { skip: ctx.reason }, () => {});
} else {
  after(() => ctx.close());
  beforeEach(() => resetDatabase(ctx.db));

  async function fixture(stockBaseQty) {
    const tenant = await createTenant(ctx.db);
    const product = await createProduct(ctx.db, tenant.shop.id, { stockBaseQty, defaultPricePerRateUnit: 50 });
    const tills = [];
    for (const deviceId of ["till-a", "till-b"]) {
      const { accessToken: token } = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
      await activateDeviceViaApi(ctx, token, { deviceId });
      tills.push({ token, headers: { "x-device-id": deviceId } });
    }
    return { tenant, product, tills };
  }

  test("two disconnected tills sell the last unit, reconnect together and replay both receipts", async () => {
    const { product, tills } = await fixture(1);
    const pull = async (till, seq) => assertSuccess(await ctx.get(
      "/api/sync/pull?since=1970-01-01T00:00:00.000Z&afterSeq=" + seq + "&limit=200", till));
    const snapshots = await Promise.all(tills.map(till => pull(till, 0)));
    const stock = page => page.changes.find(change => change.entity_id === product.id)?.entity.stockBaseQty;
    assert.deepEqual(snapshots.map(stock), [1, 1]);
    const push = async (till, index) => {
      const localBillId = "local-till-bill-" + index;
      const identity = { localBillId, clientBillId: localBillId, idempotencyKey: "create-bill:" + localBillId };
      const event = {
        eventId: "till-sale-" + index, type: "CREATE_BILL",
        payload: { ...identity, bill: { ...billPayload(product, { quantity: 1 }), ...identity } },
      };
      return assertSuccess(await ctx.post("/api/sync/push", { events: [event] }, till));
    };
    const first = await Promise.all(tills.map(push));
    for (const result of first) assert.equal(result.summary.synced, 1, JSON.stringify(result.results));
    const ids = first.map(result => result.results[0].result.billId);
    assert.notEqual(ids[0], ids[1]);
    const retries = await Promise.all(tills.map(push));
    for (const result of retries) assert.equal(result.summary.duplicates, 1);
    const rows = await ctx.db.stockLedger.findMany({
      where: { productId: product.id, action: "sale" }, orderBy: { oldStockBaseQty: "desc" },
    });
    assert.deepEqual(rows.map(row => [row.oldStockBaseQty, row.changeBaseQty, row.newStockBaseQty]), [[1, -1, 0], [0, -1, -1]]);
    assert.match(rows[1].note, /shortfall/i);
    assert.deepEqual(new Set(rows.map(row => row.billId)), new Set(ids));
    assert.equal(await ctx.db.bill.count({ where: { shopId: product.shopId } }), 2);
    const updates = await Promise.all(tills.map((till, i) => pull(till, snapshots[i].sync.nextServerSeq)));
    for (const update of updates) {
      assert.equal(stock(update), -1);
      for (const id of ids) assert.ok(update.changes.some(change => change.entity_id === id));
    }
  });

  async function shirts() {
    const { tenant, product, tills } = await fixture(10);
    await ctx.db.product.update({ where: { id: product.id }, data: { packagingMode: "per_pack" } });
    const sizes = [];
    for (const size of ["S", "L"]) {
      sizes.push(await ctx.db.productSellingUnit.create({ data: {
        shopId: product.shopId, productId: product.id, name: "Blue " + size, unitCode: "blue-" + size,
        unitType: "piece", variantValue1: size, conversionToBase: 1, onHandQty: 5,
        isDefault: size === "S", defaultPrice: 50,
      } }));
    }
    return { product, sizes, tills, request: { ...tills[0], ownerPin: tenant.ownerPin } };
  }

  for (const order of [[0, 1], [1, 0]]) {
    test(`last Large sold at both counters, till ${order[0]} reconnects first: detect and clear only the size deficit`, async () => {
      const { product, sizes: [small, large], tills, request } = await shirts();
      await ctx.db.productSellingUnit.update({ where: { id: small.id }, data: { onHandQty: 9 } });
      await ctx.db.productSellingUnit.update({ where: { id: large.id }, data: { onHandQty: 1 } });
      const push = async index => {
        const sale = billPayload(product, { quantity: 1 });
        Object.assign(sale.items[0], { sellingUnitId: large.id, sellingUnitCode: large.unitCode });
        const id = "size-sale-" + index;
        const identity = { clientBillId: id, localBillId: id, idempotencyKey: "bill:" + id };
        const event = { eventId: id, type: "CREATE_BILL", payload: { ...identity, bill: { ...sale, ...identity } } };
        return assertSuccess(await ctx.post("/api/sync/push", { events: [event] }, tills[index]));
      };
      const shortage = async () => {
        const result = await evaluateEntity(product.shopId, ENTITY_TYPES.PRODUCT, product.id, { client: ctx.db });
        return result.triggeredRules.find(rule => rule.ruleCode === "STOCK_NEGATIVE_BALANCE");
      };
      assert.equal((await push(order[0])).summary.synced, 1);
      assert.equal(await shortage(), undefined);
      const second = await push(order[1]);
      assert.equal(second.summary.synced, 1);
      const bill = second.results[0].result.bill;
      for (const index of order) assert.equal((await push(index)).summary.duplicates, 1);
      for (const till of tills) {
        const page = assertSuccess(await ctx.get("/api/sync/pull?since=1970-01-01T00:00:00.000Z&afterSeq=0&limit=200", till));
        const saved = page.changes.find(change => change.entity_id === product.id).entity;
        assert.equal(saved.stockBaseQty, 8);
        assert.equal(saved.sellingUnits.find(unit => unit.id === small.id).onHandQty, 9);
        assert.equal(saved.sellingUnits.find(unit => unit.id === large.id).onHandQty, -1);
      }
      const issue = await shortage();
      assert.ok(issue, "positive total hid the missing Large");
      assert.equal(issue.details.shortfallBaseQty, 1);
      assert.deepEqual(issue.details.packShortfalls, [{ name: large.name, unitCode: large.unitCode, missingQty: 1 }]);
      const rows = await ctx.db.stockLedger.findMany({ where: { productId: product.id, action: "sale" } });
      assert.equal(rows.length, 2);
      assert.equal(rows.find(row => row.billId !== bill.id).note, null);
      assert.match(rows.find(row => row.billId === bill.id).note, /Blue L.*1/);
      const refund = {
        refundMode: "cash", returnOfBillId: bill.id, reason: "Returned Large",
        items: [{ ...billPayload(product, { quantity: 1 }).items[0], originalBillItemId: bill.items[0].id }],
      };
      assertSuccess(await ctx.post("/api/bills/returns", refund, request), 201);
      assert.equal(await shortage(), undefined);
    });
  }

  test("an unavailable size never silently debits or credits the default size", async () => {
    const { product, sizes, request } = await shirts();
    const sale = billPayload(product, { quantity: 1 });
    Object.assign(sale.items[0], { sellingUnitId: "gone", sellingUnitCode: "blue-XL" });
    assertFailure(await ctx.post("/api/bills/confirm", sale, request), 409);
    const body = { items: sale.items, refundMode: "cash", reason: "Wrong size" };
    assertFailure(await ctx.post("/api/bills/returns", body, request), 409);
    Object.assign(sale.items[0], { sellingUnitId: sizes[0].id, sellingUnitCode: sizes[1].unitCode });
    assertFailure(await ctx.post("/api/bills/confirm", sale, request), 409);
    assert.equal(await ctx.db.bill.count({ where: { shopId: product.shopId } }), 0);
    assert.equal(await ctx.db.stockLedger.count({ where: { productId: product.id } }), 0);
  });

  test("a size retired while a till was offline leaves one reviewable conflict across retries", async () => {
    const { product, sizes: [small, large], request } = await shirts();
    const sale = billPayload(product, { quantity: 1 });
    Object.assign(sale.items[0], { sellingUnitId: large.id, sellingUnitCode: large.unitCode });
    const identity = { localBillId: "local-offline-large", clientBillId: "local-offline-large", idempotencyKey: "create-bill:large" };
    const event = {
      eventId: "offline-shirt", type: "CREATE_BILL",
      payload: { ...identity, bill: { ...identity, ...sale } },
    };
    await ctx.db.productSellingUnit.update({ where: { id: large.id }, data: { isActive: false } });
    const push = async () => assertSuccess(await ctx.post("/api/sync/push", { events: [event] }, request));
    const first = await push();
    assert.equal(first.summary.conflicts, 1, JSON.stringify(first.results));
    assert.equal(first.results[0].code, "SELLING_UNIT_UNAVAILABLE");
    const conflictId = first.results[0].result.conflict_id;
    assert.ok(conflictId);
    assert.equal((await push()).results[0].result.conflict_id, conflictId);
    assert.equal(await ctx.db.bill.count({ where: { shopId: product.shopId } }), 0);
    assert.equal((await ctx.db.productSellingUnit.findUniqueOrThrow({ where: { id: small.id } })).onHandQty, 5);
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 10);
  });

  test("a standalone return remembers the actual size and a remapped device ID resolves by code", async () => {
    const { product, sizes: [small, large], request } = await shirts();
    const { items } = billPayload(product, { quantity: 1 });
    Object.assign(items[0], { sellingUnitId: "device-local-large", sellingUnitCode: large.unitCode });
    const returned = assertSuccess(await ctx.post("/api/bills/returns", {
      items, refundMode: "cash", reason: "Wrong size",
    }, request), 201);
    const line = returned.items[0];
    assert.deepEqual([line.sellingUnitId, line.sellingUnitCode, line.sellingUnitLabel, line.conversionToBase],
      [large.id, large.unitCode, large.name, 1]);
    const count = async unit => (await ctx.db.productSellingUnit.findUniqueOrThrow({ where: { id: unit.id } })).onHandQty;
    assert.deepEqual(await Promise.all([count(small), count(large)]), [5, 6]);
  });

  test("counter checkout reads location balances only once per distinct product", async (t) => {
    const { product, tills } = await fixture(10);
    const products = [product];
    while (products.length < 12) products.push(await createProduct(ctx.db, product.shopId, { defaultPricePerRateUnit: 50 }));
    const sale = billPayload(product, { quantity: products.length });
    sale.items = products.map(p => billPayload(p, { quantity: 1 }).items[0]);
    let reads = 0;
    let recording = true;
    ctx.db.$use(async (params, next) => {
      if (recording && params.model === "LocationStock" && params.action.startsWith("find")) reads++;
      return next(params);
    });
    const bill = assertSuccess(await ctx.post("/api/bills/confirm", sale, tills[0]), 201);
    recording = false;
    assert.equal(bill.grandTotal, 600);
    assert.equal(await ctx.db.stockLedger.count({ where: { billId: bill.id, action: "sale" } }), products.length);
    t.diagnostic("LocationStock reads for 12 products: " + reads);
    assert.ok(reads <= products.length, "LocationStock reads for 12 products: " + reads);
  });

  test("a split return at the other till carries stock through resellable and damaged lines exactly once", async () => {
    const { tenant, product, tills } = await fixture(10);
    const sale = assertSuccess(await ctx.post("/api/bills/confirm", billPayload(product, { quantity: 4 }), tills[0]), 201);
    const payload = {
      refundMode: "cash", returnOfBillId: sale.id, reason: "Three resellable, one damaged",
      clientBillId: "split-return", idempotencyKey: "split-return",
      items: [1, 2, 1].map((quantity, i) => ({
        ...billPayload(product, { quantity }).items[0], originalBillItemId: sale.items[0].id, damaged: i === 2,
      })),
    };
    const request = { ...tills[1], ownerPin: tenant.ownerPin };
    const refund = async () => assertSuccess(await ctx.post("/api/bills/returns", payload, request), 201);
    const returned = await refund();
    assert.equal((await refund()).id, returned.id);
    assert.equal(returned.grandTotal, -200);
    assert.equal((await ctx.db.product.findUniqueOrThrow({ where: { id: product.id } })).stockBaseQty, 9);
    const rows = await ctx.db.stockLedger.findMany({ where: { billId: returned.id }, orderBy: { changeBaseQty: "asc" } });
    assert.deepEqual(rows.map(row => [row.action, row.oldStockBaseQty, row.changeBaseQty, row.newStockBaseQty]), [
      ["damage", 9, 0, 9], ["return", 6, 1, 7], ["return", 7, 2, 9],
    ]);
  });
}
