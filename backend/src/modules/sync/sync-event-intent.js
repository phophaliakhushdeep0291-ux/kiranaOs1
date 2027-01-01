import db from "../../db.js";
import { round2, subtractMoney, toPaise } from "../../utils/money.js";
import { getEventPayload } from "../../utils/syncRules.js";
import { findReturnedLine, refundModeOf } from "../bills/return-request.js";
import { readIdNames } from "./sync-id-names.js";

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
//
// A bill can also come back under another event id, or over the counter's own connection, and
// is then found by its own key. `compareWithSavedBill` asks the same question of that copy.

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
  /** A saved bill, or a copy of one, without lines to compare. */
  NO_LINES: "no_lines",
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

/**
 * What a return means to give back. The server takes the item, the price and the tax of a line
 * from the bill it was sold on, so what the request says of them only counts without a bill.
 */
function createReturnIntent(event) {
  const payload = getEventPayload(event);
  if (!Array.isArray(payload.items) || !payload.items.every(isRecord)) return null;
  return {
    fields: {
      refundMode: refundModeOf(payload.refundMode),
      gstMode: text(payload.gstMode, "inclusive"),
      locationId: text(payload.locationId),
      customerName: text(payload.customerName, "Walk-in"),
      items: payload.items.map((line) => ({ ...billLine(line), gstRate: rate(line.gstRate, null), damaged: line.damaged === true })),
    },
    records: [
      { field: "customerId", kind: "customer", id: given(payload.serverCustomerId, payload.customerId, payload.localCustomerId) },
      { field: "returnOfBillId", kind: "bill", id: given(payload.returnOfBillId, payload.return_of_bill_id, payload.originalBillId, payload.original_bill_id) },
      ...payload.items.map((line) => ({ field: "items", kind: "product", id: given(line.serverProductId, line.productId, line.localProductId, line.productLocalId) })),
    ],
  };
}

/**
 * An exchange is a return and the sale that replaces it, so both are read as such. Which line
 * comes back is the till's choice here: the server takes the one that is named.
 */
