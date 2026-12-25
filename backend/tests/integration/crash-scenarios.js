/**
 * What a shop is left with when the server dies part-way through a till's push.
 *
 * A pushed sale is not one commit. The event is claimed, the bill is written, the
 * till's id is mapped to the server's, and the event is marked synced, each in a
 * commit of its own. Every case here kills a real server process at one of those
 * boundaries, starts another, sends the till's queue again, and compares the shop
 * with one whose push was never interrupted.
 *
 * The till is simulated at the API: a queue of events in the shape the till sends,
 * settled by the same rule (success settles, a retryable failure stays queued,
 * anything else is parked for a person). No browser runs.
 *
 * This is a baseline. It fixes nothing. Divergences already understood are listed
 * in KNOWN_DIVERGENCES and asserted in full by `todo` tests, so they are reported
 * without failing the suite. Any other divergence fails it.
 */
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { resetDatabase } from "./setup.js";
import { createCustomer, createProduct, createTenant } from "./factories.js";
import {
  barriersSupported,
  closeCrashTools,
  crashAtBarrier,
  crashWhileAnswering,
  killServer,
  sqlText,
  startServer,
  until,
} from "./crash-server.js";
import db from "../../src/db.js";
import {
  isKnownPrismaRuntimeUnavailable,
  shouldGracefullySkipPrismaRuntime,
} from "../../scripts/test-db-utils.js";

const OPENING_STOCK = 20;
const PRICE = 200;
const COST = 120;
const OWNER_PIN = "1234";
// sync.service.js: SYNC_PROCESSING_STALE_MS. A claim younger than this is refused.
const CLAIM_TIMEOUT_MS = 2 * 60 * 1000;
// Reserved for documentation, and refused by the webhook sender before any network
// use. Delivery rows are staged and attempted without a request leaving this Mac.
const REFUSED_WEBHOOK_URL = "https://192.0.2.1/crash-baseline";

const SQLITE_SKIP = "SQLite has one writer and no lock another process can wait on at a chosen step, so the server cannot be stopped here; run it on PostgreSQL";

// ── Known divergences ────────────────────────────────────────────────────────

/**
 * Remove an entry once its fix lands; the strict test then covers that check again.
 */
const KNOWN_DIVERGENCES = [
  {
    check: "refund link",
    finding: "review task 01: a refund queued beside its sale posts without a link to it",
    applies: ({ scenario, boundary, resend }) => scenario.id === "queued-return"
      && resend.id === "same" && boundary.event === "sale"
      && boundary.durable.claimed && !boundary.durable.mapped,
  },
  {
    check: "event status",
    finding: "the interrupted event id stays 'processing' for good when its work is re-sent under a new id",
    applies: ({ boundary, resend }) => resend.id === "new"
      && boundary.durable.claimed && !boundary.durable.settled,
  },
];

// ── Boundaries ───────────────────────────────────────────────────────────────

// Each `at` names the write or commit the server was about to make, or had just
// made, as of commit f013499b. The barriers match on data, not on these lines, so
// they keep working when the lines move.
const SYNC = "sync.service.js";
const BILLS = "bills.service.js";

/** Commits made once for each event, in the order the server makes them. */
function eventBoundaries(event, { firstSale = false } = {}) {
  const isReturn = event === "return";
  const eventType = isReturn ? "SALE_RETURN" : "CREATE_BILL";
  const billType = isReturn ? "sales_return" : "normal_sale";
  const inShop = (shop) => `NEW."shopId" = ${sqlText(shop.id)}`;
  const thisBill = (shop) => `${inShop(shop)} AND NEW."billType" = ${sqlText(billType)}`;
  const nothing = { claimed: false, billed: false, mapped: false, settled: false, audited: false };
  const claimed = { ...nothing, claimed: true };
  const billed = { ...claimed, billed: true };
  const mapped = { ...billed, mapped: true };

  return [
    {
      id: "before-claim", name: "before the event is claimed", at: `${SYNC}:3774`, durable: nothing,
      barrier: (shop) => ({ table: "OfflineSyncEvent", operation: "INSERT", when: `${inShop(shop)} AND NEW."type" = ${sqlText(eventType)}` }),
    },
    ...(firstSale ? [{
      id: "before-location", name: "claimed, before the shop's first location is saved", at: "stores.service.js:201", durable: claimed,
      barrier: (shop) => ({ table: "StoreLocation", operation: "INSERT", when: inShop(shop) }),
    }] : []),
    ...(isReturn ? [{
      id: "before-pin-audit", name: "claimed, before the owner PIN check is recorded", at: "permissions.js:133", durable: claimed,
      barrier: (shop) => ({ table: "AuditLog", operation: "INSERT", when: `${inShop(shop)} AND NEW."action" = 'OWNER_PIN_VERIFIED'` }),
    }] : []),
    {
      id: "bill-open", name: "claimed, bill transaction open", at: isReturn ? `${BILLS}:1774` : `${BILLS}:924`, durable: claimed,
      barrier: (shop) => ({ table: "Bill", operation: "INSERT", when: thisBill(shop) }),
    },
    {
      id: "bill-commit", name: "bill written, COMMIT sent but not durable", at: isReturn ? `${BILLS}:1984` : `${BILLS}:1188`, durable: claimed,
      barrier: (shop) => ({ table: "Bill", operation: "INSERT", when: thisBill(shop), atCommit: true }),
    },
    {
      id: "bill-committed", name: "bill durable, server never told", at: isReturn ? `${BILLS}:1984` : `${BILLS}:1188`, durable: billed,
      barrier: (shop) => ({
        table: "Bill", operation: "INSERT", when: thisBill(shop), atCommit: true,
        landed: async () => await db.bill.count({ where: { shopId: shop.id, billType } }) === 1,
      }),
    },
    {
      id: "before-mapping", name: "bill durable and dispatched, before the id mapping", at: `${SYNC}:3988`, durable: billed,
      barrier: (shop) => ({ table: "SyncIdMapping", operation: "INSERT", when: `${inShop(shop)} AND NEW."localId" = ${sqlText(shop.localIds[event])}` }),
    },
    {
      id: "before-status", name: "id mapped, before the event is marked synced", at: `${SYNC}:1709`, durable: mapped,
      barrier: (shop) => ({ table: "OfflineSyncEvent", operation: "UPDATE", when: `${inShop(shop)} AND NEW."type" = ${sqlText(eventType)} AND NEW."status" = 'synced'` }),
    },
  ].map((boundary) => ({ ...boundary, event }));
}

