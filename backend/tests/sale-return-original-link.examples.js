import assert from "node:assert/strict";
import { after, test } from "node:test";
import db from "../src/db.js";
import { confirmBillSchema } from "../src/modules/bills/bills.schema.js";
import { confirmBill } from "../src/modules/bills/bills.service.js";
import { pushOfflineActions } from "../src/modules/sync/sync.service.js";
import { createProduct, createTenant, unique } from "./integration/factories.js";

// A refund linked to a sale must never quietly become a standalone one.
//
// The till queues a linked return as { returnOfBillId, originalBillId } plus the
// return's OWN new id under { localBillId, clientBillId }. The sync handler used
// to turn every failure to find the original into "there is no original", so a
// return pushed beside a sale the server had not accepted yet was posted with no
// link: money out and stock in, with nothing checking what was sold or how much
// of it had already come back.

after(() => db.$disconnect());

const RATE = 50;
const OPENING_STOCK = 10;

async function counter() {
  const tenant = await createTenant(db);
  const product = await createProduct(db, tenant.shop.id, {
    stockBaseQty: OPENING_STOCK, defaultPricePerRateUnit: RATE, costPerRateUnit: 30,
  });
  const user = { userId: tenant.owner.id, role: "owner", shopId: tenant.shop.id, deviceId: "till-1" };
  const shopId = tenant.shop.id;
  const push = async (...events) => (await pushOfflineActions(shopId, events, user)).results;
  return { shopId, product, userId: user.userId, ownerPin: tenant.ownerPin, push };
}

const line = (product, quantity, extra = {}) => ({
  productId: product.id, localProductId: product.id, name: product.name, quantity,
  enteredUnit: "piece", ratePerRateUnit: RATE, gstRate: 0, lineDiscount: 0, ...extra,
});

function saleEvent(product, quantity, extra = {}) {
  const localId = unique("bill_sale");
  return {
    eventId: `event-${localId}`, clientEventId: `event-${localId}`, type: "CREATE_BILL",
    entity_type: "bill", entity_id: localId,
    payload: {
      localBillId: localId, clientBillId: localId, idempotencyKey: `sale:${localId}`,
      billType: "normal_sale", gstMode: "none", items: [line(product, quantity)],
      payments: [{ mode: "cash", amount: RATE * quantity }], ...extra,
    },
  };
}

/** What `createSaleReturnLocalFirst` queues and `buildBackendSyncOperation` sends. */
function returnEvent({ product, ownerPin }, quantity, overrides = {}, item = {}) {
  const localId = unique("bill_return");
  return {
    eventId: `event-${localId}`, clientEventId: `event-${localId}`, type: "SALE_RETURN",
    operation_type: "SALE_RETURN", original_operation_type: "CREATE_SALE_RETURN",
    entity_type: "bill", entity_id: localId,
    payload: {
      localBillId: localId, clientBillId: localId, idempotencyKey: `sale-return:${localId}`,
      returnOfBillId: null, originalBillId: null, refundMode: "cash", gstMode: "none",
      customerId: null, ownerPin, reason: null,
      items: [line(product, quantity, { originalBillItemId: null, damaged: false, ...item })],
      ...overrides,
    },
  };
}

const linkedTo = (id) => ({ returnOfBillId: id, originalBillId: id });

async function books({ shopId, product }) {
  const [returns, refunds, restocks, ledger, audits, stock] = await Promise.all([
    db.bill.findMany({ where: { shopId, billType: "sales_return" }, orderBy: { createdAt: "asc" } }),
    db.payment.count({ where: { shopId, amount: { lt: 0 } } }),
    db.stockLedger.count({ where: { shopId, action: "return" } }),
    db.financialLedger.count({ where: { shopId, sourceType: "sale_return" } }),
    db.auditLog.count({ where: { shopId, action: "SALE_RETURN_CREATED" } }),
    db.product.findUniqueOrThrow({ where: { id: product.id } }),
  ]);
  return { returns, refunds, restocks, ledger, audits, stock: stock.stockBaseQty };
}

