import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { assertSuccess, createIntegrationContext, resetDatabase, TEST_DATABASE_URL } from "./setup.js";
import { activateDeviceViaApi, createTenant, login, productPayload, unique } from "./factories.js";
import { isSqliteTestDatabaseUrl } from "../../scripts/test-db-utils.js";

// One bill can reach the server twice under two event ids, or once over the counter's own
// connection and once through the queue. It is then recognised by its own key, or by its till
// and its client id. Nothing used to look further: a sale of ₹1,500 under the key of a saved
// one of ₹1,000 was answered "saved", with the bill of ₹1,000.
//
// Two things must hold together, whichever way each copy came. A key used for something else is
// refused, and what it was used for first is not touched. An honest copy, which is built by
// other code each time, still gets the first bill: refusing one would strand a real sale.
//
// Every test goes through the routes the till uses.

const ctx = await createIntegrationContext();

if (ctx.skip) {
  test("bill key tests skipped", { skip: ctx.reason }, () => {});
} else {
  const db = ctx.db;
  const onSqlite = isSqliteTestDatabaseUrl(TEST_DATABASE_URL);

  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(db));

  const REUSED = "BILL_KEY_REUSED";
  const NOT_COMPARED = "BILL_COPY_NOT_COMPARED";
  const PIN = "1234";
  const localId = (kind) => `${kind}_${unique("local")}`;
  const ORDERS = [["sync", "sync"], ["online", "sync"], ["sync", "online"], ["online", "online"]];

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

  const oneEach = [{ name: "Rice", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 500 }];
  /** A return of one, with a client id and key that the caller picks. */
  const sendReturn = (way, shop, identity) => {
    const body = { refundMode: "cash", reason: "Not needed", customerName: "Meena", ...identity };
    if (way === "online") return online(shop, { ...body, items: oneEach.map((line) => ({ ...line, productId: shop.product.server })) }, "returns");
    const event = envelope("SALE_RETURN", "bill", identity.clientBillId, { ...body, localBillId: identity.clientBillId, ownerPin: PIN, items: oneEach.map((line) => ({ ...line, productId: shop.product.local })) });
    return pushed(shop, { ...event, device_id: shop.deviceId });
  };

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
    assert.deepEqual(again.idMappings.bills ?? {}, {}, "it ties no id to the bill");
    const review = await db.syncConflict.findFirstOrThrow({ where: { shopId: shop.id, sourceEventId: again.event.eventId } });
    assert.deepEqual([review.status, review.reasonCode], ["open", REUSED]);
    return review;
  }

  const begin = async (way, change, options) => {
    const shop = await openShop();
    const form = sale(shop, change);
    const first = await send(way, shop, form, options);
    assert.ok(first.saved, JSON.stringify(first.answer ?? first.result));
    return { shop, form, first: { ...first, state: await everything(shop) } };
  };

  for (const [one, two] of ORDERS) {
    describe(`${one}, then ${two}`, () => {
      test("the same bill gets the first one back", async () => {
        const { shop, form, first } = await begin(one);
        const mappings = await assertFirstBill(shop, first, await send(two, shop, form));
        assert.ok(mappings.filter((row) => row.entityType === "bill").every((row) => row.serverId === first.billId));
      });

      test("every honest difference still gets the first one back", async () => {
        const { shop, form, first } = await begin(one, (bill) => {
          bill.items.push({ product: undefined, name: "Carry bag", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 10, lineDiscount: 0, gstRate: 0 });
          bill.payments[0].amount = 500;
          bill.payments.splice(1, 0, { mode: "upi", amount: 210, upiReference: "UTR123456" });
          Object.assign(bill, { actualAmount: 1010, buyerPaidAmount: 710 });
        });
        const primary = (await db.bill.findUniqueOrThrow({ where: { id: first.billId } })).locationId;
        const copies = {
          "the UPI reference left out": (bill) => { delete bill.payments[1].upiReference; },
          "the branch named, which the server had filled in": (bill) => { bill.locationId = primary; },
          "a mobile number added from the customer": (bill) => { bill.customerMobile = "9876543210"; },
          "the customer's name of today": (bill) => { bill.customerName = "Meena Devi"; },
          "defaults left out": (bill) => { for (const key of ["billType", "gstMode", "roundOff", "discount", "waivedAmount", "actualAmount", "buyerPaidAmount"]) delete bill[key]; delete bill.items[0].lineDiscount; },
          "a rounding tail below one paisa": (bill) => { bill.payments[0].amount = 500.000000000001; bill.actualAmount = 1009.999999999999; },
          "its words about the sale": (bill) => { bill.reason = "Sent again"; bill.items[0].note = "no bag"; },
          "lines and money in another order": (bill) => { bill.items.reverse(); bill.payments.reverse(); },
        };
        for (const [name, change] of Object.entries(copies)) {
          const again = await send(two, shop, altered(form, change, shop));
          assert.deepEqual([name, again.saved, again.billId], [name, true, first.billId], JSON.stringify(again.answer ?? again.result));
        }
        await assertFirstBill(shop, first, await send(two, shop, form));
      });

      test("what was accepted counts, not today's prices, tax, names or deletions", async () => {
        const { shop, form, first } = await begin(one);
        await db.product.update({ where: { id: shop.product.server }, data: { name: "Basmati", defaultPricePerRateUnit: 650, minPricePerRateUnit: 12, gstRate: 18, hsn: "1006", deletedAt: new Date() } });
        await db.customer.update({ where: { id: shop.customer.server }, data: { name: "Meena Devi", mobile: "9876543210", deletedAt: new Date() } });
        await db.storeLocation.updateMany({ where: { shopId: shop.id }, data: { isPrimary: false } });
        await db.storeLocation.create({ data: { shopId: shop.id, name: "New main branch", code: unique("B"), isPrimary: true } });
        await assertFirstBill(shop, { ...first, state: await everything(shop) }, await send(two, shop, form));
      });

      test("a cancelled bill, and a deleted one, are still that bill", async () => {
        for (const data of [{ status: "cancelled", cancelledAt: new Date(), cancelledReason: "Wrong item" }, { status: "cancelled", deletedAt: new Date() }]) {
          await resetDatabase(db);
          const { shop, form, first } = await begin(one);
          await db.bill.update({ where: { id: first.billId }, data });
          await assertFirstBill(shop, { ...first, state: await everything(shop) }, await send(two, shop, form));
        }
      });

      test("a changed bill is refused, whatever changed", async () => {
        const { shop, form, first } = await begin(one);
        const branch = await db.storeLocation.create({ data: { shopId: shop.id, name: "Second branch", code: unique("B") } });
        const line = (change) => (bill, { ...rest }) => change(bill.items[0], bill, rest);
        const changes = {
          "the amount": dearer,
          "the price, by one paisa": line((item, bill) => { item.ratePerRateUnit = 500.01; bill.payments[1].amount = 300.02; }),
          "how many, for the same money": line((item) => { item.quantity = 1; item.ratePerRateUnit = 1000; }),
          "the unit": line((item) => { item.enteredUnit = "dozen"; }),
          "the item": line((item, bill, { other }) => { item.product = other; }),
          "an item of its own for one from the shelf": line((item) => { item.product = undefined; }),
          "one more item": (bill) => { bill.items.push({ ...bill.items[0], lineDiscount: 500 }); bill.reason = "Free item"; },
          "an item's discount": line((item) => { item.lineDiscount = 1; }),
          "an item's GST": line((item) => { item.gstRate = 5; }),
          "how GST is charged": (bill) => { bill.gstMode = "exclusive"; },
          "the bill's discount": (bill) => { bill.discount = 100; bill.payments[1].amount = 200; bill.reason = "Old customer"; },
          "an amount let go": (bill) => { bill.waivedAmount = 300; bill.payments.pop(); },
          "the split of the same money": (bill) => { bill.payments = [{ mode: "cash", amount: 350 }, { mode: "upi", amount: 350 }, { mode: "credit", amount: 300 }]; },
          "how it was paid": (bill) => { bill.payments[0].mode = "upi"; },
          "udhar that was paid": (bill) => { bill.payments = [{ mode: "cash", amount: 1000 }]; bill.buyerPaidAmount = 1000; },
          "the customer": (bill, { neighbour }) => { bill.customer = neighbour; },
          "a sale into an estimate": (bill) => { bill.billType = "estimate"; },
          "the branch": (bill) => { bill.locationId = branch.id; },
        };
        const got = {};
        for (const [name, change] of Object.entries(changes)) {
          const again = await send(two, shop, altered(form, change, shop));
          got[name] = again.saved ? "answered as saved" : again.code;
        }
        assert.deepEqual(got, Object.fromEntries(Object.keys(changes).map((name) => [name, REUSED])));
        await assertRefused(shop, first.state, await send(two, shop, altered(form, dearer)));
        const again = await send(two, shop, form);
        assert.deepEqual([again.saved, again.billId], [true, first.billId], "and the bill itself is still found");
      });

      test("the review says what changed and shows the saved bill", { skip: two !== "sync" && "an answer at the counter leaves no review" }, async () => {
        const { shop, form, first } = await begin(one);
        const review = await assertRefused(shop, first.state, await send(two, shop, altered(form, dearer)));
        const saved = JSON.parse(review.serverSnapshotJson);
        assert.deepEqual([saved.id, saved.grandTotal, saved.changed_fields], [first.billId, 1000, ["actualAmount", "buyerPaidAmount", "items", "payments"]]);
        assert.equal(JSON.parse(review.localSnapshotJson).payload.actualAmount, 1500);
        const listed = assertSuccess(await ctx.get("/api/sync/conflicts", shop.options));
        assert.ok((listed.conflicts ?? listed).some((row) => row.id === review.id), "the owner's list shows it");
      });

      test("a sale is not answered with a return, nor a return with a sale", async () => {
        const shop = await openShop();
        const identity = { clientBillId: localId("bill"), idempotencyKey: unique("key") };
        const sameKey = (form) => Object.assign(form, { clientBillId: `bill-${unique("open")}` });

        const returned = await sendReturn(one, shop, identity);
        assert.ok(returned.saved, JSON.stringify(returned.answer ?? returned.result));
        let before = await everything(shop);
        const asSale = sameKey(sale(shop));
        const body = { ...counterBody(asSale), idempotencyKey: identity.idempotencyKey };
        const event = queued(shop, asSale);
        event.idempotency_key = event.payload.idempotencyKey = event.payload.idempotency_key = identity.idempotencyKey;
        await assertRefused(shop, before, two === "online" ? await online(shop, body) : await pushed(shop, event));

        const form = sale(shop);
        assert.ok((await send(one, shop, form)).saved);
        before = await everything(shop);
        const { idempotencyKey } = before.bills.find((bill) => bill.clientBillId === form.clientBillId);
        await assertRefused(shop, before, await sendReturn(two, shop, { clientBillId: localId("bill"), idempotencyKey }));
        await assertRefused(shop, before, await sendReturn(two, shop, { clientBillId: form.clientBillId, idempotencyKey: unique("key") }));
      });

      test("no unrelated local id is tied to the bill", async () => {
        const { shop, form, first } = await begin(one);
        const neighbour = await send("sync", shop, sale(shop));
        const theirs = neighbour.event.payload.localBillId;
        let before = await everything(shop);

        // It has the key of this sale and names another client id, so it may be another sale.
        const { idempotencyKey } = before.bills.find((bill) => bill.id === first.billId);
        const stranger = altered(form, (bill) => { bill.clientBillId = `bill-${unique("open")}`; });
        const event = queued(shop, stranger);
        event.idempotency_key = event.payload.idempotencyKey = event.payload.idempotency_key = idempotencyKey;
        await assertRefused(shop, before, two === "online" ? await online(shop, { ...counterBody(stranger), idempotencyKey }) : await pushed(shop, event));

        // It names this sale and, in the same breath, the neighbour's.
        await assertRefused(shop, before, two === "online" ? await online(shop, { ...counterBody(form), localBillId: theirs }) : await send("sync", shop, form, { localBillId: theirs }));
        assert.deepEqual(await mappedIds(shop, neighbour.billId), [theirs]);

        // A queued copy of a bill that already has a local id does not give it a second one.
        before = await mappedIds(shop, first.billId);
        const again = await send(two, shop, form);
        assert.deepEqual([again.saved, again.billId], [true, first.billId]);
        const mapped = await mappedIds(shop, first.billId);
        if (two === "online") assert.deepEqual(mapped, before);
        else {
          const own = one === "sync" ? first.event.payload.localBillId : again.event.payload.localBillId;
          assert.deepEqual(mapped, [own], "the first local id the till gave it");
          assert.deepEqual([again.result.result.localBillId, again.result.result.clientBillId], [own, form.clientBillId]);
          assert.deepEqual(again.idMappings.bills, { [own]: first.billId });
          const third = await send("sync", shop, form);
          assert.deepEqual([third.billId, third.result.result.localBillId], [first.billId, own]);
          assert.equal(third.result.result.udharLedgerEntry.localLedgerEntryId, undefined, "nor its udhar row");
          assert.deepEqual(await mappedIds(shop, first.billId), [own]);
        }
      });
    });
  }

  describe("a queued copy", () => {
    test("with the server's ids swapped in, and one from a restored backup", async () => {
      const { shop, form, first } = await begin("sync");
      const swapped = queued(shop, form, { ids: "server" });
      Object.assign(swapped, { entity_id: first.billId, retry_count: 4 });
      Object.assign(swapped.payload, { localBillId: first.billId, local_bill_id: first.billId, clientBillId: first.billId, client_bill_id: first.billId });
      const restored = queued(shop, form, { localBillId: first.event.payload.localBillId });
      Object.assign(restored, { device_id: "restored-till", deviceId: "restored-till" });
      for (const event of [swapped, restored]) await assertFirstBill(shop, first, await pushed(shop, event));
      assert.deepEqual(await mappedIds(shop, first.billId), [first.event.payload.localBillId]);
    });

    test("shaped by another version of the app", async () => {
      const { shop, form, first } = await begin("sync");
      const older = queued(shop, form);
      older.payload.payments.push({ mode: "credit", amount: 300 });
      for (const key of ["creditAmount", "tenderPayments", "paymentBreakdown", "creditPayments", "paymentStatus", "dueAmount"]) delete older.payload[key];
      const nested = queued(shop, form);
      nested.payload = { bill: nested.payload };
      for (const event of [older, nested]) await assertFirstBill(shop, first, await pushed(shop, event));
    });

    test("without the PIN and reason it was approved with", async () => {
      const shop = await openShop();
      const form = sale(shop, (bill) => { bill.discount = 400; bill.payments = [{ mode: "cash", amount: 600 }]; Object.assign(bill, { actualAmount: 600, buyerPaidAmount: 600 }); });
      const approved = queued(shop, form);
      Object.assign(approved.payload, { ownerPin: PIN, reason: "Old customer" });
      const first = await pushed(shop, approved);
      assert.ok(first.saved, JSON.stringify(first.result));
      await assertFirstBill(shop, { ...first, state: await everything(shop) }, await pushed(shop, queued(shop, form)));
    });

    test("after its first request was cleaned up", async () => {
      const { shop, form, first } = await begin("sync");
      await db.offlineSyncEvent.deleteMany({ where: { shopId: shop.id } });
      await assertFirstBill(shop, first, await send("sync", shop, form));
      await assertRefused(shop, await everything(shop), await send("sync", shop, altered(form, dearer)));
    });

    test("can be followed by a cancel in the same push", async () => {
      const { shop, form, first } = await begin("online");
      const copy = queued(shop, form);
      const cancel = envelope("CANCEL_BILL", "bill", copy.entity_id, { localBillId: copy.payload.localBillId, reason: "Wrong item", ownerPin: PIN });
      const { results } = await shop.push(copy, cancel);
      assert.deepEqual(results.map((result) => [result.status, result.serverId]), [["synced", first.billId], ["synced", first.billId]], JSON.stringify(results));
      assert.equal((await db.bill.findUniqueOrThrow({ where: { id: first.billId } })).status, "cancelled");
    });

    test("found among the recent events must be the same bill too", async () => {
      const shop = await openShop();
      const localBillId = localId("bill");
      const form = sale(shop);
      const first = await send("sync", shop, form, { localBillId });
      const state = await everything(shop);
      // Neither a key nor a device: only the search through recent events can find it.
      const bare = (change) => {
        const event = queued(shop, altered(form, change), { localBillId });
        for (const owner of [event, event.payload]) for (const key of ["idempotencyKey", "idempotency_key", "device_id"]) delete owner[key];
        Object.assign(event.payload, { clientBillId: localBillId, client_bill_id: localBillId });
        return event;
      };
      await assertFirstBill(shop, { ...first, state }, await pushed(shop, bare(() => {})));
      await assertRefused(shop, await everything(shop), await pushed(shop, bare(dearer)));
    });
  });

  describe("what the server adds to a bill, or leaves out", () => {
    const paid = (amount) => (bill) => { bill.payments = [{ mode: "cash", amount }]; Object.assign(bill, { actualAmount: amount, buyerPaidAmount: amount }); };

    test("a rounded total, tax on top and a discount above the line", async () => {
      const cases = {
        "rounded to the rupee": (bill) => { bill.items[0].ratePerRateUnit = 500.2; bill.roundOff = true; paid(1000)(bill); },
        "GST on top": (bill) => { bill.gstMode = "exclusive"; bill.items[0].gstRate = 18; paid(1180)(bill); },
        "a line discount cut to the line": (bill) => { bill.items.push({ ...bill.items[0], lineDiscount: 1200 }); paid(1000)(bill); Object.assign(bill, { reason: "Free item", ownerPin: PIN }); },
        "an amount let go": (bill) => { paid(990)(bill); Object.assign(bill, { waivedAmount: 10, actualAmount: 1000 }); },
      };
      for (const [name, change] of Object.entries(cases)) {
        for (const [one, two] of ORDERS) {
          await resetDatabase(db);
          const { shop, form, first } = await begin(one, change);
          const again = await send(two, shop, form);
          assert.deepEqual([name, one, two, again.saved, again.billId], [name, one, two, true, first.billId], JSON.stringify(again.answer ?? again.result));
        }
      }
    });

    test("options priced by the shop's menu, and another option", async () => {
      for (const [one, two] of ORDERS) {
        await resetDatabase(db);
        const shop = await openShop();
        const group = await db.menuAddonGroup.create({ data: { shopId: shop.id, name: "Cheese", minSelect: 1, maxSelect: 1 } });
        const [cheese, more] = await Promise.all([20.3, 20.1].map((priceDelta) => db.menuAddonOption.create({ data: { shopId: shop.id, groupId: group.id, name: `Cheese ${priceDelta}`, priceDelta } })));
        await db.productAddonGroup.create({ data: { shopId: shop.id, productId: shop.product.server, groupId: group.id } });
        // The till's copy of the menu is a little old, which the rounding hides.
        const form = sale(shop, (bill) => {
          Object.assign(bill.items[0], { quantity: 1, ratePerRateUnit: 520.4, addons: [{ optionId: cheese.id, quantity: 1 }] });
          bill.roundOff = true;
          paid(520)(bill);
        });
        const first = await send(one, shop, form);
        assert.ok(first.saved, JSON.stringify(first.answer ?? first.result));
        assert.equal((await db.billItem.findFirstOrThrow({ where: { billId: first.billId } })).ratePerRateUnit, 520.3);
        await assertFirstBill(shop, { ...first, state: await everything(shop) }, await send(two, shop, form));
        await assertRefused(shop, await everything(shop), await send(two, shop, altered(form, (bill) => { bill.items[0].addons[0].optionId = more.id; })));
      }
    });

    test("loyalty points taken off, and another number of points", async () => {
      const shop = await openShop();
      await db.loyaltyProgram.create({ data: { shopId: shop.id, active: true, redemptionPaisePerPoint: 100, minimumRedeemPoints: 1 } });
      await db.loyaltyAccount.create({ data: { shopId: shop.id, customerId: shop.customer.server, pointsBalance: 500 } });
      const form = sale(shop, (bill) => { bill.loyaltyPointsToRedeem = 50; bill.reason = "Points"; paid(950)(bill); });
      const first = await send("online", shop, form);
      assert.ok(first.saved, JSON.stringify(first.answer));
      const state = await everything(shop);
      await assertFirstBill(shop, { ...first, state }, await send("online", shop, form));
      await assertRefused(shop, state, await send("online", shop, altered(form, (bill) => { bill.loyaltyPointsToRedeem = 60; })));
      // The queue cannot carry points. The cashier took them off and charged the full price.
      await assertRefused(shop, state, await send("sync", shop, altered(form, (bill) => { delete bill.loyaltyPointsToRedeem; paid(1000)(bill); })));
    });

    test("one gift card used twice, and another card", async () => {
      const shop = await openShop();
      const issue = async () => assertSuccess(await ctx.post("/api/gift-cards", { amount: 1000 }, { ...shop.options, ownerPin: PIN }), 201).code;
      const [card, otherCard] = [await issue(), await issue()];
      const by = (...codes) => (bill) => Object.assign(bill, { payments: codes.map((giftCardCode) => ({ mode: "gift_card", amount: 500, giftCardCode })), buyerPaidAmount: 1000 });
      const form = sale(shop, by(card, card));
      const first = await send("online", shop, form);
      assert.ok(first.saved, JSON.stringify(first.answer));
      const state = await everything(shop);
      await assertFirstBill(shop, { ...first, state }, await send("online", shop, form));
      await assertRefused(shop, state, await send("online", shop, altered(form, by(card, otherCard))));
      await assertRefused(shop, state, await send("online", shop, altered(form, by(otherCard, otherCard))));
    });

    test("a coupon, and the coupon taken off before it goes through the queue", async () => {
      const shop = await openShop();
      const offer = await db.offer.create({ data: { shopId: shop.id, title: "Ten off", code: "TEN", type: "flat", value: 10 } });
      const form = sale(shop, (bill) => { Object.assign(bill, { offerId: offer.id, offerCode: "TEN", offerDiscount: 10, discount: 10 }); paid(990)(bill); });
      const first = await send("online", shop, form);
      assert.ok(first.saved, JSON.stringify(first.answer));
      await db.offer.update({ where: { id: offer.id }, data: { active: false } });
      const state = await everything(shop);
      await assertFirstBill(shop, { ...first, state }, await send("online", shop, form));
      await assertRefused(shop, state, await send("sync", shop, altered(form, (bill) => { bill.discount = 0; paid(1000)(bill); })));
    });

    test("a pack it filled in, another pack, and another serial number", async () => {
      const shop = await openShop();
      const packs = {};
      for (const [unitCode, isDefault] of [["packet", true], ["carton", false]]) {
        packs[unitCode] = await db.productSellingUnit.create({ data: { shopId: shop.id, productId: shop.product.server, name: unitCode, unitType: "pack", unitCode, conversionToBase: 1, defaultPrice: 500, isDefault } });
      }
      const form = sale(shop, paid(1000));
      const first = await send("online", shop, form);
      const state = await everything(shop);
      const pack = ({ id, unitCode }) => (bill) => Object.assign(bill.items[0], { sellingUnitId: id, sellingUnitCode: unitCode });
      for (const way of ["online", "sync"]) {
        const again = await send(way, shop, altered(form, pack(packs.packet)));
        assert.deepEqual([again.saved, again.billId], [true, first.billId], JSON.stringify(again.answer ?? again.result));
      }
      await assertRefused(shop, { ...state, mappings: (await everything(shop)).mappings }, await send("online", shop, altered(form, pack(packs.carton))));

      const units = await Promise.all(["111111111111111", "222222222222222"].map((imei) => db.productUnit.create({ data: { shopId: shop.id, productId: shop.product.server, productName: "Rice", imei } })));
      const phone = sale(shop, (bill) => { Object.assign(bill.items[0], { quantity: 1, trackedUnitId: units[0].id }); paid(500)(bill); });
      const sold = await send("online", shop, phone);
      assert.ok(sold.saved, JSON.stringify(sold.answer));
      const again = await send("online", shop, phone);
      assert.deepEqual([again.saved, again.billId], [true, sold.billId], JSON.stringify(again.answer));
      assert.equal((await send("sync", shop, phone)).billId, sold.billId, "the queue does not carry the number");
      await assertRefused(shop, await everything(shop), await send("online", shop, altered(phone, (bill) => { bill.items[0].trackedUnitId = units[1].id; })));
    });
  });

  test("what cannot be compared is answered as before, and recorded", async () => {
    const { shop, form, first } = await begin("sync");
    // The server no longer knows which customer this local id names.
    await db.syncIdMapping.deleteMany({ where: { shopId: shop.id, localId: shop.customer.local } });
    const again = await send("sync", shop, form);
    assert.deepEqual([again.saved, again.billId], [true, first.billId], JSON.stringify(again.result));
    const [record, ...more] = await audits(shop, NOT_COMPARED);
    assert.equal(more.length, 0);
    assert.deepEqual([record.entityType, record.entityId], ["Bill", first.billId]);
    assert.deepEqual(JSON.parse(record.metadataJson), { eventId: again.event.eventId, reason: "id_not_known", fields: ["customerId"], comparisonVersion: 1 });
    const { mappings: _, ...before } = await everything(shop);
    assert.equal((await send("sync", shop, altered(form, dearer))).code, REUSED, "and a real change is still seen");
    const { mappings: __, ...now } = await everything(shop);
    assert.deepEqual(now, before);
  });

  describe("controls", () => {
    test("two shops may use one key", async () => {
      const [mine, theirs] = [await openShop(), await openShop()];
      const key = { clientBillId: `bill-${unique("open")}`, idempotencyKey: unique("key") };
      const first = await online(mine, { ...counterBody(sale(mine)), ...key });
      const second = await online(theirs, { ...counterBody(sale(theirs, dearer)), ...key });
      assert.deepEqual([first.saved, second.saved], [true, true], JSON.stringify(second.answer));
      const event = queued(mine, sale(mine, dearer));
      Object.assign(event.payload, key);
      const state = await everything(theirs);
      assert.equal((await pushed(mine, event)).code, REUSED);
      assert.deepEqual(await everything(theirs), state);
    });

    test("two tills may use one client id, for the same sale or another", async () => {
      for (const change of [() => {}, dearer]) {
        await resetDatabase(db);
        const shop = await openShop();
        const second = await openTill(shop.tenant, shop);
        const form = sale(shop);
        const mine = await send("sync", shop, form);
        const theirs = await send("sync", second, altered(form, change));
        assert.deepEqual([mine.saved, theirs.saved], [true, true], JSON.stringify(theirs.result));
        assert.notEqual(mine.billId, theirs.billId, "the second till's sale is saved as its own");
        assert.equal(await db.bill.count({ where: { shopId: shop.id } }), 2);
        for (const [till, copy, { billId }] of [[shop, form, mine], [second, altered(form, change), theirs]]) {
          assert.equal((await send("sync", till, copy)).billId, billId, "and each till still gets its own back");
          assert.equal((await send("online", till, copy)).billId, billId);
        }
      }
    });
  });

  // Returns are recognised by the same keys. A changed one is not refused yet: see
  // 08-bill-new-event.md in the notes of this review.
  test("a return sent again with other content is refused", { todo: "only sales are compared so far" }, async () => {
    const shop = await openShop();
    const identity = { clientBillId: localId("bill"), idempotencyKey: unique("key") };
    assert.ok((await sendReturn("sync", shop, identity)).saved);
    const before = await everything(shop);
    const again = envelope("SALE_RETURN", "bill", identity.clientBillId, { ...identity, localBillId: identity.clientBillId, refundMode: "cash", reason: "Not needed", ownerPin: PIN, items: [{ ...oneEach[0], quantity: 2, productId: shop.product.local }] });
    await assertRefused(shop, before, await pushed(shop, again));
  });

  describe("at the same moment, on PostgreSQL", { skip: onSqlite && "needs PostgreSQL: SQLite runs one writer at a time" }, () => {
    const pairs = [["sync", "sync"], ["online", "sync"], ["online", "online"]];
    for (const ways of pairs) {
      test(`one bill, ${ways.join(" and ")}: one is saved and both get it`, async () => {
        const shop = await openShop();
        for (let round = 1; round <= 5; round += 1) {
          const form = sale(shop);
          const answers = await Promise.all([...ways, ...ways].map((way) => send(way, shop, form)));
          const saved = await db.bill.findMany({ where: { shopId: shop.id, clientBillId: form.clientBillId } });
          assert.equal(saved.length, 1);
          assert.deepEqual(answers.map((copy) => [copy.saved, copy.billId]), answers.map(() => [true, saved[0].id]), JSON.stringify(answers.map((copy) => copy.code)));
          assert.equal((await reviewsOf(shop)).length, 0);
          assert.equal((await db.product.findUniqueOrThrow({ where: { id: shop.product.server } })).stockBaseQty, 50 - 2 * round);
        }
      });

      test(`two bills with one key, ${ways.join(" and ")}: one is saved, the other refused`, async () => {
        const shop = await openShop();
        for (let round = 1; round <= 5; round += 1) {
          const forms = [sale(shop)];
          forms.push(altered(forms[0], dearer));
          const answers = await Promise.all(ways.map((way, index) => send(way, shop, forms[index])));
          assert.deepEqual(answers.map((copy) => copy.code).sort(), [REUSED, null], JSON.stringify(answers.map((copy) => copy.answer ?? copy.result)));
          const saved = await db.bill.findMany({ where: { shopId: shop.id, clientBillId: forms[0].clientBillId } });
          assert.deepEqual(saved.map((bill) => [bill.id, bill.grandTotal]), answers.flatMap((copy, index) => (copy.saved ? [[copy.billId, forms[index].actualAmount]] : [])));
        }
      });
    }

    test("a sale and a return with one key: one is saved, the other refused", async () => {
      const shop = await openShop();
      for (let round = 1; round <= 5; round += 1) {
        const key = { clientBillId: localId("bill"), idempotencyKey: unique("key") };
        const answers = await Promise.all([online(shop, { ...counterBody(sale(shop)), ...key }), sendReturn("sync", shop, key)]);
        assert.deepEqual(answers.map((copy) => copy.code).sort(), [REUSED, null], JSON.stringify(answers.map((copy) => copy.answer ?? copy.result)));
        assert.equal(await db.bill.count({ where: { shopId: shop.id, idempotencyKey: key.idempotencyKey } }), 1);
      }
    });
  });
}