/** Commits made once for the whole push, after its last event. */
function pushBoundaries(lastEvent) {
  const settled = { claimed: true, billed: true, mapped: true, settled: true, audited: false };
  const audited = { ...settled, audited: true };
  const deviceSynced = (shop) => `NEW."shopId" = ${sqlText(shop.id)} AND NEW."lastSyncAt" IS DISTINCT FROM OLD."lastSyncAt"`;
  return [
    {
      id: "before-run-audit", name: "every event synced, before the push is audited", at: `${SYNC}:1622`, durable: settled,
      barrier: (shop) => ({ table: "AuditLog", operation: "INSERT", when: `NEW."shopId" = ${sqlText(shop.id)} AND NEW."action" = 'SYNC_COMPLETED'` }),
    },
    {
      id: "before-device", name: "push audited, before the device is marked synced", at: "devices.service.js:1320", durable: audited,
      barrier: (shop) => ({ table: "Device", operation: "UPDATE", when: deviceSynced(shop) }),
    },
    {
      id: "before-answer", name: "everything durable, before the answer is sent", at: "sync.controller.js:227", durable: audited,
      barrier: (shop) => ({
        table: "Device", operation: "UPDATE", when: deviceSynced(shop), atCommit: true,
        landed: async () => (await tillDevice(shop)).lastSyncAt.getTime() !== shop.deviceBefore.lastSyncAt.getTime(),
      }),
    },
    { id: "answer-lost", name: "answer sent, lost on the way to the till", at: "sync.controller.js:227", durable: audited, answerLost: true },
  ].map((boundary) => ({ ...boundary, event: lastEvent }));
}

const SIGN_IN_TOUCH = {
  id: "device-seen", name: "device marked seen while signing in the request", at: "auth.js:103", event: null,
  durable: { claimed: false, billed: false, mapped: false, settled: false, audited: false },
  // The server refreshes this at most once every two minutes.
  prepare: (shop) => db.device.updateMany({
    where: { shopId: shop.id, deviceId: shop.tillA.deviceId },
    data: { lastSeenAt: new Date(Date.now() - CLAIM_TIMEOUT_MS - 60_000) },
  }),
  barrier: (shop) => ({
    table: "Device", operation: "UPDATE", atCommit: true,
    when: `NEW."shopId" = ${sqlText(shop.id)} AND NEW."lastSyncAt" IS NOT DISTINCT FROM OLD."lastSyncAt" AND NEW."lastSeenAt" IS DISTINCT FROM OLD."lastSeenAt"`,
    landed: async () => (await tillDevice(shop)).lastSeenAt.getTime() !== shop.deviceBefore.lastSeenAt.getTime(),
  }),
};

/** Commits a push causes that no case here can stop at. */
const UNTESTED = [
  {
    id: "webhook-attempt", name: "webhook sent, before the attempt is saved", at: "integrations.service.js:526",
    reason: "it runs beside the reply, not before it, and the sender refuses local addresses, so a second delivery could not be seen; it needs a hook in integrations.service.js that lets a test receiver through",
  },
];

function tillDevice(shop) {
  return db.device.findUniqueOrThrow({
    where: { shopId_deviceId: { shopId: shop.id, deviceId: shop.tillA.deviceId } },
  });
}

