import { AppError } from "../../middleware/error.js";
import { createAuditLog } from "../audit/audit.service.js";
import { compareWithSavedBill, SYNC_EVENT_COMPARISON } from "../sync/sync-event-intent.js";
import { readIdNames } from "../sync/sync-id-names.js";

// A bill's key says which bill a request means, not that it says the same thing. Every place
// that finds a saved bill by its key asks here before it answers with that bill: the lookup
// before a synced sale, the one inside the sale, and the one after two copies raced.

/** The key, or the till's own id, of a saved bill came with something else. Never retryable. */
export const BILL_KEY_REUSED = "BILL_KEY_REUSED";

const isReturn = (bill) => bill.billType === "sales_return";
const firstText = (...values) => values.find((value) => typeof value === "string" && value.trim())?.trim() ?? null;

/** What the owner needs to tell the two apart. No cost or profit: a cashier may see a review. */
function savedBillForReview(bill, comparison) {
  const pick = (row, keys) => Object.fromEntries(keys.map((key) => [key, row[key] ?? null]));
  return {
    ...pick(bill, ["id", "billNo", "billType", "status", "clientBillId", "customerId", "customerName", "gstMode", "discount", "waivedAmount", "grandTotal", "paidAmount", "creditAmount", "businessDate", "createdAt"]),
    ...(isReturn(bill) ? pick(bill, ["refundMode", "returnOfBillId"]) : {}),
    items: bill.items.map((item) => pick(item, ["productId", "name", "quantity", "enteredUnit", "ratePerRateUnit", "lineDiscount", "gstRate", "lineTotal"])),
    payments: bill.payments.map((payment) => pick(payment, ["mode", "amount"])),
    changed_fields: comparison.fields,
    comparison_version: comparison.version ?? null,
  };
}

// The till hides a message that is longer than 160 characters or says "payment" or "udhar".
function refuse(bill, message, comparison) {
  const error = new AppError(message, 409, BILL_KEY_REUSED);
  error.serverSnapshot = savedBillForReview(bill, comparison);
  throw error;
}

/** Which of the copy's own ids belong to another bill than the one it was matched with. */
async function idsOfAnotherBill(client, shopId, bill, payload, deviceId) {
  const inner = payload.bill ?? {};
  const clientBillId = firstText(payload.clientBillId, payload.client_bill_id, inner.clientBillId, inner.client_bill_id);
  const localBillId = firstText(payload.localBillId, payload.local_bill_id, inner.localBillId, inner.local_bill_id);
  const own = new Set([bill.id, bill.clientBillId]);
  const others = [...new Set([clientBillId, localBillId])].filter((id) => id && !own.has(id));
  if (others.length === 0) return [];

  const [names, bills] = await Promise.all([
    readIdNames(client, { shopId, deviceId, entityTypes: ["bill"], localIds: others }),
    client.bill.findMany({
      where: { shopId, id: { not: bill.id }, OR: [{ id: { in: others } }, { clientBillId: { in: others }, sourceDeviceId: bill.sourceDeviceId }] },
      select: { id: true, clientBillId: true },
    }),
  ]);
  const mapped = others.filter((id) => names("bill", id).serverId);
  for (const id of mapped) if (names("bill", id).serverId === bill.id) own.add(id);
  const taken = new Set([...mapped, ...bills.flatMap((row) => [row.id, row.clientBillId])].filter((id) => !own.has(id)));
  const wrong = [["clientBillId", clientBillId], ["localBillId", localBillId]].filter(([, id]) => taken.has(id)).map(([field]) => field);
  // Its client id is new here, and nothing else about it names this bill but the key.
  const isStranger = clientBillId && bill.clientBillId && !own.has(clientBillId) && !own.has(localBillId);
  return isStranger && !wrong.includes("clientBillId") ? ["clientBillId", ...wrong] : wrong;
}

/**
 * Passes when a request that reached a saved bill is that bill again, and throws
 * `BILL_KEY_REUSED` when it is something else. What cannot be compared passes, as it always
 * did, and leaves an audit entry.
 *
 * @param {object} client - the open transaction, or `db`
 * @param {object} bill - the saved bill, with `items` and `payments`
 * @param {object} copy
 * @param {object} copy.payload - the request as it came, before a sale guard priced its lines
 * @param {boolean} [copy.asReturn] - it asks for a return
 */
export async function assertCopyOfSavedBill(client, shopId, bill, { payload, asReturn = false, eventId = null, userId = null, deviceId = null }) {
  if (isReturn(bill) !== asReturn) {
    const [was, asked] = asReturn ? ["sale", "return"] : ["return", "sale"];
    refuse(bill, `This entry was already saved as ${was} ${bill.billNo}, so it cannot also be saved as a ${asked}. Check both before entering it again.`, { fields: ["billType"] });
  }

  const otherIds = await idsOfAnotherBill(client, shopId, bill, payload, deviceId);
  const comparison = await compareWithSavedBill(client, shopId, bill.id, { payload }, deviceId);
  if (otherIds.length > 0 || comparison.outcome === SYNC_EVENT_COMPARISON.CHANGED) {
    const fields = comparison.outcome === SYNC_EVENT_COMPARISON.CHANGED ? comparison.fields : [];
    refuse(
      bill,
      asReturn
        ? `This return was already saved as ${bill.billNo} with different details, so this copy was not saved. Check both before returning it again.`
        : `This bill was already saved as ${bill.billNo} with different details, so this copy was not saved. Check both before billing it again.`,
      { ...comparison, fields: [...new Set([...otherIds, ...fields])].sort() },
    );
  }
  if (comparison.outcome !== SYNC_EVENT_COMPARISON.SAME) {
    await createAuditLog({
      client,
      shopId,
      userId,
      deviceId,
      action: "BILL_COPY_NOT_COMPARED",
      entityType: "Bill",
      entityId: bill.id,
      metadata: { eventId, reason: comparison.outcome, fields: comparison.fields, comparisonVersion: comparison.version },
    });
  }
}
