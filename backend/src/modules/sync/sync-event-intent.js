import db from "../../db.js";
import { toPaise } from "../../utils/money.js";
import { getEventPayload } from "../../utils/syncRules.js";

// An event that comes back under a known id is either an honest retry or something else.
//
// A retry is never byte for byte the first send. The till swaps its own ids for the
// server's, counts retries, drops the owner PIN and works its totals out again; an app
// update can reshape them, and a restored backup puts local ids back. So only what decides
// the saved record is compared: money in paise, a missing value as the default the server
// gives it, and ids by the record they name.
//
// Refusing an honest retry strands a real sale, which is worse than what this prevents.
// What cannot be compared is therefore said to be so, and never guessed.

/**
 * Raise this whenever the rule below changes. It goes on every review and audit entry, to say
 * which rule decided. Nothing derived from the rule is kept with an event: the first request
 * is stored as it came and both sides are read again under the current rule, so a new
 * version cannot make an old event look different.
 */
export const SYNC_EVENT_COMPARISON_VERSION = 1;

export const SYNC_EVENT_COMPARISON = Object.freeze({
  SAME: "same",
  CHANGED: "changed",
  /** This type has no comparator yet: only the type itself was compared. */
  TYPE_ONLY: "type_only",
  FIRST_REQUEST_UNREADABLE: "first_request_unreadable",
  /** Alike in all else, but an id names a record this server cannot place. */
  ID_NOT_KNOWN: "id_not_known",
});

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const given = (...values) => values.find((value) => value !== undefined && value !== null && value !== "");
const text = (value, fallback = null) => (given(value) === undefined ? fallback : String(value).trim());
const word = (value, fallback = null) => text(value, fallback)?.toLowerCase() ?? null;
/** A number in whole units of its smallest part; anything else as its text, to differ from every number. */
const number = (toUnits) => (value, fallback = 0) => {
  if (given(value) === undefined) return fallback;
  return Number.isFinite(Number(value)) ? toUnits(Number(value)) : String(value);
};
const paise = number(toPaise);
const thousandths = number((value) => Math.round(value * 1_000));
const rate = number((value) => Math.round(value * 10_000));

function billLine(line) {
  return {
    name: text(line.name),
    quantity: thousandths(line.quantity),
    enteredUnit: word(line.enteredUnit),
    rate: paise(line.ratePerRateUnit),
    baseRate: paise(line.baseRatePerRateUnit, null),
    lineDiscount: paise(line.lineDiscount),
    gstRate: rate(line.gstRate),
    hsn: text(line.hsn),
    sellingUnitId: text(line.sellingUnitId),
    sellingUnitCode: text(line.sellingUnitCode),
    conversionToBase: thousandths(line.conversionToBase, null),
    inventoryLotId: text(line.inventoryLotId),
    trackedUnitId: text(line.trackedUnitId),
    guestOrder: [text(line.guestOrderId), text(line.guestOrderLineId)],
    addons: (Array.isArray(line.addons) ? line.addons : []).map((addon) => [text(addon?.optionId), Number(addon?.quantity ?? 1)]),
  };
}

function moneyReceived(payment) {
  return {
    mode: word(payment.mode),
    amount: paise(payment.amount),
    giftCard: text(given(payment.giftCardCode, payment.gift_card_code)),
    upiReference: text(given(payment.upiReference, payment.upi_reference)),
    intent: text(given(payment.retailPaymentIntentId, payment.retail_payment_intent_id)),
  };
}

/**
 * Left out, because an honest till changes them or they decide nothing that is saved: the
 * device, retry count and send times; the owner PIN and the reason given with it; totals
 * worked out from the lines and payments, in either spelling; copies of the customer, ledger,
 * lines and payments; each payment's own id, which becomes the server's; notes and labels;
 * and why a price was used, since the price itself is compared.
 *
 * The date is left out on purpose too: time alone never makes one bill into two.
 */