// ── Scenarios ────────────────────────────────────────────────────────────────

const SCENARIOS = {
  "cash-sale": {
    title: "cash sale",
    queued: ["sale"],
    boundaries: [SIGN_IN_TOUCH, ...eventBoundaries("sale", { firstSale: true }), ...pushBoundaries("sale")],
    expected: { stock: 19, cashPaise: 20_000, debt: null },
  },
  "credit-sale": {
    title: "credit sale",
    credit: true,
    queued: ["sale"],
    boundaries: [SIGN_IN_TOUCH, ...eventBoundaries("sale", { firstSale: true }), ...pushBoundaries("sale")],
    expected: { stock: 19, cashPaise: 0, debt: 200 },
  },
  "linked-return": {
    title: "full return of a sale the server already has",
    alreadySynced: ["sale"],
    queued: ["return"],
    boundaries: [SIGN_IN_TOUCH, ...eventBoundaries("return"), ...pushBoundaries("return")],
    expected: { stock: 20, cashPaise: 0, debt: null },
  },
  "queued-return": {
    title: "sale and its full return in one push",
    queued: ["sale", "return"],
    boundaries: [
      SIGN_IN_TOUCH,
      ...eventBoundaries("sale", { firstSale: true }),
      ...eventBoundaries("return"),
      ...pushBoundaries("return"),
    ],
    expected: { stock: 20, cashPaise: 0, debt: null },
  },
};

const RESENDS = [
  { id: "same", name: "same event ids" },
  { id: "new", name: "new event ids" },
];

// ── The till ─────────────────────────────────────────────────────────────────

let shopSequence = 0;
let server = null;

async function ensureServer() {
  if (!server) server = await startServer();
  return server;
}