async function assertNothingReturned(shop, stock, message) {
  const now = await books(shop);
  assert.deepEqual(
    { returns: now.returns.length, refunds: now.refunds, restocks: now.restocks, ledger: now.ledger, audits: now.audits, stock: now.stock },
    { returns: 0, refunds: 0, restocks: 0, ledger: 0, audits: 0, stock },
    message,
  );
}

function assertWaiting(result, code) {
  assert.deepEqual(
    { status: result.status, code: result.code, retryable: result.result?.retryable },
    { status: "failed", code, retryable: true },
    JSON.stringify(result),
  );
}

async function assertInReview(shop, event, result, code) {
  assert.deepEqual(
    { status: result.status, code: result.code, retryable: result.result?.retryable },
    { status: "conflict", code, retryable: false },
    JSON.stringify(result),
  );
  const row = await db.syncConflict.findFirst({ where: { shopId: shop.shopId, sourceEventId: event.eventId } });
  assert.equal(row?.status, "open", "the refund must be waiting for a person");
  assert.equal(row.reasonCode, code);
}

/** A real query failure, not a stub: the id lookup's own table is out of reach. */
async function withIdMappingsUnreachable(work) {
  await db.$executeRawUnsafe('ALTER TABLE "SyncIdMapping" RENAME TO "SyncIdMappingAway"');
  try {
    return await work();
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE "SyncIdMappingAway" RENAME TO "SyncIdMapping"');
  }
}

test("a return whose sale has not arrived waits, then links once and respects what is left", async () => {
  const shop = await counter();
  const customerId = unique("customer_new");
  // One offline batch: the sale names a customer the server refuses for now, so
  // the sale waits — and the return that reverses it is next in the same batch.
  const sale = saleEvent(shop.product, 3, { customerId, localCustomerId: customerId });
  const refund = returnEvent(shop, 2, linkedTo(sale.entity_id));

  const [saleWaiting, refundWaiting] = await shop.push(sale, refund);
  assertWaiting(saleWaiting, "SYNC_DEPENDENCY_PENDING");
  assertWaiting(refundWaiting, "SYNC_DEPENDENCY_PENDING");
  await assertNothingReturned(shop, OPENING_STOCK, "no refund and no stock change while the sale is missing");
  assert.equal(await db.syncConflict.count({ where: { shopId: shop.shopId } }), 0, "waiting is not a conflict");

  // The customer lands and the till re-sends the very same operations.
  const customer = {
    eventId: `event-${customerId}`, type: "CREATE_CUSTOMER",
    payload: { localCustomerId: customerId, customer: { localId: customerId, name: "Asha", mobile: "9000000777" } },
  };
  const [, saleSynced, refundSynced] = await shop.push(customer, sale, refund);
  assert.equal(saleSynced.status, "synced", JSON.stringify(saleSynced));
  assert.equal(refundSynced.status, "synced", JSON.stringify(refundSynced));

  let now = await books(shop);
  assert.equal(now.returns.length, 1);
  assert.equal(now.returns[0].returnOfBillId, saleSynced.serverBillId, "linked to the sale it reverses");
  assert.equal(now.stock, OPENING_STOCK - 3 + 2);

  // Neither the same event nor the same return under a new event posts again.
  const replays = await shop.push(refund, { ...refund, eventId: `${refund.eventId}-again`, clientEventId: `${refund.eventId}-again` });
  assert.deepEqual(replays.map((row) => row.serverBillId), [now.returns[0].id, now.returns[0].id]);

  // One of three is left, so two more are refused and one is accepted.
  const tooMany = returnEvent(shop, 2, linkedTo(sale.entity_id));
  await assertInReview(shop, tooMany, (await shop.push(tooMany))[0], "RETURN_EXCEEDS_ORIGINAL_SALE");
  const [last] = await shop.push(returnEvent(shop, 1, linkedTo(saleSynced.serverBillId)));
  assert.equal(last.status, "synced", JSON.stringify(last));

  now = await books(shop);
  assert.deepEqual(now.returns.map((row) => row.returnOfBillId), [saleSynced.serverBillId, saleSynced.serverBillId]);
  assert.equal(now.refunds, 2);
  assert.equal(now.stock, OPENING_STOCK, "everything sold came back, and nothing more");
});

