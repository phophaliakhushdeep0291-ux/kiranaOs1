// What one posting costs: node stage-posting.mjs <database> <counted|timed>
//
// Every shape goes through the sync push a till uses, so the posting is the real one inside its
// real transaction. `period check once` and the present code take turns, one event each.
import fs from "node:fs";
import { flags, load, openApp, summary, tally, withFlags } from "./app.mjs";

const [name, mode] = process.argv.slice(2);
const counted = mode === "counted";
const { db, wire, close } = await openApp(name, { counted });
const { pushOfflineActions } = await import("../../src/modules/sync/sync.service.js");
const RUNS = counted ? 1 : Number(process.env.LEDGER_COST_RUNS || 50);

const [{ shopId, products, customers }] = await db.$queryRawUnsafe(`SELECT * FROM lc_shop WHERE n = 0`);
const owner = await db.user.findFirstOrThrow({ where: { shopId, role: "owner" } });
const user = { userId: owner.id, role: "owner", shopId, deviceId: "till-1" };
const ownerPin = "1234"; // the synthetic owner's, from tests/integration/factories.js
let serial = Date.now();
const local = (kind) => `${kind}_${(serial += 1)}`;

const event = (type, entity, id, payload) => ({ eventId: `event-${id}`, clientEventId: `event-${id}`, type, operation_type: type, entity_type: entity, entity_id: id, ownerPin, payload });
const line = (gst, extra = {}) => ({ productId: products[serial % products.length], name: "Synthetic", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 105, gstRate: gst, lineDiscount: 0, ...extra });
const bill = ({ gst = 0, udhar = false } = {}) => {
  const id = local("bill");
  return event("CREATE_BILL", "bill", id, { localBillId: id, clientBillId: id, idempotencyKey: `sale:${id}`, billType: "normal_sale", gstMode: gst ? "inclusive" : "none", items: [line(gst)],
    ...(udhar ? { customerId: customers[serial % customers.length], payments: [{ mode: "credit", amount: 105 }], creditAmount: 105, buyerPaidAmount: 0 } : { payments: [{ mode: "cash", amount: 105 }] }) });
};
const buy = () => {
  const id = local("stock_purchase"); const productId = products[serial % products.length];
  return event("STOCK_PURCHASE", "inventory_movement", id, { movementId: id, clientMovementId: id, idempotencyKey: `stock-purchase:${id}`, productId, quantity: 2, enteredUnit: "piece", supplierName: "Supplier 1", invoiceNumber: id, billAmount: 1000,
    purchasePaymentStatus: "partial", purchasePaidAmount: 300, purchaseDueAmount: 700, purchasePaymentMode: "cash" });
};
const pay = (purchaseHistoryId) => { const id = local("supplier_payment"); return event("RECORD_SUPPLIER_PAYMENT", "payment", id, { purchaseHistoryId, paymentId: id, amount: 100, mode: "upi", reference: null, paidAt: new Date().toISOString() }); };
const reverse = (paymentId) => event("REVERSE_SUPPLIER_PAYMENT", "payment", local("reversal"), { paymentId, reason: "Synthetic", ownerPin });
const giveBack = (sold) => { const id = local("return"); return event("SALE_RETURN", "bill", id, { localBillId: id, clientBillId: id, idempotencyKey: `return:${id}`, returnOfBillId: sold.id, originalBillId: sold.id, refundMode: "cash", gstMode: "inclusive", customerId: null, ownerPin, reason: null,
  items: [{ ...line(5), productId: sold.items[0].productId, originalBillItemId: sold.items[0].id, damaged: false }] }); };

let stalls = 0;
async function push(sent) {
  let [result] = (await pushOfflineActions(shopId, [sent], user)).results;
  // On a machine that stalls, a transaction can run out of its five seconds. A till sends the event
  // again, and so does this. That run is not timed, and the evidence says how many there were.
  for (let again = 0; again < 3 && result.status !== "synced" && result.result?.retryable; again += 1) {
    stalls += 1;
    [result] = (await pushOfflineActions(shopId, [sent], user)).results;
  }
  if (result.status !== "synced") throw new Error(`ledger-cost: ${sent.type} was not saved: ${JSON.stringify(result).slice(0, 600)}`);
  return result;
}