async function api(method, urlPath, { till, body } = {}) {
  const response = await fetch(`${server.baseUrl}${urlPath}`, {
    method,
    headers: requestHeaders(till),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await response.json();
  return { status: response.status, body: json };
}

function requestHeaders(till) {
  return {
    "content-type": "application/json",
    // Every push in a crash case dies with its server, so never reuse a socket.
    connection: "close",
    ...(till ? { "x-device-id": till.deviceId } : {}),
    ...(till?.token ? { authorization: `Bearer ${till.token}` } : {}),
  };
}

async function call(method, urlPath, options) {
  const response = await api(method, urlPath, options);
  assert.ok(response.status >= 200 && response.status < 300, `${method} ${urlPath} answered ${response.status}: ${JSON.stringify(response.body)}`);
  return response.body.data;
}

/** One counter: a queue of its own work and a replica built only from pulls. */
class Till {
  constructor(deviceId) {
    this.deviceId = deviceId;
    this.token = null;
    this.queue = [];
    this.serverIds = {};
    this.cursor = "0";
    this.rows = new Map();
  }

  async signIn(tenant) {
    const session = await call("POST", "/api/auth/login", {
      till: this, body: { mobile: tenant.ownerMobile, password: tenant.ownerPassword },
    });
    this.token = session.accessToken;
  }

  enqueue(as, event) {
    this.queue.push({ as, event, state: "pending" });
  }

  pending() {
    return this.queue.filter((item) => item.state === "pending");
  }

  pushRequest() {
    return { method: "POST", urlPath: "/api/sync/push", body: { events: this.pending().map((item) => item.event) } };
  }

  /** Sends the whole queue and settles it from the answers, as the till does. */
  async push() {
    const { method, urlPath, body } = this.pushRequest();
    const answer = await call(method, urlPath, { till: this, body });
    for (const item of this.pending()) {
      const result = answer.results.find((row) => row.clientEventId === item.event.clientEventId);
      if (result?.success) item.state = "settled";
      else if (result && (result.status === "conflict" || result.result?.retryable !== true)) item.state = "parked";
    }
    Object.assign(this.serverIds, answer.idMappings?.bills);
    return body.events.map((event) => {
      const result = answer.results.find((row) => row.clientEventId === event.clientEventId);
      return {
        as: this.queue.find((item) => item.event.clientEventId === event.clientEventId).as,
        status: result ? [result.status, result.code].filter(Boolean).join(":") : "no result",
        serverId: result?.serverId ?? null,
      };
    });
  }

  async pull() {
    for (let hasMore = true; hasMore;) {
      const since = encodeURIComponent(new Date(0).toISOString());
      const page = await call("GET", `/api/sync/pull?since=${since}&afterSeq=${this.cursor}&limit=200`, { till: this });
      for (const change of page.changes) {
        const key = `${change.entity_type}:${change.entity_id}`;
        if (change.operation_type === "delete") this.rows.delete(key);
        else this.rows.set(key, change.entity);
      }
      this.cursor = page.sync.nextServerSeq;
      hasMore = page.sync.hasMore;
    }
  }

  acknowledge() {
    return call("POST", "/api/sync/ack", { till: this, body: { server_seq: this.cursor } });
  }

  entities(type) {
    return [...this.rows].filter(([key]) => key.startsWith(`${type}:`)).map(([, row]) => row);
  }
}

/** The till's push envelope (frontend sync-push.ts), around a payload it built. */
function envelope({ shop, type, originalType = type, eventId, localBillId, idempotencyKey, payload }) {
  return {
    op_id: eventId,
    clientEventId: eventId,
    eventId,
    idempotency_key: idempotencyKey,
    type,
    operation_type: type,
    original_operation_type: originalType,
    entity_type: "bill",
    entity_id: localBillId,
    tenant_id: shop.id,
    store_id: shop.id,
    device_id: shop.tillA.deviceId,
    client_created_at: shop.soldAt,
    retry_count: 0,
    payload,
  };
}

function saleEvent(shop, { credit }) {
  const localBillId = shop.localIds.sale;
  const idempotencyKey = `create-bill:${shop.id}:${shop.id}:${shop.tillA.deviceId}:${localBillId}`;
  const paymentId = `payment_${crypto.randomUUID()}`;
  const payments = credit ? [] : [{ id: paymentId, clientPaymentId: paymentId, mode: "cash", amount: PRICE }];
  const ledgerEntries = credit
    ? [{ localLedgerEntryId: `ledger_${localBillId}`, customerId: shop.customer.id, localBillId, type: "BILL", amount: PRICE }]
    : [];
  return envelope({
    shop, type: "CREATE_BILL", eventId: `create_bill_${crypto.randomUUID()}`, localBillId, idempotencyKey,
    payload: {
      billType: "normal_sale",
      gstMode: "inclusive",
      ...(credit ? { customerId: shop.customer.id, customerName: shop.customer.name } : { customerName: "Walk-in" }),
      items: [{ productId: shop.product.id, name: shop.product.name, quantity: 1, enteredUnit: "piece", ratePerRateUnit: PRICE, gstRate: 0 }],
      payments,
      tenderPayments: payments,
      paidAmount: credit ? 0 : PRICE,
      buyerPaidAmount: credit ? 0 : PRICE,
      creditAmount: credit ? PRICE : 0,
      ledgerEntries,
      businessDate: shop.soldAt,
      localBillId,
      clientBillId: localBillId,
      idempotencyKey,
    },
  });
}

/** `original` holds the ids the till has for the sale: its own, or the server's once known. */
function returnEvent(shop, original) {
  const localBillId = shop.localIds.return;
  const idempotencyKey = `sale-return:${shop.id}:${shop.id}:${shop.tillA.deviceId}:${localBillId}`;
  return envelope({
    shop, type: "SALE_RETURN", originalType: "CREATE_SALE_RETURN",
    eventId: `create_sale_return_${crypto.randomUUID()}`, localBillId, idempotencyKey,
    payload: {
      localBillId,
      clientBillId: localBillId,
      idempotencyKey,
      returnOfBillId: original.billId,
      originalBillId: original.billId,
      refundMode: "cash",
      gstMode: "inclusive",
      customerId: null,
      customerName: "Walk-in",
      ownerPin: OWNER_PIN,
      reason: "Customer changed their mind",
      items: [{
        originalBillItemId: original.itemId, productId: shop.product.id, localProductId: shop.product.id,
        name: shop.product.name, quantity: 1, enteredUnit: "piece", ratePerRateUnit: PRICE, gstRate: 0, lineDiscount: 0, damaged: false,
      }],
    },
  });
}

// ── A shop, observed ─────────────────────────────────────────────────────────

async function openShop(scenario) {
  await ensureServer();
  shopSequence += 1;
  const tenant = await createTenant(db, { ownerPin: OWNER_PIN });
  const shop = {
    id: tenant.shop.id,
    soldAt: new Date().toISOString(),
    localIds: { sale: `bill_${crypto.randomUUID()}`, return: `bill_${crypto.randomUUID()}` },
    product: await createProduct(db, tenant.shop.id, {
      stockBaseQty: OPENING_STOCK, defaultPricePerRateUnit: PRICE, costPerRateUnit: COST,
    }),
    customer: scenario.credit ? await createCustomer(db, tenant.shop.id, { type: "udhar" }) : null,
    tillA: new Till(`counter-a-${process.pid}-${shopSequence}`),
    tillB: new Till(`counter-b-${process.pid}-${shopSequence}`),
  };
  await db.webhookEndpoint.create({
    data: {
      shopId: shop.id, name: "Crash baseline", url: REFUSED_WEBHOOK_URL,
      eventsJson: JSON.stringify(["bill.created", "sale.return_created"]),
    },
  });
  for (const till of [shop.tillA, shop.tillB]) {
    await till.signIn(tenant);
    await till.pull();
  }
  return shop;
}

/** Queues the scenario's work, first syncing whatever it says the server already has. */
async function queueWork(shop, scenario) {
  const { tillA } = shop;
  if (scenario.alreadySynced) {
    tillA.enqueue("sale", saleEvent(shop, scenario));
    await tillA.push();
    await tillA.pull();
    tillA.queue = [];
    const [bill] = tillA.entities("bill");
    tillA.enqueue("return", returnEvent(shop, { billId: bill.id, itemId: bill.items[0].id }));
    return;
  }
  tillA.enqueue("sale", saleEvent(shop, scenario));
  if (scenario.queued.includes("return")) {
    tillA.enqueue("return", returnEvent(shop, { billId: shop.localIds.sale, itemId: `bill_item_${crypto.randomUUID()}` }));
  }
}

const paise = (value) => Number(value);
const byText = (rows) => rows.map((row) => JSON.stringify(row)).sort().map((row) => JSON.parse(row));

/** Every durable record the push can touch, named by role instead of by id. */
async function observe(shop) {
  const where = { shopId: shop.id };
  const bills = await db.bill.findMany({ where, include: { items: true, payments: true } });
  const billName = new Map(bills.map((bill) => [
    bill.id,
    Object.keys(shop.localIds).find((name) => shop.localIds[name] === bill.clientBillId) ?? `unknown bill ${bill.clientBillId}`,
  ]));
  const named = (id) => (id ? billName.get(id) ?? "missing bill" : null);
  const lineOwner = new Map(bills.flatMap((bill) => bill.items.map((item) => [item.id, named(bill.id)])));
  const [product, locationStock, movements, customer, debts, ledger, journal, mappings, events, audits, deliveries, conflicts] = await Promise.all([
    db.product.findUniqueOrThrow({ where: { id: shop.product.id } }),
    db.locationStock.findMany({ where }),
    db.stockLedger.findMany({ where, orderBy: { createdAt: "asc" } }),
    shop.customer ? db.customer.findUniqueOrThrow({ where: { id: shop.customer.id } }) : null,
    db.udharLedger.findMany({ where }),
    db.financialLedger.findMany({ where }),
    db.journalEntry.findMany({ where, include: { lines: true } }),
    db.syncIdMapping.findMany({ where }),
    db.offlineSyncEvent.findMany({ where }),
    db.auditLog.findMany({ where }),
    db.webhookDelivery.findMany({ where }),
    db.syncConflict.count({ where }),
  ]);
  const eventName = (row) => `${row.type}${shop.replacedEventIds?.has(row.eventId) ? " (first id)" : ""}`;
  const auditBill = (row) => named(row.entityId);

  return {
    money: {
      bills: byText(bills.map((bill) => ({
        bill: named(bill.id), type: bill.billType, status: bill.status, billNo: bill.billNo,
        total: paise(bill.grandTotalPaise), paid: paise(bill.paidAmountPaise), credit: paise(bill.creditAmountPaise),
        lines: bill.items.map((item) => ({ quantity: item.quantity, total: paise(item.lineTotalPaise), cost: paise(item.lineCostPaise) })),
      }))),
      payments: byText(bills.flatMap((bill) => bill.payments.map((payment) => ({
        bill: named(bill.id), mode: payment.mode, paise: paise(payment.amountPaise), status: payment.status,
      })))),
      ledger: byText(ledger.map((row) => ({
        bill: named(row.billId), entry: row.entryType, direction: row.direction, mode: row.paymentMode, paise: paise(row.amountPaise),
      }))),
      journal: byText(journal.map((entry) => ({
        source: entry.sourceType, status: entry.status,
        debit: entry.lines.reduce((sum, line) => sum + paise(line.debitPaise), 0),
        credit: entry.lines.reduce((sum, line) => sum + paise(line.creditPaise), 0),
      }))),
    },
    stock: {
      onHand: product.stockBaseQty,
      branchRows: locationStock.length,
      movements: byText(movements.map((row) => ({ bill: named(row.billId), action: row.action, change: row.changeBaseQty }))),
      chained: movements.every((row) => row.oldStockBaseQty + row.changeBaseQty === row.newStockBaseQty),
    },
    debt: {
      owed: customer?.udharAmount ?? null,
      owedPaise: customer ? paise(customer.udharAmountPaise) : null,
      entries: byText(debts.map((row) => ({ bill: named(row.billId), type: row.type, mode: row.mode, paise: paise(row.amountPaise) }))),
    },
    links: {
      returnOf: named(bills.find((bill) => bill.billType === "sales_return")?.returnOfBillId),
      returnLineOf: lineOwner.get(bills.find((bill) => bill.billType === "sales_return")?.items[0]?.originalBillItemId) ?? null,
    },
    billAudits: byText(audits.filter((row) => row.entityType === "Bill").map((row) => ({ bill: auditBill(row), action: row.action }))),
    outbox: byText(deliveries.map((row) => ({ event: row.eventType, bill: named(JSON.parse(row.payloadJson).id) }))),
    mappings: byText(mappings.map((row) => ({
      type: row.entityType,
      local: Object.keys(shop.localIds).find((name) => shop.localIds[name] === row.localId) ?? row.localId,
      server: named(row.serverId),
    }))),
    events: byText(events.map((row) => ({ event: eventName(row), status: row.status }))),
    conflicts,
    runAudits: audits.filter((row) => row.action === "SYNC_COMPLETED" || row.action === "SYNC_FAILED").length,
    pinAudits: audits.filter((row) => row.action === "OWNER_PIN_VERIFIED").length,
    stockSteps: movements.map((row) => `${row.action} ${row.oldStockBaseQty}->${row.newStockBaseQty}`),
    billIds: Object.fromEntries([...billName].map(([id, name]) => [name, id])),
  };
}

/** The parts a finished push must reproduce exactly, whatever happened on the way. */
function effects({ money, stock, debt, billAudits, outbox }) {
  return { money, stock, debt, billAudits, outbox };
}

/** What one counter would show, using only what it pulled. */
function counterView(shop, till) {
  const name = (id) => {
    const bill = till.rows.get(`bill:${id}`);
    return bill ? Object.keys(shop.localIds).find((key) => shop.localIds[key] === bill.clientBillId) ?? "unknown" : id ?? null;
  };
  return {
    stock: till.rows.get(`product:${shop.product.id}`).stockBaseQty,
    owed: shop.customer ? till.rows.get(`customer:${shop.customer.id}`).udharAmount : null,
    bills: byText(till.entities("bill").map((bill) => ({
      bill: name(bill.id), total: bill.grandTotal, lines: bill.items.length,
      paid: bill.payments.reduce((sum, payment) => sum + payment.amount, 0), returnOf: name(bill.returnOfBillId),
    }))),
    movements: byText(till.entities("stock_ledger").map((row) => ({ bill: name(row.billId), change: row.changeBaseQty }))),
    debts: byText(till.entities("udhar_ledger").map((row) => ({ bill: name(row.billId), type: row.type, amount: row.amount }))),
  };
}

/** The same view, taken from the server's own tables. */
function serverView(state) {
  return {
    stock: state.stock.onHand,
    owed: state.debt.owed,
    bills: byText(state.money.bills.map((bill) => ({
      bill: bill.bill, total: bill.total / 100, lines: bill.lines.length, paid: bill.paid / 100,
      returnOf: bill.type === "sales_return" ? state.links.returnOf : null,
    }))),
    movements: byText(state.stock.movements.map(({ bill, change }) => ({ bill, change }))),
    debts: byText(state.debt.entries.map(({ bill, type, paise: amount }) => ({ bill, type, amount: amount / 100 }))),
  };
}

// ── The uninterrupted shop each case is compared with ────────────────────────

/** Snapshots with nothing synced, after the sale, and after the return. */
async function uninterruptedStages(scenario) {
  const shop = await openShop(scenario);
  const stages = { nothing: await observe(shop) };
  shop.tillA.enqueue("sale", saleEvent(shop, scenario));
  await shop.tillA.push();
  stages.sale = await observe(shop);
  if (scenario.queued.includes("return")) {
    await shop.tillA.pull();
    const [bill] = shop.tillA.entities("bill");
    shop.tillA.enqueue("return", returnEvent(shop, { billId: bill.id, itemId: bill.items[0].id }));
    await shop.tillA.push();
    stages.return = await observe(shop);
  }
  assert.equal(shop.tillA.pending().length, 0);
  return stages;
}

function assertExpectedTotals(scenario, state) {
  const { expected } = scenario;
  assert.equal(state.stock.onHand, expected.stock, "stock on hand");
  assert.equal(state.debt.owed, expected.debt, "customer debt");
  assert.equal(state.money.payments.reduce((sum, row) => sum + row.paise, 0), expected.cashPaise, "cash collected, in paise");
}

// ── One case ─────────────────────────────────────────────────────────────────

/** Which finished stage the durable records must match at the moment of death. */
function stageAtDeath(scenario, boundary) {
  if (boundary.durable.billed) return boundary.event;
  return boundary.event === "return" || scenario.alreadySynced ? "sale" : "nothing";
}

function expectedEventsAtDeath(scenario, boundary) {
  const row = (event, status) => ({ event: event === "sale" ? "CREATE_BILL" : "SALE_RETURN", status });
  const rows = [];
  if (scenario.alreadySynced || boundary.event === "return") rows.push(row("sale", "synced"));
  if (boundary.durable.claimed) rows.push(row(boundary.event, boundary.durable.settled ? "synced" : "processing"));
  return byText(rows);
}

/** Statuses the interrupted event is answered with, one per push, until it settles. */
function expectedAnswers(boundary, resend) {
  const { claimed, settled } = boundary.durable;
  if (resend.id === "new" || !claimed) return ["synced"];
  if (settled) return ["duplicate:ALREADY_SYNCED"];
  return ["failed:SYNC_EVENT_IN_PROGRESS", "synced"];
}

function sendUnderNewIds(shop) {
  shop.replacedEventIds = new Set();
  for (const item of shop.tillA.queue) {
    shop.replacedEventIds.add(item.event.clientEventId);
    const eventId = `${item.event.type.toLowerCase()}_${crypto.randomUUID()}`;
    item.event = { ...item.event, op_id: eventId, clientEventId: eventId, eventId };
  }
}

async function runCase(scenario, boundary, resend, stages) {
  const shop = await openShop(scenario);
  const { tillA, tillB } = shop;
  await queueWork(shop, scenario);
  await tillB.pull();
  const auditsBefore = (await observe(shop)).runAudits;
  await boundary.prepare?.(shop);
  shop.deviceBefore = await tillDevice(shop);

  const push = tillA.pushRequest();
  const dying = server;
  server = null;
  if (boundary.answerLost) {
    await crashWhileAnswering(dying, { ...push, headers: requestHeaders(tillA), body: JSON.stringify(push.body) });
  } else {
    await crashAtBarrier(dying, boundary.barrier(shop), async () => {
      const response = await fetch(`${dying.baseUrl}${push.urlPath}`, {
        method: push.method, headers: requestHeaders(tillA), body: JSON.stringify(push.body),
      });
      return response.text();
    });
  }
  const atDeath = await observe(shop);

  await ensureServer();
  await tillB.pull();
  const counterBetween = counterView(shop, tillB);

  if (resend.id === "new") sendUnderNewIds(shop);
  const answers = [];
  // The till keeps sending what is still queued. Two sends are enough for one stuck
  // claim; more would mean the queue does not drain by itself.
  for (let round = 0; round < 4 && tillA.pending().length > 0; round += 1) {
    if (round > 0) {
      // Stands in for the claim's two-minute timeout. Only its age is changed.
      await db.offlineSyncEvent.updateMany({
        where: { shopId: shop.id, status: "processing" },
        data: { updatedAt: new Date(Date.now() - CLAIM_TIMEOUT_MS - 1000) },
      });
    }
    answers.push(await tillA.push());
  }

  await until("every staged delivery to be attempted", async () => (
    await db.webhookDelivery.count({ where: { shopId: shop.id, attemptCount: 0 } }) === 0
  ));
  for (const till of [tillA, tillB]) await till.pull();
  for (const till of [tillA, tillB]) await till.acknowledge();
  const fleet = await call("GET", "/api/sync/devices", { till: tillA });
  const diagnostics = await call("GET", "/api/sync/diagnostics", { till: tillA });
  const settled = await observe(shop);

  const lastEvent = scenario.queued.at(-1);
  const finished = stages[lastEvent];
  const answersFor = (name) => answers.flat().filter((answer) => answer.as === name);
  const checks = {
    "stopped at the right step": () => {
      assert.deepEqual(effects(atDeath), effects(stages[stageAtDeath(scenario, boundary)]), "durable records when the server died");
      assert.deepEqual(atDeath.events, expectedEventsAtDeath(scenario, boundary), "event rows when the server died");
      assert.equal(atDeath.mappings.some((row) => row.local === boundary.event), boundary.durable.mapped, "id mapping when the server died");
      assert.equal(atDeath.runAudits - auditsBefore, boundary.durable.audited ? 1 : 0, "push audit when the server died");
    },
    "second counter between crash and resend": () => assert.deepEqual(counterBetween, serverView(atDeath)),
    "queue drains by itself": () => {
      assert.deepEqual(tillA.queue.map((item) => [item.as, item.state]), scenario.queued.map((name) => [name, "settled"]));
      assert.equal(settled.conflicts, 0, "nothing parked for a person");
      if (boundary.event) assert.deepEqual(answersFor(boundary.event).map((answer) => answer.status), expectedAnswers(boundary, resend));
    },
    "bills, payments and ledger": () => {
      assert.deepEqual(settled.money, finished.money);
      assertExpectedTotals(scenario, settled);
    },
    "stock and movements": () => assert.deepEqual(settled.stock, finished.stock),
    "customer debt": () => assert.deepEqual(settled.debt, finished.debt),
    "refund link": () => assert.deepEqual(settled.links, finished.links, `stock moved ${settled.stockSteps.join(", ")}`),
    "id mappings": () => {
      assert.deepEqual(settled.mappings, finished.mappings);
      for (const name of scenario.queued) {
        assert.equal(tillA.serverIds[shop.localIds[name]], settled.billIds[name], `server id given to the till for the ${name}`);
        assert.equal(answersFor(name).at(-1).serverId, settled.billIds[name], `server id in the final answer for the ${name}`);
      }
    },
    "event status": () => {
      assert.deepEqual(settled.events.filter((row) => row.status !== "synced"), [], "event rows left unsettled");
      assert.equal(diagnostics.counts.pending, 0, "pending events shown by /api/sync/diagnostics");
    },
    "audit rows": () => {
      assert.deepEqual(settled.billAudits, finished.billAudits, "one creation audit for each bill");
      assert.equal(settled.runAudits, atDeath.runAudits + answers.length, "one push audit for each answered push");
    },
    "delivery outbox": () => assert.deepEqual(settled.outbox, finished.outbox),
    "both counters settle": () => {
      assert.deepEqual(counterView(shop, tillA), serverView(settled), "counter A");
      assert.deepEqual(counterView(shop, tillB), serverView(settled), "counter B");
      assert.deepEqual(
        { total: fleet.summary.total, current: fleet.summary.current, attention: fleet.summary.attention },
        { total: 2, current: 2, attention: 0 },
      );
    },
  };

  const failures = {};
  for (const [check, run] of Object.entries(checks)) {
    try {
      run();
    } catch (error) {
      failures[check] = error;
    }
  }
  return {
    failures,
    evidence: {
      answers: answers.map((round) => round.map((answer) => `${answer.as} ${answer.status}`)),
      events: settled.events.map((row) => `${row.event} ${row.status}`),
      returnOf: settled.links.returnOf,
      stock: settled.stockSteps,
      pinAudits: settled.pinAudits,
      pushAudits: settled.runAudits,
    },
  };
}

function record(row) {
  const file = process.env.CRASH_BASELINE_REPORT;
  if (file) fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function databaseUnavailable() {
  try {
    await db.$connect();
    return null;
  } catch (error) {
    if (isKnownPrismaRuntimeUnavailable(error) && shouldGracefullySkipPrismaRuntime()) return error.message;
    throw error;
  }
}

export async function describeCrashScenario(id) {
  const scenario = { id, ...SCENARIOS[id] };
  const unavailable = await databaseUnavailable();
  if (unavailable) {
    test(`server crash during ${scenario.title}`, { skip: unavailable }, () => {});
    return;
  }

  describe(`server crash during ${scenario.title}`, () => {
    let stages;
    before(async () => {
      await resetDatabase(db);
      stages = await uninterruptedStages(scenario);
    });
    after(async () => {
      if (server) await killServer(server);
      server = null;
      await closeCrashTools();
      await resetDatabase(db);
      await db.$disconnect();
    });

    test("uninterrupted push gives the expected totals", async () => {
      const shop = await openShop(scenario);
      await queueWork(shop, scenario);
      const answers = await shop.tillA.push();
      assert.deepEqual(answers.map((answer) => answer.status), scenario.queued.map(() => "synced"));
      const state = await observe(shop);
      assertExpectedTotals(scenario, state);
      assert.deepEqual(effects(state), effects(stages[scenario.queued.at(-1)]));
      assert.deepEqual(state.links, stages[scenario.queued.at(-1)].links);
      if (scenario.queued.includes("return")) assert.deepEqual(state.links, { returnOf: "sale", returnLineOf: "sale" });
    });

    for (const boundary of scenario.boundaries) {
      for (const resend of RESENDS) {
        const subject = scenario.queued.length > 1 && boundary.event ? `${boundary.event}: ` : "";
        const name = `${subject}${boundary.name}; resent with ${resend.name}`;
        const row = { scenario: id, title: scenario.title, boundary: boundary.id, step: `${subject}${boundary.name}`, at: boundary.at, resend: resend.id };
        const skip = !barriersSupported && !boundary.answerLost ? SQLITE_SKIP : false;
        const known = skip ? undefined : KNOWN_DIVERGENCES.find((entry) => entry.applies({ scenario, boundary, resend }));
        let outcome = null;

        if (skip) record({ ...row, result: "not tested", detail: skip });
        test(name, { skip }, async () => {
          try {
            outcome = await runCase(scenario, boundary, resend, stages);
          } catch (error) {
            record({ ...row, result: "not tested", detail: `the case could not finish: ${error.message}` });
            throw error;
          }
          const diverged = Object.keys(outcome.failures);
          record({
            ...row,
            result: diverged.length ? "diverged" : "passed",
            detail: diverged.map((check) => (check === known?.check ? known.finding : `UNEXPECTED ${check}`)).join("; "),
            known: known?.finding ?? null,
            evidence: outcome.evidence,
          });
          for (const [check, error] of Object.entries(outcome.failures)) {
            if (check !== known?.check) throw error;
          }
        });

        if (known) {
          test(`${name} -> ${known.finding}`, { todo: known.finding }, () => {
            assert.ok(outcome, "the case above did not finish");
            if (outcome.failures[known.check]) throw outcome.failures[known.check];
          });
        }
      }
    }

    for (const boundary of UNTESTED) {
      for (const resend of RESENDS) {
        record({ scenario: id, title: scenario.title, boundary: boundary.id, step: boundary.name, at: boundary.at, resend: resend.id, result: "not tested", detail: boundary.reason });
      }
      test(boundary.name, { skip: boundary.reason }, () => {});
    }
  });
}