for (const key of ["returnOfBillId", "originalBillId", "return_of_bill_id", "original_bill_id"]) {
  test(`${key} alone is a link, not a hint`, async () => {
    const shop = await counter();
    const sale = saleEvent(shop.product, 2);
    const refund = returnEvent(shop, 1, { [key]: sale.entity_id });

    assertWaiting((await shop.push(refund))[0], "SYNC_DEPENDENCY_PENDING");
    await assertNothingReturned(shop, OPENING_STOCK);

    const [saleSynced, refundSynced] = await shop.push(sale, refund);
    assert.equal(refundSynced.status, "synced", JSON.stringify(refundSynced));
    assert.equal((await books(shop)).returns[0].returnOfBillId, saleSynced.serverBillId);
  });
}

test("a database error while finding the sale posts nothing and is retried", async () => {
  const shop = await counter();
  const sale = saleEvent(shop.product, 2);
  const refund = returnEvent(shop, 1, linkedTo(sale.entity_id));
  const [saleSynced] = await shop.push(sale);
  assert.equal(saleSynced.status, "synced", JSON.stringify(saleSynced));

  const [failed] = await withIdMappingsUnreachable(() => shop.push(refund));
  assertWaiting(failed, "SERVER_ERROR");
  await assertNothingReturned(shop, OPENING_STOCK - 2, "a failed lookup must not become a standalone refund");

  const [retried] = await shop.push(refund);
  assert.equal(retried.status, "synced", JSON.stringify(retried));
  const now = await books(shop);
  assert.deepEqual(now.returns.map((row) => row.returnOfBillId), [saleSynced.serverBillId]);
  assert.equal(now.stock, OPENING_STOCK - 1);
});

test("a sale the server definitely does not have sends the refund to review", async () => {
  const shop = await counter();
  const refund = returnEvent(shop, 1, linkedTo("cmissing0000000000000000"));
  await assertInReview(shop, refund, (await shop.push(refund))[0], "NOT_FOUND");
  await assertNothingReturned(shop, OPENING_STOCK);
});

test("a genuine standalone return still posts, once", async () => {
  const shop = await counter();
  // The till always sends the return's own new id as localBillId. The server has
  // never seen that id, and must not wait for it or read it as a missing sale.
  const refund = returnEvent(shop, 2);
  const [first] = await shop.push(refund);
  assert.equal(first.status, "synced", JSON.stringify(first));
  const [again] = await shop.push({ ...refund, eventId: `${refund.eventId}-again`, clientEventId: `${refund.eventId}-again` });
  assert.equal(again.serverBillId, first.serverBillId);

  // An API client that names no bill at all is standalone too.
  const { localBillId, clientBillId, returnOfBillId, originalBillId, ...bare } = returnEvent(shop, 1).payload;
  const [unnamed] = await shop.push({ eventId: unique("event-bare"), type: "SALE_RETURN", payload: bare });
  assert.equal(unnamed.status, "synced", JSON.stringify(unnamed));

  const now = await books(shop);
  assert.deepEqual(now.returns.map((row) => row.returnOfBillId), [null, null]);
  assert.equal(now.stock, OPENING_STOCK + 3);
});

// Shapes no known till sends, in which some bill is named but not as the original
// or as the return itself. Guessing "standalone" loses a link; guessing "linked"
// invents one. A person decides.
const ambiguousShapes = {
  "localBillId with no clientBillId": (sale) => ({ localBillId: sale.localId, clientBillId: undefined }),
  "localBillId that is not this return": (sale) => ({ localBillId: sale.localId }),
  "serverBillId": (sale) => ({ serverBillId: sale.serverId }),
  "billId": (sale) => ({ billId: sale.serverId }),
  "billId the server has not seen": () => ({ billId: unique("bill_unsynced") }),
  "lines that name the original's lines": (sale) => [{}, { originalBillItemId: sale.lineId }],
};
for (const [shape, build] of Object.entries(ambiguousShapes)) {
  test(`ambiguous legacy shape goes to review: ${shape}`, async () => {
    const shop = await counter();
    const sale = saleEvent(shop.product, 2);
    const [saleSynced] = await shop.push(sale);
    assert.equal(saleSynced.status, "synced", JSON.stringify(saleSynced));

    const built = build({ localId: sale.entity_id, serverId: saleSynced.serverBillId, lineId: saleSynced.billItems[0].id });
    const [overrides, item] = Array.isArray(built) ? built : [built, {}];
    const refund = returnEvent(shop, 1, overrides, item);
    await assertInReview(shop, refund, (await shop.push(refund))[0], "SALE_RETURN_ORIGINAL_UNCLEAR");
    await assertNothingReturned(shop, OPENING_STOCK - 2);
  });
}

