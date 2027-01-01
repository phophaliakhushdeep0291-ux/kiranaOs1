import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { assertSuccess, createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { activateDeviceViaApi, createTenant, login, productPayload, unique } from "./factories.js";
import { SYNC_EVENT_TYPES } from "../../src/utils/syncRules.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// A sync event is recognised by its id. An id that comes back with other content used to be
// answered "already saved": a sale of ₹1,000 sent again as ₹1,500 was settled as the first.
//
// Two things must hold together. A changed event is refused, and what the first one left is
// not touched. An honest retry, which is never byte for byte the same, still gets the first
// answer: refusing one would strand a real sale.
//
// Every test goes through POST /api/sync/push, as the till does.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("sync event intent tests skipped", { skip: ctx.reason }, () => {});
} else {
  const db = ctx.db;
  const onSqlite = isSqliteTestDatabaseUrl(TEST_DATABASE_URL);

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));

  const CHANGED = "SYNC_EVENT_CONTENT_CHANGED";
  const NOT_COMPARED = "SYNC_EVENT_NOT_COMPARED";
  const PIN = "1234";
  const localId = (kind) => `${kind}_${unique("local")}`;

  async function openShop() {
    const tenant = await createTenant(db, { ownerPin: PIN });
    const auth = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
    const device = await activateDeviceViaApi(ctx, auth.accessToken, { deviceId: unique("till") });
    const options = { token: auth.accessToken, headers: { "x-device-id": device.deviceId } };
    const shop = { id: tenant.shop.id, deviceId: device.deviceId, options, product: localId("product"), other: localId("product"), customer: localId("customer") };
    shop.send = (...events) => ctx.post("/api/sync/push", { events }, options);
    shop.push = async (...events) => assertSuccess(await shop.send(...events));
    shop.apply = async (event) => {
      const [result] = (await shop.push(event)).results;
      assert.equal(result.status, "synced", JSON.stringify(result));
      return result;
    };
    /** The till's own new products and customer reach the server. */
    shop.stock = async () => {
      for (const id of [shop.product, shop.other]) {
        await shop.apply(envelope("CREATE_PRODUCT", "product", id, { localProductId: id, ownerPin: PIN, product: productPayload({ name: `Rice ${id}`, defaultPricePerRateUnit: 500, stockBaseQty: 50 }) }));
      }
      await shop.apply(envelope("CREATE_CUSTOMER", "customer", shop.customer, { localCustomerId: shop.customer, customer: { name: "Meena" } }));
    };
    return shop;
  }

  function envelope(type, entityType, entityId, payload) {
    const eventId = unique("event");
    return { op_id: eventId, eventId, clientEventId: eventId, type, operation_type: type, entity_type: entityType, entity_id: entityId, retry_count: 0, client_created_at: "2026-12-20T09:15:00.000Z", payload };
  }

  /** ₹1,000: two at ₹500, ₹700 in cash and ₹300 owed. Shaped as the till queues and sends it. */
  function sale(shop, { billId = localId("bill") } = {}) {
    const key = `create-bill:tenant:store:${shop.deviceId}:${billId}`;
    const payments = [{ mode: "cash", amount: 700, clientPaymentId: localId("payment"), idempotencyKey: `${key}:payment:1` }];
    const event = envelope("CREATE_BILL", "bill", billId, {
      billType: "normal_sale", gstMode: "inclusive", customerId: shop.customer, customerName: "Meena",
      items: [{ productId: shop.product, name: "Rice", quantity: 2, enteredUnit: "piece", ratePerRateUnit: 500, lineDiscount: 0, gstRate: 0 }],
      discount: 0, actualAmount: 1000, payments, tenderPayments: payments, paymentBreakdown: payments, creditPayments: [],
      paidAmount: 700, buyerPaidAmount: 700, creditAmount: 300, credit_amount: 300, dueAmount: 300, paymentStatus: "partial",
      customerSnapshot: { customerId: shop.customer, name: "Meena", mobile: null },
      localBillId: billId, local_bill_id: billId, clientBillId: billId, client_bill_id: billId, idempotencyKey: key, idempotency_key: key,
    });
    return { ...event, idempotency_key: key, device_id: shop.deviceId };
  }

  const changed = (event, change) => {
    const copy = structuredClone(event);
    change(copy.payload, copy);
    return copy;
  };
  const replaceIds = (value, ids) => {
    if (typeof value === "string") return ids[value] ?? value;
    if (Array.isArray(value)) return value.map((entry) => replaceIds(entry, ids));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, replaceIds(entry, ids)]));
  };

  const dearer = (event) => changed(event, (bill) => {
    bill.items[0].quantity = 3;
    bill.actualAmount = 1500;
    for (const payments of [bill.payments, bill.tenderPayments, bill.paymentBreakdown]) payments[0].amount = 1200;
    Object.assign(bill, { paidAmount: 1200, buyerPaidAmount: 1200 });
  });
  const asCustomer = (event) => changed(event, (_, copy) => {
    Object.assign(copy, { type: "CREATE_CUSTOMER", operation_type: "CREATE_CUSTOMER", payload: { localCustomerId: localId("customer"), customer: { name: "Someone else" } } });
  });
  const underAnotherLocalId = (event) => changed(event, (bill, copy) => {
    copy.entity_id = localId("bill");
    Object.assign(bill, { localBillId: copy.entity_id, local_bill_id: copy.entity_id });
  });

  const billOf = (shop, event) => db.bill.findFirst({ where: { shopId: shop.id, idempotencyKey: event.payload.idempotencyKey } });
  const rowOf = (shop, event) => db.offlineSyncEvent.findUniqueOrThrow({ where: { shopId_eventId: { shopId: shop.id, eventId: event.eventId } } });
  const setRow = (shop, event, data) => db.offlineSyncEvent.update({ where: { shopId_eventId: { shopId: shop.id, eventId: event.eventId } }, data });

  /** The till's `deepReplaceMappedIds`: every local id it has a server id for, anywhere in the event. */
  async function withServerIds(shop, event) {
    const rows = await db.syncIdMapping.findMany({ where: { shopId: shop.id } });
    const ids = Object.fromEntries(rows.map((row) => [row.localId, row.serverId]));
    const bill = await billOf(shop, event);
    if (bill) {
      const [payment] = await db.payment.findMany({ where: { billId: bill.id } });
      ids[event.payload.localBillId] = bill.id;
      ids[event.payload.payments[0].clientPaymentId] = payment.id;
    }
    return { ...replaceIds(event, ids), eventId: event.eventId, clientEventId: event.eventId, op_id: event.eventId };
  }
  /** Everything an honest till can change between two sends of one bill, at once. */
  const resent = async (shop, event) => changed(await withServerIds(shop, event), (bill, copy) => {
    Object.assign(copy, { retry_count: 4, device_id: "restored-till" });
    delete bill.paymentStatus;
    Object.assign(bill, { payment_status: "partial", tender_payments: bill.payments, udharAmount: 300 });
  });

  /** Everything a repeat could touch. A review of the repeat itself is read separately. */
  async function everything(shop) {
    const where = { shopId: shop.id };
    const orderBy = { id: "asc" };
    return {
      events: await db.offlineSyncEvent.findMany({ where, orderBy }),
      firstReviews: await db.syncConflict.findMany({ where: { ...where, sourceEventId: { not: null } }, orderBy }),
      mappings: await db.syncIdMapping.findMany({ where, orderBy }),
      bills: await db.bill.findMany({ where, orderBy, include: { items: true, payments: true } }),
      stock: await db.stockLedger.findMany({ where, orderBy }),
      products: await db.product.findMany({ where, orderBy }),
      customers: await db.customer.findMany({ where, orderBy }),
      udhar: await db.udharLedger.findMany({ where, orderBy }),
      ledger: await db.financialLedger.findMany({ where, orderBy }),
    };
  }
  const reviewsOf = (shop) => db.syncConflict.findMany({ where: { shopId: shop.id, sourceEventId: null }, orderBy: { createdAt: "asc" } });
  const audits = (shop, action) => db.auditLog.findMany({ where: { shopId: shop.id, action } });

  const answer = (result) => ({ status: result.status, success: result.success, code: result.code, retryable: result.result?.retryable });
  const REFUSED = { status: "conflict", success: false, code: CHANGED, retryable: false };
  // `userSafeSyncReason` in the till replaces a message holding any of these, or a longer one.
  const HIDDEN_BY_THE_TILL = /purchase|payment|udhar|ledger|server changed|unsynced local changes/i;

  /** The repeat is refused for good, waits for a person once, and nothing the first one left has moved. */
  async function assertRefused(shop, event) {
    const before = await everything(shop);
    const reviews = (await reviewsOf(shop)).length;
    const data = await shop.push(event);
    const [result] = data.results;
    assert.deepEqual(answer(result), REFUSED, JSON.stringify(result));
    assert.equal(result.type, event.type);
    assert.deepEqual([result.serverId, result.serverBillId, result.bill, result.idempotentReplay], [null, undefined, undefined, undefined], "it names no saved record");
    assert.deepEqual(Object.values(data.idMappings).flatMap(Object.keys), [], "it maps no id");
    assert.ok(result.error.length <= 160 && !HIDDEN_BY_THE_TILL.test(result.error), result.error);
    assert.deepEqual(await everything(shop), before, "the first event and all it saved are as they were");

    const [review, ...more] = (await reviewsOf(shop)).slice(reviews);
    assert.equal(more.length, 0, "one review");
    assert.deepEqual([review.id, review.status, review.reasonCode], [result.result.conflict_id, "open", CHANGED]);

    const again = (await shop.push({ ...event, retry_count: 9 })).results[0];
    assert.deepEqual([answer(again), again.result.conflict_id], [REFUSED, review.id], "sending it again changes nothing");
    assert.equal((await reviewsOf(shop)).length, reviews + 1, "and adds no second review");
    assert.deepEqual(await everything(shop), before);
    return { result, review };
  }

  const TEN_MINUTES_AGO = () => new Date(Date.now() - 10 * 60_000);

  /** How the first event can have ended, and what the same content must be answered with. */
  const FIRST_EVENT = {
    "synced": {
      arrange: async (shop, event) => { await shop.stock(); await shop.apply(event); },
      honest: { status: "duplicate", success: true, code: "ALREADY_SYNCED", retryable: undefined },
    },
    "conflict": {
      arrange: async (shop, event) => {
        await shop.stock();
        const mapping = await db.syncIdMapping.findFirstOrThrow({ where: { shopId: shop.id, localId: shop.product } });
        await db.product.update({ where: { id: mapping.serverId }, data: { deletedAt: new Date() } });
        const [result] = (await shop.push(event)).results;
        assert.equal(result.status, "conflict", JSON.stringify(result));
        shop.firstCode = result.code;
      },
      honest: (shop) => ({ status: "conflict", success: false, code: shop.firstCode, retryable: false }),
    },
    "failed": {
      arrange: async (shop, event) => {
        const [result] = (await shop.push(event)).results;
        assert.deepEqual([result.status, result.code], ["failed", "SYNC_DEPENDENCY_PENDING"]);
        await shop.stock();
      },
      honest: { status: "synced", success: true, code: undefined, retryable: undefined },
    },
    "still being processed": {
      arrange: async (shop, event) => {
        await FIRST_EVENT.failed.arrange(shop, event);
        await setRow(shop, event, { status: "processing", resultJson: null, error: null });
      },
      honest: { status: "failed", success: false, code: "SYNC_EVENT_IN_PROGRESS", retryable: true },
    },
    "stopped before the bill was saved": {
      arrange: async (shop, event) => {
        await FIRST_EVENT.failed.arrange(shop, event);
        await setRow(shop, event, { status: "processing", resultJson: null, error: null, updatedAt: TEN_MINUTES_AGO() });
      },
      honest: { status: "synced", success: true, code: undefined, retryable: undefined },
    },
    "stopped after the bill was saved": {
      arrange: async (shop, event) => {
        await FIRST_EVENT.synced.arrange(shop, event);
        await db.syncIdMapping.deleteMany({ where: { shopId: shop.id, sourceEventId: event.eventId } });
        await setRow(shop, event, { status: "processing", resultJson: null, updatedAt: TEN_MINUTES_AGO() });
      },
      honest: { status: "synced", success: true, code: undefined, retryable: undefined },
    },
  };

  /** The first answer again, one bill at most, and the evidence of the first send still there. */
  async function assertFirstAnswer(shop, event, repeat, honest) {
    const bill = await billOf(shop, event);
    const { requestJson } = await rowOf(shop, event);
    const [result] = (await shop.push(repeat)).results;
    assert.deepEqual(answer(result), typeof honest === "function" ? honest(shop) : honest, JSON.stringify(result));
    const saved = await billOf(shop, event);
    if (result.success) {
      assert.equal(result.serverId, saved.id);
      assert.deepEqual([saved.grandTotal, saved.paidAmount, saved.creditAmount], [1000, 700, 300]);
      const mapped = await db.syncIdMapping.findMany({ where: { shopId: shop.id, entityType: "bill" } });
      assert.ok(mapped.every((row) => row.serverId === saved.id));
    }
    if (bill) assert.equal(saved.id, bill.id, "the bill that was saved first");
    assert.ok(await db.bill.count({ where: { shopId: shop.id } }) <= 1, "one bill at most");
    assert.equal((await reviewsOf(shop)).length, 0, "nothing for the owner to review");
    assert.equal((await rowOf(shop, event)).requestJson, requestJson, "the first request is still the evidence");
    return result;
  }

  for (const [state, { arrange, honest }] of Object.entries(FIRST_EVENT)) {
    describe(`first event: ${state}`, () => {
      const begin = async () => {
        const shop = await openShop();
        const event = sale(shop);
        await arrange(shop, event);
        return { shop, event };
      };

      test("the same content gets the first answer", async () => {
        const { shop, event } = await begin();
        await assertFirstAnswer(shop, event, event, honest);
      });

      test("an honest retry gets the first answer", async () => {
        const { shop, event } = await begin();
        await assertFirstAnswer(shop, event, await resent(shop, event), honest);
      });

      test("a changed amount is refused, and the first one still works", async () => {
        const { shop, event } = await begin();
        const { review } = await assertRefused(shop, dearer(event));
        assert.equal(review.entityType, "bill");
        assert.equal(JSON.parse(review.localSnapshotJson).payload.actualAmount, 1500, "the review holds what was sent now");
        assert.equal(JSON.parse(review.serverSnapshotJson).actualAmount, 1000, "beside what was sent first");
        const [result] = (await shop.push(event)).results;
        assert.deepEqual(answer(result), typeof honest === "function" ? honest(shop) : honest);
      });

      test("a changed operation type is refused", async () => {
        const { shop, event } = await begin();
        await assertRefused(shop, asCustomer(event));
      });

      test("a changed local id is refused", async () => {
        const { shop, event } = await begin();
        await assertRefused(shop, underAnotherLocalId(event));
      });
    });
  }

  describe("what an honest till changes between two sends", () => {
    const cases = {
      "server ids where it had local ones": { resend: withServerIds },
      "only the envelope names the server's bill": { resend: async (shop, event) => ({ ...event, entity_id: (await billOf(shop, event)).id }) },
      "a higher retry count": { resend: (_, event) => ({ ...event, retry_count: 7 }) },
      "the owner PIN, removed from the queue": {
        first: (event) => changed(event, (bill, copy) => { copy.ownerPin = PIN; Object.assign(bill, { ownerPin: PIN, ownerPinProvided: true, reason: "Old customer" }); }),
        resend: (_, event) => changed(event, (bill, copy) => { delete copy.ownerPin; delete bill.ownerPin; }),
      },
      "the device it is sent from": { resend: (_, event) => ({ ...event, device_id: "new-till", deviceId: "new-till" }) },
      "totals another version of the app worked out": {
        resend: (_, event) => changed(event, (bill) => {
          for (const key of ["tenderPayments", "paymentBreakdown", "creditPayments", "dueAmount", "paymentStatus", "credit_amount"]) delete bill[key];
          Object.assign(bill, { outstandingAmount: 300, payment_status: "partial", due_amount: 300 });
        }),
      },
      "udhar listed among the money received, as older versions did": {
        resend: (_, event) => changed(event, (bill) => {
          bill.payments.push({ mode: "credit", amount: 300 });
          delete bill.creditAmount;
          delete bill.credit_amount;
        }),
      },
      "a rounding tail below one paisa": { resend: (_, event) => changed(event, (bill) => { bill.payments[0].amount = 700.0000000001; bill.actualAmount = 999.9999999999; }) },
      "a default left out, or an empty field sent as null": {
        resend: (_, event) => changed(event, (bill) => {
          delete bill.billType;
          delete bill.gstMode;
          delete bill.discount;
          delete bill.items[0].lineDiscount;
          Object.assign(bill, { discountReason: null, offerId: null, locationId: null });
        }),
      },
      "its words about the sale": { resend: (_, event) => changed(event, (bill) => { bill.reason = "Told to resend"; bill.items[0].note = "no bag"; }) },
    };
    for (const [name, { first = (event) => event, resend }] of Object.entries(cases)) {
      test(name, async () => {
        const shop = await openShop();
        const event = first(sale(shop));
        await FIRST_EVENT.synced.arrange(shop, event);
        await assertFirstAnswer(shop, event, await resend(shop, event), FIRST_EVENT.synced.honest);
        assert.equal((await audits(shop, NOT_COMPARED)).length, 0, "it was compared, not waved through");
      });
    }

    test("local ids again, after a backup of the till was restored", async () => {
      const shop = await openShop();
      await shop.stock();
      const event = sale(shop);
      const sentFirst = await withServerIds(shop, event);
      assert.notEqual(sentFirst.payload.customerId, event.payload.customerId);
      await shop.apply(sentFirst);
      await assertFirstAnswer(shop, event, event, FIRST_EVENT.synced.honest);
    });
  });

  describe("what makes it another bill", () => {
    test("every detail that decides what is saved", async () => {
      const shop = await openShop();
      const event = sale(shop);
      await FIRST_EVENT.synced.arrange(shop, event);
      const item = (change) => (bill) => change(bill.items[0], bill);
      const details = {
        "one paisa on a rate": item((line) => { line.ratePerRateUnit = 500.01; }),
        "a quantity": item((line) => { line.quantity = 2.001; }),
        "a unit": item((line) => { line.enteredUnit = "dozen"; }),
        "a product": item((line) => { line.productId = shop.other; }),
        "a product name": item((line) => { line.name = "Wheat"; }),
        "a line discount": item((line) => { line.lineDiscount = 1; }),
        "a GST rate": item((line) => { line.gstRate = 5; }),
        "an HSN code": item((line) => { line.hsn = "1006"; }),
        "a pack": item((line) => { line.sellingUnitId = "pack-of-ten"; }),
        "a batch": item((line) => { line.inventoryLotId = "lot-2"; }),
        "a serial number": item((line) => { line.trackedUnitId = "unit-2"; }),
        "an option on a line": item((line) => { line.addons = [{ optionId: "cheese" }]; }),
        "a table order line": item((line) => { line.guestOrderId = "order-1"; line.guestOrderLineId = "line-1"; }),
        "one more line": (bill) => { bill.items.push({ ...bill.items[0], productId: shop.other }); },
        "a bill discount": (bill) => { bill.discount = 0.01; },
        "a coupon": (bill) => { bill.offerId = "offer-1"; bill.offerDiscount = 10; },
        "loyalty points": (bill) => { bill.loyaltyPointsToRedeem = 5; },
        "an amount let go": (bill) => { bill.waivedAmount = 1; },
        "the amount asked": (bill) => { bill.actualAmount = 999; },
        "round-off": (bill) => { bill.roundOff = true; },
        "the money received": (bill) => { bill.payments[0].amount = 699.99; },
        "how it was received": (bill) => { bill.payments[0].mode = "upi"; },
        "a UPI reference": (bill) => { bill.payments[0].upiReference = "UTR123456"; },
        "a gift card": (bill) => { bill.payments[0].giftCardCode = "GIFT-CARD-0001"; },
        "a split of the same money": (bill) => { bill.payments = [{ mode: "cash", amount: 350 }, { mode: "cash", amount: 350 }]; },
        "the udhar": (bill) => { bill.creditAmount = 300.01; },
        "the customer": (bill) => { bill.customerId = localId("customer"); },
        "no customer": (bill) => { delete bill.customerId; delete bill.customerSnapshot; },
        "the customer's name": (bill) => { bill.customerName = "Someone else"; },
        "the kind of bill": (bill) => { bill.billType = "estimate"; },
        "how GST is charged": (bill) => { bill.gstMode = "exclusive"; },
        "the location": (bill) => { bill.locationId = "branch-2"; },
        "a prescription": (bill) => { bill.prescriptionId = "rx-2"; },
        "the bill's key": (bill) => { bill.idempotencyKey = bill.idempotency_key = `${bill.idempotencyKey}-2`; },
        "the bill's client id": (bill) => { bill.clientBillId = bill.client_bill_id = localId("bill"); },
      };
      const before = await everything(shop);
      const { results } = await shop.push(...Object.values(details).map((change) => changed(event, change)));
      assert.deepEqual(
        Object.fromEntries(Object.keys(details).map((name, index) => [name, results[index].code])),
        Object.fromEntries(Object.keys(details).map((name) => [name, CHANGED])),
      );
      assert.deepEqual(await everything(shop), before);
      assert.equal((await reviewsOf(shop)).length, Object.keys(details).length, "one review for each different change");
    });

    test("a currency both sends name, and not one only the second names", async () => {
      const shop = await openShop();
      const event = changed(sale(shop), (bill) => { bill.currencyCode = "INR"; });
      await FIRST_EVENT.synced.arrange(shop, event);
      await assertRefused(shop, changed(event, (bill) => { bill.currencyCode = "USD"; }));
      const [named] = (await shop.push(changed(event, (bill) => { bill.countryCode = "IN"; }))).results;
      assert.equal(named.status, "duplicate");
    });

    test("a different server id for the customer", async () => {
      const shop = await openShop();
      const event = sale(shop);
      await FIRST_EVENT.synced.arrange(shop, event);
      const other = await shop.apply(envelope("CREATE_CUSTOMER", "customer", localId("customer"), { customer: { name: "Meena" } }));
      await assertRefused(shop, changed(event, (bill) => { bill.customerId = other.serverId; }));
    });

    test("the review says what changed, by name, and under which version of the rule", async () => {
      const shop = await openShop();
      const event = sale(shop);
      await FIRST_EVENT.synced.arrange(shop, event);
      const { review } = await assertRefused(shop, dearer(event));
      const about = JSON.parse(review.baseSnapshotJson);
      assert.deepEqual(about.changed_fields, ["actualAmount", "buyerPaidAmount", "items", "payments"]);
      assert.deepEqual([about.source_event_id, about.type, about.status, about.comparison_version], [event.eventId, "CREATE_BILL", "synced", 1]);
      const [audit, ...more] = await audits(shop, "OFFLINE_SYNC_CONFLICT");
      assert.equal(more.length, 0, "one audit entry, however often it is sent");
      assert.equal(audit.entityId, review.id);
      const listed = assertSuccess(await ctx.get("/api/sync/conflicts", shop.options));
      assert.ok((listed.conflicts ?? listed).some((row) => row.id === review.id), "the owner's list shows it");
    });
  });

  describe("every operation type", () => {
    test("no type is answered with what another one saved", async () => {
      const shop = await openShop();
      const event = sale(shop);
      await FIRST_EVENT.synced.arrange(shop, event);
      const before = await everything(shop);
      const others = Object.values(SYNC_EVENT_TYPES).filter((type) => type !== "CREATE_BILL");
      const { results, summary } = await shop.push(...others.map((type) => ({ ...event, type, operation_type: type })));
      assert.deepEqual(results.map((result) => [result.type, result.code, result.success]), others.map((type) => [type, CHANGED, false]));
      assert.equal(summary.conflicts, others.length);
      assert.deepEqual(await everything(shop), before);
    });

    test("whatever type came first", async () => {
      const shop = await openShop();
      const types = Object.values(SYNC_EVENT_TYPES);
      const firsts = types.map((type) => envelope(type, "record", localId("record"), { localId: localId("record") }));
      await db.offlineSyncEvent.createMany({ data: firsts.map((event) => ({ shopId: shop.id, eventId: event.eventId, type: event.type, status: "synced", attempts: 1, requestJson: JSON.stringify(event), resultJson: JSON.stringify({ customerId: "saved-first" }) })) });
      const before = await everything(shop);
      const { results } = await shop.push(...firsts.map((event, index) => ({ ...event, type: types[(index + 1) % types.length] })));
      assert.deepEqual(new Set(results.map((result) => result.code)), new Set([CHANGED]));
      assert.deepEqual(await everything(shop), before);
    });

    test("a repeat maps only the ids its first send named, also where content is not compared", async () => {
      const shop = await openShop();
      const owed = sale(shop);
      await FIRST_EVENT.synced.arrange(shop, owed);
      const received = (id) => ({ customerId: shop.customer, localPaymentId: id, localLedgerEntryId: id, idempotencyKey: "record-payment:1", payment: { amount: 100, mode: "cash", localPaymentId: id, localLedgerEntryId: id, idempotencyKey: "record-payment:1" } });
      const [mine, other] = [localId("payment"), localId("payment")];
      const event = envelope("UDHAR_PAYMENT", "payment", mine, received(mine));
      const first = await shop.apply(event);
      const before = await everything(shop);
      const data = await shop.push({ ...event, entity_id: other, payload: received(other) });
      assert.deepEqual([data.results[0].status, data.results[0].serverId], ["duplicate", first.serverId], "answered as before this change");
      const ids = (rows) => rows.map(({ localId: id, serverId, sourceEventId }) => ({ id, serverId, sourceEventId }));
      assert.deepEqual(ids((await everything(shop)).mappings), ids(before.mappings), "the other id was not written down");
      assert.deepEqual(data.idMappings.ledgerEntries, { [mine]: first.serverId });
    });
  });

  describe("evidence that cannot be compared", () => {
    const unreadable = { "none was kept": "{}", "it is not readable": "{\"payload\":", "an old shape without lines": JSON.stringify({ type: "CREATE_BILL", payload: { total: 1000 } }) };
    for (const [name, requestJson] of Object.entries(unreadable)) {
      test(`${name}: answered as before, and recorded`, async () => {
        const shop = await openShop();
        const event = sale(shop);
        await FIRST_EVENT.synced.arrange(shop, event);
        await setRow(shop, event, { requestJson });
        const [result] = (await shop.push(dearer(event))).results;
        assert.deepEqual([result.status, result.serverId], ["duplicate", (await billOf(shop, event)).id]);
        assert.equal((await reviewsOf(shop)).length, 0);
        const [record, ...more] = await audits(shop, NOT_COMPARED);
        assert.equal(more.length, 0);
        assert.deepEqual(JSON.parse(record.metadataJson), { eventId: event.eventId, type: "CREATE_BILL", status: "synced", reason: "first_request_unreadable", fields: [], comparisonVersion: 1 });
      });
    }

    test("a failed event without evidence is processed, and what was processed becomes the evidence", async () => {
      const shop = await openShop();
      const event = sale(shop);
      await FIRST_EVENT.failed.arrange(shop, event);
      await setRow(shop, event, { requestJson: "{}" });
      await shop.apply(event);
      assert.equal((await audits(shop, NOT_COMPARED)).length, 1);
      assert.equal(JSON.parse((await rowOf(shop, event)).requestJson).payload.actualAmount, 1000);
      await assertRefused(shop, dearer(event));
    });

    test("an id the server cannot place does not strand the sale, nor hide a real change", async () => {
      const shop = await openShop();
      const event = sale(shop);
      await FIRST_EVENT.synced.arrange(shop, event);
      const retry = await withServerIds(shop, event);
      await db.syncIdMapping.deleteMany({ where: { shopId: shop.id, localId: shop.customer } });
      await assertRefused(shop, dearer(retry));
      const [result] = (await shop.push(retry)).results;
      assert.equal(result.status, "duplicate", JSON.stringify(result));
      const [record] = await audits(shop, NOT_COMPARED);
      const { reason, fields } = JSON.parse(record.metadataJson);
      assert.deepEqual([reason, fields], ["id_not_known", ["customerId"]]);
    });
  });

  test("no PIN, password or token is kept, logged or sent back", async () => {
    const shop = await openShop();
    const secrets = ["7319", "hunter-two-pw", "bearer-abc-token", "refresh-xyz-token", "api-key-556677"];
    const withSecrets = (event) => changed(event, (bill, copy) => {
      copy.ownerPin = secrets[0];
      copy.accessToken = secrets[2];
      Object.assign(bill, { ownerPin: secrets[0], password: secrets[1], auth: { refresh_token: secrets[3], apiKey: secrets[4] } });
    });
    const event = withSecrets(sale(shop));
    await shop.stock();
    const printed = [];
    const originals = ["log", "info", "warn", "error"].map((name) => [name, console[name]]);
    const write = process.stdout.write;
    for (const [name] of originals) console[name] = (...args) => printed.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    process.stdout.write = function capture(chunk, ...rest) { printed.push(String(chunk)); return write.call(this, chunk, ...rest); };
    let answers;
    try {
      answers = [await shop.send(event), await shop.send(event), await shop.send(withSecrets(dearer(event))), await shop.send(withSecrets(asCustomer(event)))];
    } finally {
      for (const [name, original] of originals) console[name] = original;
      process.stdout.write = write;
    }
    assert.deepEqual(answers.map(({ body }) => body.results[0].status), ["synced", "duplicate", "conflict", "conflict"]);
    const where = { shopId: shop.id };
    const kept = {
      events: await db.offlineSyncEvent.findMany({ where }), reviews: await db.syncConflict.findMany({ where }), audits: await db.auditLog.findMany({ where }),
      answers: answers.map(({ text }) => text), printed,
    };
    for (const [place, value] of Object.entries(kept)) {
      const text = JSON.stringify(value);
      assert.deepEqual(secrets.filter((secret) => text.includes(secret)), [], `${place} hold no secret`);
    }
  });

  describe("controls", () => {
    test("two shops may use one event id", async () => {
      const [one, two] = [await openShop(), await openShop()];
      await one.stock();
      await two.stock();
      const first = sale(one);
      const second = { ...dearer(sale(two)), op_id: first.eventId, eventId: first.eventId, clientEventId: first.eventId };
      await one.apply(first);
      await two.apply(second);
      assert.deepEqual([(await billOf(one, first)).grandTotal, (await billOf(two, second)).grandTotal], [1000, 1500]);
      const theirs = await everything(two);
      await assertRefused(one, dearer(first));
      assert.deepEqual(await everything(two), theirs);
      assert.equal((await reviewsOf(two)).length, 0);
    });

    test("one changed event does not hold up the others in its push", async () => {
      const shop = await openShop();
      await shop.stock();
      const [first, second, third] = [sale(shop), sale(shop), sale(shop)];
      await shop.apply(first);
      const { results, summary } = await shop.push(second, dearer(first), third, dearer(third), third);
      assert.deepEqual(results.map((result) => [result.status, result.code]), [["synced", undefined], ["conflict", CHANGED], ["synced", undefined], ["conflict", CHANGED], ["duplicate", "ALREADY_SYNCED"]]);
      assert.deepEqual([summary.synced, summary.conflicts, summary.duplicates, summary.retryable], [2, 2, 1, 0]);
      assert.deepEqual((await db.bill.findMany({ where: { shopId: shop.id } })).map((bill) => bill.grandTotal), [1000, 1000, 1000]);
    });
  });

  describe("a supplier payment reversal", () => {
    /** One bought item, two amounts paid for it, and a reversal of the first that is saved but not marked done. */
    async function reversed() {
      const shop = await openShop();
      await shop.stock();
      const movementId = localId("stock_purchase");
      const bought = await shop.apply(envelope("STOCK_PURCHASE", "inventory_movement", movementId, {
        movementId, clientMovementId: movementId, idempotencyKey: `stock-purchase:${movementId}`, productId: shop.product, quantity: 2, enteredUnit: "piece",
        supplierName: "Acme Traders", invoiceNumber: "INV-1", billAmount: 1000, purchasePaymentStatus: "due", purchasePaidAmount: 0, purchaseDueAmount: 1000,
      }));
      const paid = [];
      for (const amount of [250, 100]) {
        const paymentId = localId("supplier_payment");
        const { serverId } = await shop.apply(envelope("RECORD_SUPPLIER_PAYMENT", "payment", paymentId, { purchaseHistoryId: bought.purchaseHistoryId, paymentId, amount, mode: "upi", reference: null, paidAt: "2026-12-20T10:30:00.000Z" }));
        paid.push({ paymentId, ledgerId: serverId });
      }
      const event = envelope("REVERSE_SUPPLIER_PAYMENT", "payment", paid[0].paymentId, { paymentId: paid[0].paymentId, reason: "Wrong supplier", ownerPin: PIN });
      const first = await shop.apply(event);
      await setRow(shop, event, { status: "processing", resultJson: null, updatedAt: TEN_MINUTES_AGO() });
      const reversals = () => db.financialLedger.findMany({ where: { shopId: shop.id, sourceType: "supplier_payment_reversal" }, select: { sourceId: true } });
      return { shop, event, first, paid, reversals };
    }

    test("one event cannot take back a second one", async () => {
      const { shop, event, paid, reversals } = await reversed();
      for (const paymentId of [paid[1].paymentId, paid[1].ledgerId]) {
        await assertRefused(shop, changed(event, (payload) => { payload.paymentId = paymentId; }));
      }
      assert.deepEqual(await reversals(), [{ sourceId: paid[0].ledgerId }]);
    });

    test("the same one under its server id gets the first answer", async () => {
      const { shop, event, first, paid, reversals } = await reversed();
      const again = await shop.apply(changed(event, (payload) => { payload.paymentId = paid[0].ledgerId; }));
      assert.equal(again.serverId, first.serverId);
      assert.deepEqual(await reversals(), [{ sourceId: paid[0].ledgerId }]);
      assert.equal((await reviewsOf(shop)).length, 0);
    });
  });

  describe("at the same moment, on PostgreSQL", { skip: onSqlite && "needs PostgreSQL: SQLite runs one writer at a time" }, () => {
    test("one event sent twice saves one bill and refuses neither", async () => {
      for (let round = 0; round < 5; round += 1) {
        const shop = await openShop();
        await shop.stock();
        const event = sale(shop);
        const answers = await Promise.all(Array.from({ length: 4 }, () => shop.push(event)));
        const codes = answers.map(({ results }) => results[0].code ?? results[0].status);
        assert.ok(codes.includes("synced"), codes.join());
        assert.ok(codes.every((code) => ["synced", "ALREADY_SYNCED", "SYNC_EVENT_IN_PROGRESS"].includes(code)), codes.join());
        assert.equal(await db.bill.count({ where: { shopId: shop.id } }), 1);
        assert.equal((await reviewsOf(shop)).length, 0);
      }
    });

    test("two contents under one id: one is saved, the other is refused", async () => {
      for (let round = 0; round < 5; round += 1) {
        const shop = await openShop();
        await shop.stock();
        const event = sale(shop);
        const contents = [event, dearer(event)];
        const answers = await Promise.all(contents.map((content) => shop.push(content)));
        const codes = answers.map(({ results }) => results[0].code ?? results[0].status);
        assert.deepEqual([...codes].sort(), [CHANGED, "synced"]);
        const saved = await db.bill.findMany({ where: { shopId: shop.id } });
        assert.deepEqual(saved.map((bill) => bill.grandTotal), [contents[codes.indexOf("synced")].payload.actualAmount]);
        assert.equal(JSON.parse((await rowOf(shop, event)).requestJson).payload.actualAmount, saved[0].grandTotal);
      }
    });

    test("one changed event sent four times at once is reviewed once", async () => {
      const shop = await openShop();
      const event = sale(shop);
      await FIRST_EVENT.synced.arrange(shop, event);
      const before = await everything(shop);
      const answers = await Promise.all(Array.from({ length: 4 }, () => shop.push(dearer(event))));
      assert.deepEqual(answers.map(({ results }) => answer(results[0])), Array(4).fill(REFUSED));
      assert.equal(new Set(answers.map(({ results }) => results[0].result.conflict_id)).size, 1);
      assert.equal((await reviewsOf(shop)).length, 1);
      assert.equal((await audits(shop, "OFFLINE_SYNC_CONFLICT")).length, 1);
      assert.deepEqual(await everything(shop), before);
    });
  });
}