function createBillIntent(event) {
  const payload = getEventPayload(event);
  const bill = isRecord(payload.bill) ? payload.bill : payload;
  if (!Array.isArray(bill.items) || !bill.items.every(isRecord)) return null;
  const identity = (...keys) => given(...keys.map((key) => payload[key]), ...keys.map((key) => bill[key]));
  // Older apps listed udhar among the payments. The server reads both forms as one debt.
  const payments = (Array.isArray(bill.payments) ? bill.payments : []).filter(isRecord);
  const received = payments.filter((payment) => word(payment.mode) !== "credit");
  const owed = payments.filter((payment) => word(payment.mode) === "credit");
  const total = (rows) => rows.reduce((sum, row) => sum + (Number(paise(row.amount)) || 0), 0);
  const localBillId = identity("localBillId", "local_bill_id", "localId", "local_id");

  return {
    fields: {
      billType: text(bill.billType, "normal_sale"),
      gstMode: text(bill.gstMode, "inclusive"),
      roundOff: bill.roundOff === true,
      locationId: text(bill.locationId),
      customerName: text(bill.customerName, "Walk-in"),
      customerMobile: text(bill.customerMobile),
      prescriptionId: text(bill.prescriptionId),
      items: bill.items.map(billLine),
      discount: paise(bill.discount),
      offer: [text(bill.offerId), text(bill.offerCode), paise(bill.offerDiscount)],
      loyaltyPointsToRedeem: Number(bill.loyaltyPointsToRedeem ?? 0),
      waivedAmount: paise(bill.waivedAmount),
      payments: received.map(moneyReceived),
      buyerPaidAmount: paise(bill.buyerPaidAmount, total(received)),
      creditAmount: paise(bill.creditAmount, total(owed)),
      idempotencyKey: text(given(identity("idempotencyKey", "idempotency_key"), event.idempotencyKey, event.idempotency_key)),
    },
    // The server works these out for itself, so they only differ when both sends name them.
    whenBothNameIt: {
      actualAmount: paise(bill.actualAmount, null),
      countryCode: text(bill.countryCode),
      currencyCode: text(bill.currencyCode),
      accountingTimeZone: text(bill.accountingTimeZone),
      taxRegime: text(bill.taxRegime),
    },
    records: [
      { field: "customerId", kind: "customer", id: given(bill.serverCustomerId, bill.customerId, bill.localCustomerId) },
      { field: "clientBillId", kind: "bill", id: given(identity("clientBillId", "client_bill_id"), localBillId, event.entity_id) },
      { field: "localBillId", kind: "bill", id: localBillId },
      ...bill.items.map((line) => ({ field: "items", kind: "product", id: given(line.serverProductId, line.productId, line.localProductId, line.productLocalId) })),
    ],
  };
}

/** One event takes back one payment. Which purchase it was for follows from the payment. */
function reverseSupplierPaymentIntent(event) {
  const { paymentId } = getEventPayload(event);
  return paymentId ? { records: [{ field: "paymentId", kind: "supplier_payment", id: paymentId }] } : null;
}

/**
 * What each operation type means to do. Return `null` for a request it cannot read.
 * To compare another type, add it here; until then only the type itself is compared.
 */
const INTENT_BY_TYPE = {
  CREATE_BILL: createBillIntent,
  REVERSE_SUPPLIER_PAYMENT: reverseSupplierPaymentIntent,
};

/** The saved records that `ids` may name, each with the id the till gave it. Deleted ones count. */
const SAVED_RECORDS = {
  customer: async (shopId, ids) => (await db.customer.findMany({ where: { shopId, id: { in: ids } }, select: { id: true } })),
  product: async (shopId, ids) => (await db.product.findMany({ where: { shopId, OR: [{ id: { in: ids } }, { clientProductId: { in: ids } }] }, select: { id: true, clientProductId: true } }))
    .map((row) => ({ id: row.id, tillId: row.clientProductId })),
  bill: async (shopId, ids) => (await db.bill.findMany({ where: { shopId, OR: [{ id: { in: ids } }, { clientBillId: { in: ids } }] }, select: { id: true, clientBillId: true } }))
    .map((row) => ({ id: row.id, tillId: row.clientBillId })),
  supplier_payment: async (shopId, ids) => (await db.financialLedger.findMany({ where: { shopId, sourceType: "supplier_payment", OR: [{ id: { in: ids } }, { sourceId: { in: ids } }] }, select: { id: true, sourceId: true } }))
    .map((row) => ({ id: row.id, tillId: row.sourceId })),
};