// A refund that names two sales. Taking the first name it finds posts the money
// and stock against a sale the payload also contradicts, so a person decides.
async function twoSales() {
  const shop = await counter();
  const sales = [saleEvent(shop.product, 1), saleEvent(shop.product, 2)];
  const [a, b] = await shop.push(...sales);
  assert.deepEqual([a.status, b.status], ["synced", "synced"], JSON.stringify([a, b]));
  assert.notEqual(a.serverBillId, b.serverBillId);
  return { shop, a: a.serverBillId, b: b.serverBillId, tillA: sales[0].entity_id, tillB: sales[1].entity_id };
}
const STOCK_AFTER_TWO_SALES = OPENING_STOCK - 3;

async function assertUnclear(shop, link) {
  const refund = returnEvent(shop, 1, link);
  const [first] = await shop.push(refund);
  await assertInReview(shop, refund, first, "SALE_RETURN_ORIGINAL_UNCLEAR");
  assert.match(first.error, /more than one original sale/);
  const [again] = await shop.push(refund);
  assert.equal(again.status, "conflict", "sending it again must not get it past review");
}

for (const [first, second] of [
  ["returnOfBillId", "originalBillId"],
  ["return_of_bill_id", "original_bill_id"],
  ["returnOfBillId", "return_of_bill_id"],
  ["originalBillId", "original_bill_id"],
]) {
  test(`${first} and ${second} naming different sales go to review`, async () => {
    const { shop, a, b, tillA, tillB } = await twoSales();
    await assertUnclear(shop, { [first]: a, [second]: b });
    await assertUnclear(shop, { [first]: b, [second]: a });
    // The same contradiction, spelled with the till's own ids.
    await assertUnclear(shop, { [first]: tillA, [second]: tillB });
    await assertUnclear(shop, { [first]: a, [second]: tillB });
    await assertNothingReturned(shop, STOCK_AFTER_TWO_SALES);
  });
}

test("one contradicting alias among four is enough for review", async () => {
  const { shop, a, b } = await twoSales();
  await assertUnclear(shop, { returnOfBillId: a, return_of_bill_id: a, originalBillId: a, original_bill_id: b });
  await assertNothingReturned(shop, STOCK_AFTER_TWO_SALES);
});

test("a known sale beside one this shop does not have goes to review", async () => {
  const { shop, a } = await twoSales();
  const other = await twoSales();
  for (const unknown of ["cmissing0000000000000000", other.a]) {
    await assertUnclear(shop, { returnOfBillId: a, originalBillId: unknown });
    await assertUnclear(shop, { returnOfBillId: unknown, originalBillId: a });
  }
  await assertNothingReturned(shop, STOCK_AFTER_TWO_SALES);
  await assertNothingReturned(other.shop, STOCK_AFTER_TWO_SALES, "the other shop's sale is untouched");
});

