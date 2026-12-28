import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createIntegrationContext, resetDatabase, assertFailure, assertSuccess } from "./setup.js";
import { createTenant, createStaff, createProduct, login, billPayload } from "./factories.js";

const ctx = await createIntegrationContext();
const path = "/api/reports/drawer-sessions";
if (ctx.skip) test("drawer sessions", { skip: ctx.reason }, () => {});
else {
  after(() => ctx.close());
  beforeEach(() => resetDatabase(ctx.db));
  async function till(tenant, deviceId, staff) {
    const auth = await login(ctx, staff?.staffMobile ?? tenant.ownerMobile, staff?.staffPassword ?? tenant.ownerPassword, {
      device: { deviceId, deviceName: "Counter", deviceType: "desktop" },
    });
    const options = { token: auth.accessToken, headers: { "x-device-id": deviceId } };
    return {
      options,
      open: (requestId = randomUUID(), openingPaise = 10000) => ctx.post(path, { openingPaise, requestId }, options),
      read: async () => assertSuccess(await ctx.get(path, options)),
      close: (id, countedPaise, salesPaise = 0) => ctx.post(path + "/" + id + "/close", {
        countedPaise, salesPaise, otherInPaise: 2000, otherOutPaise: 2000,
      }, options),
    };
  }
  test("two tills keep separate shifts and signed counts on the same day, including retries", async () => {
    const tenant = await createTenant(ctx.db);
    const product = await createProduct(ctx.db, tenant.shop.id, { defaultPricePerRateUnit: 50 });
    const a = await till(tenant, "counter-1");
    const b = await till(tenant, "counter-2");
    const key = randomUUID();
    const { id } = assertSuccess(await a.open(key));
    assert.equal(assertSuccess(await a.open(key)).id, id);
    assertFailure(await a.open(key, 4000), 409);
    assertFailure(await a.open(), 409);
    const second = assertSuccess(await b.open());
    assertFailure(await b.close(id, 0), 404);
    const bill = assertSuccess(await ctx.post("/api/bills/confirm", billPayload(product, {
      quantity: 2, payments: [{ mode: "cash", amount: 60 }, { mode: "upi", amount: 40 }],
    }), a.options), 201);
    assert.equal((await a.read()).current.salesPaise, 6000);
    assert.equal((await b.read()).current.salesPaise, 0);
    assertFailure(await a.close(id, 15500), 409);
    assertSuccess(await a.close(id, 15500, 6000));
    assertSuccess(await a.close(id, 15500, 6000));
    assertFailure(await a.close(id, 15600, 6000), 409);
    assertSuccess(await b.close(second.id, 10500));
    const next = assertSuccess(await a.open());
    assert.notEqual(next.id, id);
    const state = await a.read();
    assert.equal(state.current.salesPaise, 0);
    assert.deepEqual(state.history.map(row => row.variancePaise).sort((x,y) => x-y), [-500, 500]);
    // A delayed cancellation must be visible without rewriting what the cashier signed.
    await ctx.db.bill.update({ where: { id: bill.id }, data: { status: "cancelled" } });
    const old = (await a.read()).history.find(row => row.id === id);
    assert.equal(old.lateDeltaPaise, -6000);
    assert.equal(old.variancePaise, -500);
    assert.equal(await ctx.db.dailyClosingSnapshot.count({ where: { shopId: tenant.shop.id } }), 0);
  });

  test("cashier can record a shift and the next cashier on the same device has a private count", async () => {
    const tenant = await createTenant(ctx.db);
    const product = await createProduct(ctx.db, tenant.shop.id, { defaultPricePerRateUnit: 50 });
    const cashier = await createStaff(ctx.db, tenant.shop.id, { name: "Morning cashier" });
    const relief = await createStaff(ctx.db, tenant.shop.id, { name: "Evening cashier" });
    const a = await till(tenant, "shared-till", cashier);
    const { id } = assertSuccess(await a.open());
    assertSuccess(await ctx.post("/api/bills/confirm", billPayload(product, { quantity: 1 }), a.options), 201);
    assert.equal((await a.read()).current.salesPaise, 5000);
    const b = await till(tenant, "shared-till", relief);
    assert.deepEqual(await b.read(), { current: null, occupied: true, history: [] });
    assertFailure(await b.close(id, 15000, 5000), 403);
    const returning = await till(tenant, "shared-till", cashier);
    assertSuccess(await returning.close(id, 15000, 5000));
    assert.equal((await returning.read()).history[0].variancePaise, 0);
    const next = await till(tenant, "shared-till", relief);
    assert.deepEqual((await next.read()).history, []);
    assertSuccess(await next.open());
    assert.equal((await next.read()).current.salesPaise, 0);
  });

  test("only one concurrent open wins and another shop cannot close or read it", async () => {
    const a = await till(await createTenant(ctx.db), "counter-a");
    const other = await till(await createTenant(ctx.db), "counter-a");
    const results = await Promise.all([a.open(), a.open()]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const id = (await a.read()).current.id;
    assertFailure(await other.close(id, 10000), 404);
    assert.equal((await other.read()).current, null);
    assertFailure(await other.open(randomUUID(), -10), 400);
  });
}