/** Says of two ids whether they name one record: true, false, or null when this server cannot tell. */
async function recordMatcher(shopId, kind, ids) {
  const [records, mappings] = await Promise.all([
    SAVED_RECORDS[kind](shopId, ids),
    db.syncIdMapping.findMany({ where: { shopId, entityType: kind, localId: { in: ids } }, select: { localId: true, serverId: true } }),
  ]);
  const saved = new Set(records.map((record) => record.id));
  const mapped = new Map(mappings.map((mapping) => [mapping.localId, mapping.serverId]));
  const place = (id) => {
    if (saved.has(id)) return id;
    if (mapped.has(id)) return mapped.get(id);
    const named = records.filter((record) => record.tillId === id);
    return named.length === 1 ? named[0].id : null;
  };
  return (one, other) => {
    const [first, second] = [place(one), place(other)];
    if (first && second) return first === second;
    // The till swaps a local id for the server's, or back again. It never swaps one local
    // id for another, so when neither is the server's they are two different records.
    return saved.has(one) || saved.has(other) ? null : false;
  };
}

async function compareRecords(shopId, first, second) {
  const pairs = first.flatMap((record, index) => {
    const other = second[index];
    if (!other) return []; // More lines, or fewer: `items` already differs.
    const [one, two] = [text(record.id), text(other.id)];
    return one === two ? [] : [{ field: record.field, kind: record.kind, one, two }];
  });
  const changed = pairs.filter((pair) => !pair.one || !pair.two).map((pair) => pair.field);
  const notKnown = [];
  const open = pairs.filter((pair) => pair.one && pair.two);
  for (const kind of new Set(open.map((pair) => pair.kind))) {
    const ofKind = open.filter((pair) => pair.kind === kind);
    const sameRecord = await recordMatcher(shopId, kind, [...new Set(ofKind.flatMap((pair) => [pair.one, pair.two]))]);
    for (const pair of ofKind) {
      const same = sameRecord(pair.one, pair.two);
      if (same === false) changed.push(pair.field);
      if (same === null) notKnown.push(pair.field);
    }
  }
  return { changed, notKnown };
}

function readEvent(requestJson) {
  try {
    const event = JSON.parse(requestJson);
    return isRecord(event) && isRecord(event.payload) ? event : null;
  } catch {
    return null;
  }
}

/**
 * Compares an event with the one that first came under its id.
 *
 * @param {{ type: string, requestJson: string }} stored - the `OfflineSyncEvent` row
 * @param {object} event - the repeat, through `removeSensitiveSyncFields` as the row was
 * @returns {Promise<{ outcome: string, fields: string[], version: number, firstEvent: object | null }>}
 *   `fields` names what differs, or what could not be compared. It never holds a value.
 */
export async function compareWithFirstSyncEvent(shopId, stored, event) {
  const firstEvent = readEvent(stored.requestJson);
  const answer = (outcome, fields = []) => ({ outcome, fields: [...new Set(fields)].sort(), version: SYNC_EVENT_COMPARISON_VERSION, firstEvent });

  if (stored.type !== event.type) return answer(SYNC_EVENT_COMPARISON.CHANGED, ["type"]);
  const intentOf = INTENT_BY_TYPE[event.type];
  if (!intentOf) return answer(SYNC_EVENT_COMPARISON.TYPE_ONLY);
  const first = firstEvent && intentOf(firstEvent);
  if (!first) return answer(SYNC_EVENT_COMPARISON.FIRST_REQUEST_UNREADABLE);
  const second = intentOf(event);
  if (!second) return answer(SYNC_EVENT_COMPARISON.CHANGED, ["payload"]);

  const differs = (one, two) => Object.keys(one ?? {}).filter((field) => JSON.stringify(one[field]) !== JSON.stringify(two[field]));
  const records = await compareRecords(shopId, first.records, second.records);
  const changed = [
    ...differs(first.fields, second.fields),
    ...differs(first.whenBothNameIt, second.whenBothNameIt).filter((field) => first.whenBothNameIt[field] !== null && second.whenBothNameIt[field] !== null),
    ...records.changed,
  ];
  if (changed.length > 0) return answer(SYNC_EVENT_COMPARISON.CHANGED, changed);
  if (records.notKnown.length > 0) return answer(SYNC_EVENT_COMPARISON.ID_NOT_KNOWN, records.notKnown);
  return answer(SYNC_EVENT_COMPARISON.SAME);
}