test("one sale named by its till id and its server id posts once", async () => {
  const { shop, b, tillB } = await twoSales();
  const refund = returnEvent(shop, 1, { returnOfBillId: tillB, originalBillId: b, return_of_bill_id: b, original_bill_id: tillB });
  const [posted] = await shop.push(refund);
  assert.equal(posted.status, "synced", JSON.stringify(posted));

  // The return's own id now belongs to a real bill, the return itself. It is
  // still not a sale, so it neither contradicts the link nor posts again.
  assert.deepEqual([refund.payload.localBillId, refund.payload.clientBillId], [refund.entity_id, refund.entity_id]);
  const replays = await shop.push(refund, { ...refund, eventId: `${refund.eventId}-again`, clientEventId: `${refund.eventId}-again` });
  assert.deepEqual(replays.map((row) => row.serverBillId), [posted.serverBillId, posted.serverBillId]);

  const now = await books(shop);
  assert.deepEqual(now.returns.map((row) => row.returnOfBillId), [b]);
  assert.deepEqual({ refunds: now.refunds, restocks: now.restocks, audits: now.audits }, { refunds: 1, restocks: 1, audits: 1 });
  assert.ok(now.ledger > 0, "a posted return does reach the ledger these tests watch");
  assert.equal(now.stock, STOCK_AFTER_TWO_SALES + 1);
});

for (const [good, pending] of [["returnOfBillId", "originalBillId"], ["originalBillId", "returnOfBillId"]]) {
  test(`a good ${good} still waits for a ${pending} that has not synced`, async () => {
    const shop = await counter();
    // The sale is on the server, but the till's own id for it is not known there
    // until the till's CREATE_BILL is delivered.
    const sale = saleEvent(shop.product, 2);
    const { localBillId, ...body } = sale.payload;
    const saved = await confirmBill(shop.shopId, confirmBillSchema.parse(body), { userId: shop.userId, deviceId: "till-1" });
    const refund = returnEvent(shop, 1, { [good]: saved.id, [pending]: localBillId });

    assertWaiting((await shop.push(refund))[0], "SYNC_DEPENDENCY_PENDING");
    await assertNothingReturned(shop, OPENING_STOCK - 2);
    assert.equal(await db.syncConflict.count({ where: { shopId: shop.shopId } }), 0, "waiting is not a conflict");

    const [saleSynced, refundSynced] = await shop.push(sale, refund);
    assert.equal(saleSynced.serverBillId, saved.id, JSON.stringify(saleSynced));
    assert.equal(refundSynced.status, "synced", JSON.stringify(refundSynced));
    await shop.push(refund);
    const now = await books(shop);
    assert.deepEqual(now.returns.map((row) => row.returnOfBillId), [saved.id]);
    assert.equal(now.stock, OPENING_STOCK - 1);
  });
}

test("a pending reference that turns out to be another sale ends in review", async () => {
  const { shop, a } = await twoSales();
  const late = saleEvent(shop.product, 1);
  const refund = returnEvent(shop, 1, { returnOfBillId: a, originalBillId: late.entity_id });
  assertWaiting((await shop.push(refund))[0], "SYNC_DEPENDENCY_PENDING");

  const [lateSynced, refused] = await shop.push(late, refund);
  assert.equal(lateSynced.status, "synced", JSON.stringify(lateSynced));
  await assertInReview(shop, refund, refused, "SALE_RETURN_ORIGINAL_UNCLEAR");
  await assertNothingReturned(shop, STOCK_AFTER_TWO_SALES - 1);
});

test("two sales that already conflict do not wait for a third", async () => {
  const { shop, a, b } = await twoSales();
  const pending = unique("bill_unsynced");
  await assertUnclear(shop, { returnOfBillId: pending, return_of_bill_id: a, originalBillId: b });
  await assertUnclear(shop, { returnOfBillId: a, return_of_bill_id: b, originalBillId: pending });
  await assertNothingReturned(shop, STOCK_AFTER_TWO_SALES);
});

test("a database error on one reference is retried, even beside a good one", async () => {
  const { shop, b, tillB } = await twoSales();
  // The server id is found without the mapping table; only the till id needs it.
  const refund = returnEvent(shop, 1, { returnOfBillId: b, originalBillId: tillB });
  const [failed] = await withIdMappingsUnreachable(() => shop.push(refund));
  assertWaiting(failed, "SERVER_ERROR");
  await assertNothingReturned(shop, STOCK_AFTER_TWO_SALES);

  const [retried] = await shop.push(refund);
  assert.equal(retried.status, "synced", JSON.stringify(retried));
  assert.deepEqual((await books(shop)).returns.map((row) => row.returnOfBillId), [b]);
});