/** Each shape uses what an earlier one left: the payment pays the purchase, the reversal undoes the payment, the return takes back the sale. */
const SHAPES = {
  cashBill: { what: "Cash bill without GST", make: () => bill() },
  cashBillGst: { what: "Cash bill with GST", make: () => bill({ gst: 5 }), left: async (last, sent, result) => { last.sold = await db.bill.findUniqueOrThrow({ where: { id: result.serverBillId ?? result.billId ?? result.serverId }, include: { items: true } }); } },
  udharBill: { what: "Udhar bill with GST", make: () => bill({ gst: 5, udhar: true }) },
  purchase: { what: "Purchase, 30% paid in cash", make: () => buy(), left: (last, sent, result) => { last.purchaseId = result.purchaseHistoryId; } },
  supplierPayment: { what: "Supplier payment", make: (last) => pay(last.purchaseId), left: (last, sent) => { last.paymentId = sent.payload.paymentId; } },
  reversal: { what: "Reversal of a supplier payment", make: (last) => reverse(last.paymentId) },
  saleReturn: { what: "Return of a cash bill with GST", make: (last) => giveBack(last.sold) },
};

const out = {}; const loads = [];
let posting = null;
flags.onPosting = (rows) => {
  const from = counted ? wire.position() : performance.now();
  parts = {}; part = null;
  return () => { flags.onPart(null); posting = { rows: rows.length, dates: new Set(rows.map((row) => +new Date(row.businessDate))).size, from, to: counted ? wire.position() : performance.now(), parts }; };
};
// Statements of a posting run one after the other, so the time from one part's start to the next's is that part's.
let parts = {}; let part = null; let since = 0;
flags.onPart = (next) => {
  const now = performance.now();
  if (part) parts[part] = (parts[part] ?? 0) + now - since;
  part = next; since = now;
};

const first = {}; // first use of everything, neither counted nor timed
for (const spec of Object.values(SHAPES)) { const sent = spec.make(first); await spec.left?.(first, sent, await push(sent)); }
const keep = {}; const last = { baseline: {}, periodOnce: {} };
for (let run = 0; run < RUNS; run += 1) {
  loads.push(load()[0]);
  for (const [key, spec] of Object.entries(SHAPES)) for (const periodOnce of run % 2 ? [true, false] : [false, true]) {
    const variant = periodOnce ? "periodOnce" : "baseline";
    const sent = spec.make(last[variant]); let result;
    const flag = periodOnce ? { periodOnce } : {};
    if (counted) {
      const { statements } = await withFlags(flag, () => wire.record(async () => { result = await push(sent); }));
      (out[key] ??= { what: spec.what, ledgerRows: posting.rows, businessDates: posting.dates, variants: {} }).variants[variant] = {
        wholeRequest: tally(statements), posting: tally(statements.slice(posting.from, posting.to)),
        ...(key === "cashBillGst" ? { statementsInOrder: statements.slice(posting.from, posting.to).map((row) => `${row.kind}: ${row.sql.replace(/^(SELECT) .* (FROM)/, "$1 … $2").slice(0, 110)}`) } : {}),
      };
    } else {
      const start = performance.now(); const before = stalls;
      result = await withFlags(flag, () => push(sent));
      const total = performance.now() - start;
      const slot = (keep[key] ??= {})[variant] ??= { posting: [], total: [], parts: {} };
      if (stalls === before) {
        slot.posting.push(posting.to - posting.from); slot.total.push(total);
        for (const [name, time] of Object.entries(posting.parts)) (slot.parts[name] ??= []).push(time);
      }
    }
    await spec.left?.(last[variant], sent, result);
  }
}
if (!counted) {
  for (const [key, variants] of Object.entries(keep)) out[key] = { what: SHAPES[key].what, variants: Object.fromEntries(Object.entries(variants).map(([variant, slot]) => [variant, { posting: summary(slot.posting), parts: Object.fromEntries(Object.entries(slot.parts).map(([name, times]) => { const { medianMs, p95Ms } = summary(times); return [name, { medianMs, p95Ms }]; })), wholeRequest: summary(slot.total) }])) };
  out.load = { min: Math.min(...loads), max: Math.max(...loads) };
  out.sentAgainAfterAStall = stalls;
}
// How close the synthetic rows are to the ones the application has just written.
if (counted) {
  const widths = await db.$queryRawUnsafe(`SELECT "sourceType" || ':' || "entryType" AS kind, round(avg(pg_column_size(l.*)) FILTER (WHERE "createdAt" < now() - interval '6 hours'))::int AS synthetic, round(avg(pg_column_size(l.*)) FILTER (WHERE "createdAt" >= now() - interval '6 hours'))::int AS application
    FROM "FinancialLedger" l WHERE "shopId" = $1 GROUP BY 1 HAVING count(*) FILTER (WHERE "createdAt" >= now() - interval '6 hours') > 0 AND count(*) FILTER (WHERE "createdAt" < now() - interval '6 hours') > 0 ORDER BY 1`, shopId);
  out.rowWidthBytes = Object.fromEntries(widths.map((row) => [row.kind, { synthetic: row.synthetic, application: row.application }]));
}
fs.writeFileSync(process.env.LEDGER_COST_OUT, JSON.stringify(out, null, 2));
await close();