function createExchangeIntent(event) {
  const payload = getEventPayload(event);
  const { replacement } = payload;
  const [back, sale] = [createReturnIntent({ payload }), isRecord(replacement) ? createBillIntent({ payload: replacement }) : null];
  if (!back || !sale) return null;
  return {
    fields: {
      refund: [back.fields, paise(payload.refundAmount), text(payload.idempotencyKey)],
      replacement: sale.fields,
    },
    whenBothNameIt: sale.whenBothNameIt,
    records: [
      ...back.records,
      { field: "clientBillId", kind: "bill", id: payload.clientBillId },
      ...payload.items.map((line) => ({ field: "items", kind: "bill_line", id: line.originalBillItemId })),
      ...sale.records,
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
  CREATE_EXCHANGE: createExchangeIntent,
  REVERSE_SUPPLIER_PAYMENT: reverseSupplierPaymentIntent,
};

/** The saved records that `ids` may name, each with the id the till gave it. Deleted ones count. */
const SAVED_RECORDS = {
  customer: async (client, shopId, ids) => (await client.customer.findMany({ where: { shopId, id: { in: ids } }, select: { id: true } })),
  product: async (client, shopId, ids) => (await client.product.findMany({ where: { shopId, OR: [{ id: { in: ids } }, { clientProductId: { in: ids } }] }, select: { id: true, clientProductId: true } }))
    .map((row) => ({ id: row.id, tillId: row.clientProductId })),
  bill: async (client, shopId, ids) => (await client.bill.findMany({ where: { shopId, OR: [{ id: { in: ids } }, { clientBillId: { in: ids } }] }, select: { id: true, clientBillId: true } }))
    .map((row) => ({ id: row.id, tillId: row.clientBillId })),
  bill_line: async (client, shopId, ids) => client.billItem.findMany({ where: { bill: { shopId }, id: { in: ids } }, select: { id: true } }),
  supplier_payment: async (client, shopId, ids) => (await client.financialLedger.findMany({ where: { shopId, sourceType: "supplier_payment", OR: [{ id: { in: ids } }, { sourceId: { in: ids } }] }, select: { id: true, sourceId: true } }))
    .map((row) => ({ id: row.id, tillId: row.sourceId })),
};

/** Says of two ids whether they name one record: true, false, or null when this server cannot tell. */
async function recordMatcher(client, shopId, kind, ids, deviceId) {
  const [records, names] = await Promise.all([
    SAVED_RECORDS[kind](client, shopId, ids),
    readIdNames(client, { shopId, deviceId, entityTypes: [kind], localIds: ids }),
  ]);
  const saved = new Set(records.map((record) => record.id));
  const place = (id) => {
    if (saved.has(id)) return id;
    const { serverId } = names(kind, id);
    if (serverId) return serverId;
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

async function compareRecords(client, shopId, first, second, deviceId) {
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
    const sameRecord = await recordMatcher(client, shopId, kind, [...new Set(ofKind.flatMap((pair) => [pair.one, pair.two]))], deviceId);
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
 * @param {string | null} [deviceId] - the till that sent it: its own ids mean its own records
 * @returns {Promise<{ outcome: string, fields: string[], version: number, firstEvent: object | null }>}
 *   `fields` names what differs, or what could not be compared. It never holds a value.
 */
export async function compareWithFirstSyncEvent(shopId, stored, event, deviceId = null) {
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
  const records = await compareRecords(db, shopId, first.records, second.records, deviceId);
  const changed = [
    ...differs(first.fields, second.fields),
    ...differs(first.whenBothNameIt, second.whenBothNameIt).filter((field) => first.whenBothNameIt[field] !== null && second.whenBothNameIt[field] !== null),
    ...records.changed,
  ];
  if (changed.length > 0) return answer(SYNC_EVENT_COMPARISON.CHANGED, changed);
  if (records.notKnown.length > 0) return answer(SYNC_EVENT_COMPARISON.ID_NOT_KNOWN, records.notKnown);
  return answer(SYNC_EVENT_COMPARISON.SAME);
}

/**
 * The saved bill, as the request that made it. Nothing changes these rows afterwards: a cancel
 * or a delete only marks the bill. The first request itself is no better evidence. A bill made
 * at the counter has none, and a synced one loses it when old events are cleaned up.
 *
 * What the server added is taken off again: loyalty from the discount, and a provider's own
 * reference from a payment. A line's name and HSN come from the product when it has one, so
 * they say nothing about what was sent.
 */
function requestOfSavedBill(bill) {
  return {
    payload: {
      ...bill,
      discount: subtractMoney(bill.discount, bill.loyaltyDiscount),
      loyaltyPointsToRedeem: bill.loyaltyPointsRedeemed,
      payments: bill.payments.map((payment) => ({
        mode: payment.mode,
        amount: payment.amount,
        retailPaymentIntentId: payment.retailPaymentIntentId,
        upiReference: payment.mode === "upi" && !payment.retailPaymentIntentId ? payment.providerReference : null,
      })),
    },
  };
}

/** The columns a saved bill must match before `compareWithSavedBill` could call this request the same. */
export function savedBillColumns(event) {
  const { billType, gstMode, buyerPaidAmount, creditAmount } = createBillIntent(event)?.fields ?? {};
  const rupees = (value) => (Number.isFinite(value) ? { gte: (value - 0.5) / 100, lt: (value + 0.5) / 100 } : undefined);
  return { billType, gstMode, buyerPaidAmount: rupees(buyerPaidAmount), creditAmount: rupees(creditAmount) };
}

const alike = (one, other) => JSON.stringify(one) === JSON.stringify(other);
/** For a detail that one copy may leave out: it counts when both name it. */
const contradicts = (one, other) => given(one) !== undefined && given(other) !== undefined && !alike(one, other);

/** The options on a line, in no order; `null` when one was since removed from the menu. */
function chosenOptions(addons) {
  if (addons.some(([option]) => !option)) return null;
  const quantities = new Map();
  for (const [option, quantity] of addons) quantities.set(option, (quantities.get(option) ?? 0) + quantity);
  return JSON.stringify([...quantities].sort());
}

function sameLine(saved, sent) {
  const packs = ["sellingUnitId", "sellingUnitCode"].map((key) => [saved.line[key], sent.line[key]]);
  // The server prices a line with options, or from a guest's order, by its own menu.
  const pricedHere = saved.line.addons.length > 0 || sent.line.guestOrder.some(Boolean);
  return ["quantity", "enteredUnit", "gstRate"].every((key) => saved.line[key] === sent.line[key])
    && (pricedHere || saved.line.rate === sent.line.rate)
    // The server cuts a discount above its line down to the line.
    && (saved.line.lineDiscount === sent.line.lineDiscount || (saved.free && sent.line.lineDiscount > saved.line.lineDiscount))
    && !contradicts(chosenOptions(saved.line.addons), chosenOptions(sent.line.addons))
    && !contradicts(saved.line.trackedUnitId, sent.line.trackedUnitId)
    // A pack goes by its id or its code, and the server fills one in when none is named.
    && (packs.some(([one, other]) => one && one === other) || !packs.some(([one, other]) => contradicts(one, other)))
    && (saved.lots.length === 0 || !sent.lots[0] || saved.lots.includes(sent.lots[0]));
}

/** Whether two lines sell one product: true, false, or null when this server cannot tell. */
function sameGoods(saved, sent, sameProduct) {
  if (saved.product && sent.product) return saved.product === sent.product || sameProduct(saved.product, sent.product);
  if (saved.product) return false;
  const named = saved.line.name === sent.line.name;
  if (!sent.product) return named && !contradicts(saved.line.hsn, sent.line.hsn);
  // An item typed in by hand, or a product that was since deleted for good.
  return named ? null : false;
}

const samePayment = (saved, sent) => saved.mode === sent.mode && saved.amount === sent.amount
  && !contradicts(saved.upiReference, sent.upiReference) && !contradicts(saved.intent, sent.intent);

/**
 * Gives every row of one list a row of its own in the other, or answers null when it cannot.
 * Neither keeps an order that means anything.
 */
function pairs(saved, sent, fits) {
  const takenBy = new Map();
  const place = (row, tried) => saved.some((candidate) => {
    if (tried.has(candidate) || !fits(candidate, row)) return false;
    tried.add(candidate);
    if (takenBy.has(candidate) && !place(takenBy.get(candidate), tried)) return false;
    takenBy.set(candidate, row);
    return true;
  });
  return saved.length === sent.length && sent.every((row) => place(row, new Set())) ? takenBy : null;
}

/** The batch the counter chose for a product. The server takes the last one named for it. */
function chosenLots(lines, products) {
  const lots = new Map(lines.flatMap((line, index) => (line.inventoryLotId ? [[products[index], line.inventoryLotId]] : [])));
  return products.map((product) => (lots.has(product) ? [lots.get(product)] : []));
}

const answer = (outcome, fields = []) => ({ outcome, fields: [...new Set(fields)].sort(), version: SYNC_EVENT_COMPARISON_VERSION });
const idsOf = ({ records }, kind) => records.filter((record) => record.kind === kind).map((record) => text(record.id));

/** The same for a return. Its amounts are stored negative, and nothing changes or cancels it once saved. */
async function compareWithSavedReturn(client, shopId, bill, event, deviceId) {
  const taken = ({ quantity, lineDiscount, ...item }) => ({ ...item, quantity: Math.abs(quantity), lineDiscount: Math.abs(lineDiscount) });
  const [saved, sent] = [createReturnIntent({ payload: { ...bill, items: bill.items.map(taken) } }), createReturnIntent(event)];
  if (!sent || bill.items.length === 0) return answer(SYNC_EVENT_COMPARISON.NO_LINES);

  const [original, movements] = await Promise.all([
    bill.returnOfBillId ? client.bill.findFirst({ where: { id: bill.returnOfBillId, shopId }, include: { items: true } }) : null,
    // One for each line of goods whose stock is kept: back on the shelf, or written off.
    client.stockLedger.findMany({ where: { shopId, billId: bill.id, action: { in: ["return", "damage"] } } }),
  ]);
  const [savedProducts, sentProducts] = [idsOf(saved, "product"), idsOf(sent, "product")];
  const savedLines = saved.fields.items.map((line, index) => ({ line, product: savedProducts[index], soldAs: bill.items[index].originalBillItemId, row: bill.items[index] }));
  const sentLines = sent.fields.items.map((line, index) => ({ line, product: sentProducts[index], soldAs: original ? findReturnedLine(original.items, getEventPayload(event).items[index])?.id : null }));

  const about = ({ records }) => records.filter(({ kind }) => kind !== "product")
    // A return without a customer of its own goes to the one on the bill.
    .map((record) => (record.kind === "customer" ? { ...record, id: given(record.id, original?.customerId) } : record));
  const records = await compareRecords(client, shopId, about(saved), about(sent), deviceId);
  const sameProduct = await recordMatcher(client, shopId, "product", [...new Set([...savedProducts, ...sentProducts].filter(Boolean))], deviceId);

  const movementsOf = (product) => movements.filter((movement) => product && movement.productId === product);
  /** Whether two lines give back the same: true, false, or null when this server cannot tell. */
  const sameLineBack = (one, other) => {
    if (one.line.quantity !== other.line.quantity) return false;
    if (one.soldAs && other.soldAs) return one.soldAs === other.soldAs;
    const goods = sameGoods(one, other, sameProduct);
    if (goods === false) return false;
    if (original) return null; // Sold on that bill, but on which line is no longer clear.
    const alikeInAll = one.line.rate === other.line.rate
      && !contradicts(one.line.enteredUnit, other.line.enteredUnit) && !contradicts(one.line.gstRate, other.line.gstRate)
      && (one.line.lineDiscount === other.line.lineDiscount || (one.row.lineTotal === 0 && other.line.lineDiscount > one.line.lineDiscount));
    if (!alikeInAll) return false;
    // A pack it does not have is taken for the usual one, so another pack here proves nothing.
    const pack = given(other.line.sellingUnitId, other.line.sellingUnitCode);
    return pack && !movementsOf(one.product).some((movement) => movement.sellingUnitId === pack) ? null : goods;
  };
  const lines = pairs(savedLines, sentLines, (one, other) => sameLineBack(one, other) !== false);
  // The line does not say that it was damaged. What became of its stock does.
  const stocked = lines ? [...lines].filter(([one]) => movementsOf(one.product).length > 0) : [];
  const sameEnd = (movement, [one, other]) => movement.productId === one.product
    && (other.line.damaged ? movement.action === "damage" : movement.action === "return" && movement.changeBaseQty === round2(Math.abs(one.row.quantityInBaseUnit)));

  const changed = [
    ...(contradicts(bill.refundMode, sent.fields.refundMode) ? ["refundMode"] : []),
    ...(contradicts(saved.fields.locationId, sent.fields.locationId) ? ["locationId"] : []),
    // The bill it was sold on decides these two.
    ...(original ? [] : ["gstMode", ...(bill.customerId ? [] : ["customerName"])].filter((field) => !alike(saved.fields[field], sent.fields[field]))),
    ...records.changed,
    ...(lines ? [] : ["items"]),
    ...(!lines || pairs(movements, stocked, sameEnd) ? [] : ["damaged"]),
  ];
  if (changed.length > 0) return answer(SYNC_EVENT_COMPARISON.CHANGED, changed);
  const notKnown = [...records.notKnown, ...(pairs(savedLines, sentLines, (one, other) => sameLineBack(one, other) === true) ? [] : ["items"])];
  return notKnown.length > 0 ? answer(SYNC_EVENT_COMPARISON.ID_NOT_KNOWN, notKnown) : answer(SYNC_EVENT_COMPARISON.SAME);
}

/**
 * Compares a copy of a bill with the bill that was saved, however each of them came.
 *
 * The till's queue and the counter's own request are built by different code, and each leaves
 * things out: the queue drops a serial number, a batch and a UPI reference, the counter names
 * the branch in a header. So the goods, the money, the customer and the kind of bill must be
 * alike, and any other detail counts when both name it. The keys are not compared: they are
 * how the bill was found, and the two ways write them differently.
 *
 * @param {object} client - the open transaction, or `db`
 * @param {object} event - what came now: `{ payload }`, with ids of the till or the server
 * @param {string | null} [deviceId] - the till that sent it: its own ids mean its own records
 */
export async function compareWithSavedBill(client, shopId, billId, event, deviceId = null) {
  const bill = await client.bill.findFirstOrThrow({
    where: { id: billId, shopId },
    include: { items: { include: { addons: true, lotAllocations: true } }, payments: true, giftCardTransactions: { where: { type: "redeem" }, include: { giftCard: true } } },
  });
  if (bill.billType === "sales_return") return compareWithSavedReturn(client, shopId, bill, event, deviceId);
  const [saved, sent] = [createBillIntent(requestOfSavedBill(bill)), createBillIntent(event)];
  if (!sent || bill.items.length === 0) return answer(SYNC_EVENT_COMPARISON.NO_LINES);

  const [savedProducts, sentProducts] = [idsOf(saved, "product"), idsOf(sent, "product")];
  const sentLots = chosenLots(sent.fields.items, sentProducts);
  const savedLines = saved.fields.items.map((line, index) => ({
    line,
    product: savedProducts[index],
    free: bill.items[index].lineTotal === 0,
    lots: bill.items.filter((item) => item.productId === savedProducts[index]).flatMap((item) => item.lotAllocations.map((lot) => lot.inventoryLotId)),
  }));
  const sentLines = sent.fields.items.map((line, index) => ({ line, product: sentProducts[index], lots: sentLots[index] }));

  const customer = await compareRecords(client, shopId, saved.records.filter(({ kind }) => kind === "customer"), sent.records.filter(({ kind }) => kind === "customer"), deviceId);
  const sameProduct = await recordMatcher(client, shopId, "product", [...new Set([...savedProducts, ...sentProducts].filter(Boolean))], deviceId);
  const sameItem = (atLeast) => (one, other) => sameLine(one, other) && atLeast.includes(sameGoods(one, other, sameProduct));

  // The last four of each card, which is all that is kept. One card may pay twice.
  const cards = (codes) => [...new Set(codes.filter(Boolean).map((code) => code.replace(/[^a-z0-9]/gi, "").slice(-4).toUpperCase()))].sort().join() || null;
  const savedCards = cards(bill.giftCardTransactions.map((row) => row.giftCard.codeLast4));
  const sentCards = cards(sent.fields.payments.map((payment) => payment.giftCard));
  const named = ({ fields, whenBothNameIt }) => ({
    locationId: fields.locationId,
    offer: fields.offer[0],
    loyaltyPointsToRedeem: fields.loyaltyPointsToRedeem || null,
    actualAmount: whenBothNameIt.actualAmount,
  });
  const [savedDetails, sentDetails] = [named(saved), named(sent)];

  const changed = [
    ...["billType", "gstMode", "discount", "waivedAmount", "buyerPaidAmount", "creditAmount"].filter((field) => !alike(saved.fields[field], sent.fields[field])),
    ...Object.keys(savedDetails).filter((field) => contradicts(savedDetails[field], sentDetails[field])),
    ...customer.changed,
    // With a customer on the bill the name is only how that customer is called today.
    ...(!bill.customerId && !alike(saved.fields.customerName, sent.fields.customerName) ? ["customerName"] : []),
    ...(pairs(savedLines, sentLines, sameItem([true, null])) ? [] : ["items"]),
    ...(pairs(saved.fields.payments, sent.fields.payments, samePayment) && !contradicts(savedCards, sentCards) ? [] : ["payments"]),
  ];
  if (changed.length > 0) return answer(SYNC_EVENT_COMPARISON.CHANGED, changed);
  const notKnown = [...customer.notKnown, ...(pairs(savedLines, sentLines, sameItem([true])) ? [] : ["items"])];
  return notKnown.length > 0 ? answer(SYNC_EVENT_COMPARISON.ID_NOT_KNOWN, notKnown) : answer(SYNC_EVENT_COMPARISON.SAME);
}
