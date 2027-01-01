import assert from "node:assert/strict";
import { assertSuccess } from "./setup.js";
import { activateDeviceViaApi, createTenant, login, productPayload, unique } from "./factories.js";

/**
 * One sale, or one return, sent more than once: over the counter's own connection, or through
 * the queue of a till, each built the way that path builds it. For the tests of what happens
 * when a bill comes back under its own key.
 */
export function createBillCopies(ctx) {
  const { db } = ctx;
  const REUSED = "BILL_KEY_REUSED";
  const NOT_COMPARED = "BILL_COPY_NOT_COMPARED";
  const PIN = "1234";
  const localId = (kind) => `${kind}_${unique("local")}`;
  const ORDERS = [["sync", "sync"], ["online", "sync"], ["sync", "online"], ["online", "online"]];
  const RACES = [["sync", "sync"], ["online", "sync"], ["online", "online"]];

  function envelope(type, entityType, entityId, payload) {
    const eventId = unique("event");
    return { op_id: eventId, eventId, clientEventId: eventId, type, operation_type: type, entity_type: entityType, entity_id: entityId, retry_count: 0, client_created_at: new Date().toISOString(), payload };
  }

  async function openTill(tenant, stock = {}) {
    const auth = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
    const device = await activateDeviceViaApi(ctx, auth.accessToken, { deviceId: unique("till") });
    const options = { token: auth.accessToken, headers: { "x-device-id": device.deviceId } };
    const shop = { ...stock, tenant, id: tenant.shop.id, deviceId: device.deviceId, options };
    shop.push = async (...events) => assertSuccess(await ctx.post("/api/sync/push", { events }, options));
    shop.apply = async (event) => {
      const [result] = (await shop.push(event)).results;
      assert.equal(result.status, "synced", JSON.stringify(result));
      return result;
    };
    return shop;
  }

  /** A shop with two products at ₹500 and two customers, each known by the till's id and the server's. */
  async function openShop() {
    const shop = await openTill(await createTenant(db, { ownerPin: PIN }));
    for (const key of ["product", "other"]) {
      const id = localId("product");
      const { serverId } = await shop.apply(envelope("CREATE_PRODUCT", "product", id, { localProductId: id, ownerPin: PIN, product: productPayload({ name: `Rice ${key}`, defaultPricePerRateUnit: 500, stockBaseQty: 50 }) }));
      shop[key] = { local: id, server: serverId };
    }
    for (const key of ["customer", "neighbour"]) {
      const id = localId("customer");
      const { serverId } = await shop.apply(envelope("CREATE_CUSTOMER", "customer", id, { localCustomerId: id, customer: { name: key } }));
      shop[key] = { local: id, server: serverId };
    }
    return shop;
  }

  /** ₹1,000 at the counter: two at ₹500, ₹700 in cash and ₹300 owed. As the billing page holds it. */
  const sale = (shop, change = () => {}) => {
    const form = {
      clientBillId: `bill-${unique("open")}`, billType: "normal_sale", gstMode: "inclusive", roundOff: false,
      customer: shop.customer, customerName: "Meena", customerMobile: undefined,
      items: [{ product: shop.product, name: "Rice", quantity: 2, enteredUnit: "piece", ratePerRateUnit: 500, baseRatePerRateUnit: 500, lineDiscount: 0, gstRate: 0 }],
      discount: 0, waivedAmount: 0, actualAmount: 1000, buyerPaidAmount: 700,
      payments: [{ mode: "cash", amount: 700 }, { mode: "credit", amount: 300 }],
    };
    change(form, shop);
    return form;
  };
  const altered = (form, change, shop) => {
    const copy = structuredClone(form);
    change(copy, shop);
    return copy;
  };
  const dearer = (form) => {
    form.items[0].quantity = 3;
    form.payments[0].amount = 1200;
    Object.assign(form, { actualAmount: 1500, buyerPaidAmount: 1200 });
  };

  /** `createBill`: the page's own form, with the server's ids and udhar among the payments. */
  function counterBody(form) {
    const { customer, items, ...rest } = form;
    return { ...rest, customerId: customer?.server, items: items.map(({ product, ...line }) => ({ ...line, productId: product?.server })) };
  }

  /** `createBillLocalFirst`: its own local id and key, udhar apart, and without what its schema does not know. */
  function queued(shop, form, { localBillId = localId("bill"), ids = "local" } = {}) {
    const { customer, items, payments, offerId, offerDiscount, loyaltyPointsToRedeem, prescriptionId, ...rest } = form;
    const key = `create-bill:tenant:store:${shop.deviceId}:${form.clientBillId}`;
    const tender = payments.filter((payment) => payment.mode !== "credit").map(({ upiReference, ...payment }, index) => {
      const id = `payment_${localBillId}_${index}`;
      return { ...payment, clientPaymentId: id, idempotencyKey: `bill-payment:${localBillId}:${id}` };
    });
    const owed = payments.filter((payment) => payment.mode === "credit").reduce((sum, payment) => sum + payment.amount, 0);
    const customerId = customer?.[ids];
    const ledgerId = `ledger_${localBillId}_credit`;
    const event = envelope("CREATE_BILL", "bill", localBillId, {
      ...rest, customerId, localCustomerId: customer?.local,
      items: items.map(({ product, inventoryLotId, trackedUnitId, ...line }) => ({ ...line, productId: product?.[ids] })),
      payments: tender, tenderPayments: tender, paymentBreakdown: tender, creditPayments: payments.filter((payment) => payment.mode === "credit"),
      paidAmount: form.buyerPaidAmount, creditAmount: owed, dueAmount: owed, paymentStatus: owed ? "partial" : "paid",
      customerSnapshot: customer ? { customerId, name: form.customerName, mobile: null } : null,
      udharLedgerEntries: owed ? [{ localLedgerEntryId: ledgerId, customerId, amount: owed }] : [],
      localBillId, local_bill_id: localBillId, client_bill_id: form.clientBillId, idempotencyKey: key, idempotency_key: key,
    });
    return { ...event, idempotency_key: key, device_id: shop.deviceId };
  }

  const online = async (shop, body, path = "confirm") => {
    const { status, body: answer } = await ctx.post(`/api/bills/${path}`, body, { ...shop.options, ownerPin: PIN });
    return { saved: status === 201, billId: answer.data?.id ?? null, code: answer.code ?? null, message: answer.message ?? answer.error, answer };
  };
  const pushed = async (shop, event) => {
    const data = await shop.push(event);
    const [result] = data.results;
    return { saved: result.success, billId: result.success ? result.serverId : null, code: result.code ?? null, message: result.error, retryable: result.result?.retryable, result, idMappings: data.idMappings, event };
  };
  /** One copy of the sale, the given way. Every queued copy has an event id of its own. */
  const send = (way, shop, form, options) => (way === "online" ? online(shop, counterBody(form)) : pushed(shop, queued(shop, form, options)));

  /** ₹3,100, of which ₹1,500 is owed: rice at two prices, and one item more. Its lines can be given back. */
  async function sell(shop, change = () => {}) {
    const line = (product, name, quantity, ratePerRateUnit) => ({ product, name, quantity, enteredUnit: "piece", ratePerRateUnit, lineDiscount: 0, gstRate: 0 });
    const form = sale(shop, (bill) => {
      bill.items = [line(shop.product, "Rice", 4, 500), line(shop.product, "Rice", 2, 450), line(shop.other, "Wheat", 2, 100)];
      bill.payments = [{ mode: "cash", amount: 1600 }, { mode: "credit", amount: 1500 }];
      Object.assign(bill, { actualAmount: 3100, buyerPaidAmount: 1600, ownerPin: PIN, reason: "Old customer" });
      change(bill);
    });
    const sold = await send("sync", shop, form);
    assert.ok(sold.saved, JSON.stringify(sold.result));
    const rows = await db.billItem.findMany({ where: { billId: sold.billId } });
    const lines = form.items.map(({ product, ratePerRateUnit, ...item }) => {
      const { id } = rows.find((row) => row.productId === product.server && row.ratePerRateUnit === ratePerRateUnit);
      return { ...item, originalBillItemId: id, product, ratePerRateUnit };
    });
    return { local: sold.event.payload.localBillId, server: sold.billId, lines };
  }

  const back = (line, quantity, damaged = false) => ({ ...line, quantity, damaged });
  /** Two of the rice and one damaged wheat against that sale, or one rice without any bill. */
  const refund = (shop, sold, change = () => {}) => {
    const form = {
      clientBillId: localId("bill"), original: sold, refundMode: "cash", gstMode: "inclusive", customer: shop.customer, customerName: "Meena", reason: "Not needed",
      items: sold ? [back(sold.lines[0], 2), back(sold.lines[2], 1, true)] : [{ product: shop.product, name: "Rice", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 500, lineDiscount: 0, gstRate: 0, damaged: false }],
    };
    change(form);
    return form;
  };

  /** The dialog's own request, with the server's ids. It sends a client id when a serial number comes back. */
  function counterReturn({ customer, original, items, ...rest }) {
    return { ...rest, customerId: customer?.server, returnOfBillId: original?.server, items: items.map(({ product, ...line }) => ({ ...line, productId: product?.server })) };
  }

  /** `createSaleReturnLocalFirst`: one id for the return and its client id, and the sale named twice. */
  function queuedReturn(shop, { customer, original, items, ...form }, { localBillId = form.clientBillId } = {}) {
    const event = envelope("SALE_RETURN", "bill", localBillId, {
      ...form, localBillId, idempotencyKey: form.idempotencyKey ?? `sale-return:tenant:store:${shop.deviceId}:${form.clientBillId}`,
      returnOfBillId: original?.local ?? null, originalBillId: original?.local ?? null,
      customerId: customer?.local ?? null, customerMobile: null, ownerPin: PIN,
      items: items.map(({ product, ...line }) => ({ originalBillItemId: null, ...line, productId: product?.local ?? null, localProductId: product?.local ?? null })),
    });
    return { ...event, device_id: shop.deviceId };
  }
  const giveBack = (way, shop, form, options) => (way === "online" ? online(shop, counterReturn(form), "returns") : pushed(shop, queuedReturn(shop, form, options)));
  /** A return of one without a bill, with a client id and key that the caller picks. */
  const sendReturn = (way, shop, identity) => giveBack(way, shop, refund(shop, null, (form) => Object.assign(form, identity)));

  /** All that a copy of a bill could touch. */
  async function everything(shop) {
    const where = { shopId: shop.id };
    const orderBy = { id: "asc" };
    const [mappings, bills, stock, products, customers, udhar, ledger] = await Promise.all([
      db.syncIdMapping.findMany({ where, orderBy }),
      db.bill.findMany({ where, orderBy, include: { items: { orderBy }, payments: { orderBy } } }),
      db.stockLedger.findMany({ where, orderBy }),
      db.product.findMany({ where, orderBy }),
      db.customer.findMany({ where, orderBy }),
      db.udharLedger.findMany({ where, orderBy }),
      db.financialLedger.findMany({ where, orderBy }),
    ]);
    return { mappings, bills, stock, products, customers, udhar, ledger };
  }
  const reviewsOf = (shop) => db.syncConflict.findMany({ where: { shopId: shop.id } });
  const audits = (shop, action) => db.auditLog.findMany({ where: { shopId: shop.id, action } });
  const mappedIds = async (shop, serverId) => (await db.syncIdMapping.findMany({ where: { shopId: shop.id, entityType: "bill", serverId } })).map((row) => row.localId).sort();
  // The till hides a message that holds any of these, or is longer.
  const HIDDEN_BY_THE_TILL = /purchase|payment|udhar|ledger|server changed|unsynced local changes/i;

  /** A copy that is the same bill: the first one again, and nothing done twice. */
  async function assertFirstBill(shop, first, again) {
    const { mappings: _, ...before } = first.state;
    assert.deepEqual([again.saved, again.billId], [true, first.billId], JSON.stringify(again.answer ?? again.result));
    const { mappings, ...now } = await everything(shop);
    assert.deepEqual(now, before, "nothing was done a second time");
    assert.equal((await reviewsOf(shop)).length, 0, "nothing for the owner to review");
    assert.deepEqual(await audits(shop, NOT_COMPARED), [], "it was compared, not waved through");
    return mappings;
  }

  /** Not this bill: refused for good, in words the shopkeeper sees, and nothing has moved. */
  async function assertRefused(shop, before, again) {
    assert.deepEqual([again.saved, again.code], [false, REUSED], JSON.stringify(again.answer ?? again.result));
    assert.ok(again.message.length <= 160 && !HIDDEN_BY_THE_TILL.test(again.message), again.message);
    assert.deepEqual(await everything(shop), before, "the first one and all it saved are as they were");
    if (!again.event) return null;
    assert.deepEqual([again.result.status, again.retryable], ["conflict", false]);
    const known = Object.fromEntries(before.mappings.filter((row) => row.entityType === "bill").map((row) => [row.localId, row.serverId]));
    // A return names the sale it reverses, so the answer may repeat that sale's own id.
    assert.deepEqual(Object.entries(again.idMappings.bills ?? {}).filter(([id, serverId]) => known[id] !== serverId), [], "it ties no id to a bill");
    const review = await db.syncConflict.findFirstOrThrow({ where: { shopId: shop.id, sourceEventId: again.event.eventId } });
    assert.deepEqual([review.status, review.reasonCode], ["open", REUSED]);
    return review;
  }

  return {
    REUSED, NOT_COMPARED, PIN, ORDERS, RACES, localId, envelope,
    openTill, openShop, sale, altered, dearer, counterBody, queued, online, pushed, send,
    sell, back, refund, counterReturn, queuedReturn, giveBack, sendReturn,
    everything, reviewsOf, audits, mappedIds, assertFirstBill, assertRefused,
  };
}
