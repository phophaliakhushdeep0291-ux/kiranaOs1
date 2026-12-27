import { dexieDB, rowMatchesCurrentScope, type PendingSyncEvent } from "@/lib/offline/db";
import { nowIso } from "@/lib/offline/context";
import { roundMoney } from "@/lib/money";
import { isLocalPurchaseOverride, ownsPurchaseStock, serverPurchaseMoney } from "@/features/core/purchases/sync-guards";
import { moveSizeStock } from "@/features/core/purchases/size-stock";
import { isRecord } from "@/features/core/sync/sync-types";

/** Operations whose optimistic purchase/stock rows are released once they settle. */
export const PURCHASE_OPERATIONS = new Set([
  "UPDATE_PURCHASE_BILL", "DELETE_PURCHASE_BILL", "RECORD_SUPPLIER_PAYMENT", "REVERSE_SUPPLIER_PAYMENT",
]);
const MARKERS = [
  "local_purchase_action", "localPurchaseAction", "local_purchase_override_at", "localPurchaseOverrideAt",
  "local_purchase_previous_keys", "localPurchasePreviousKeys", "local_purchase_operation_id", "local_purchase_operations",
  "local_purchase_base", "local_purchase_base_version", "local_purchase_stock_at", "local_purchase_stock_delta", "local_purchase_stock_op",
  "local_purchase_stock_size", "local_purchase_stock_size_delta",
];
const TABLES = ["purchase_bills", "inventory_movements"] as const;
type PurchaseTable = typeof TABLES[number];
type Row = Record<string, unknown>;

function identities(row: Row): string[] {
  return [row.id, row.local_id, row.localId, row.server_id, row.serverId]
    .filter((id): id is string => typeof id === "string" && Boolean(id));
}

function targets(event: PendingSyncEvent, table: PurchaseTable, row: Row): boolean {
  const payload = isRecord(event.payload) ? event.payload : {};
  const affected = Array.isArray(payload.affectedRows) ? payload.affectedRows.filter(isRecord) : [];
  const ids = new Set(identities(row));
  return affected.some((target) => target.tableName === table && identities(target).some((id) => ids.has(id)))
    || (table === "purchase_bills"
      ? [payload.purchaseHistoryId, payload.purchaseBillId, payload.localPurchaseHistoryId, payload.localPurchaseBillId]
      : [payload.stockLedgerId, payload.inventoryMovementId, payload.localMovementId])
      .some((id) => typeof id === "string" && ids.has(id));
}

/** Whether a row this till changed is still showing that change. */
function shows(row: Row, table: PurchaseTable, event: PendingSyncEvent): boolean {
  const shown = row.local_purchase_operations;
  return Array.isArray(shown) ? shown.includes(event.clientEventId) : targets(event, table, row);
}

/**
 * The row as the server has it, for a till whose edit or delete was refused.
 *
 * The figures in a refusal are the newest there are, unless the pull has already
 * brought a later version. They are used only on a row the refusal names: an edit can
 * hold two look-alike purchases, and the figures are those of one. Null when there
 * is nothing to go back to: a row changed by an earlier release, refused without figures.
 */
function serverCopy(row: Row, reviews: Row[]): Row | null {
  let copy = isRecord(row.local_purchase_base) ? row.local_purchase_base : null;
  for (const { server_snapshot: sent, server_version: version } of reviews) {
    if (!isRecord(sent) || Number(version) <= Number(row.local_purchase_base_version)) continue;
    const named = [sent.purchaseHistoryIds, sent.stockLedgerIds].flat();
    if (![...identities(row), row.sourceId].some((id) => id && named.includes(id))) continue;
    const money = serverPurchaseMoney(sent);
    if ("billAmount" in money) copy = { ...(copy ?? row), ...money };
  }
  return copy && { ...copy, id: row.id, local_id: row.local_id, server_id: row.server_id ?? copy.server_id };
}

/** Release the edit's marker. Undo its delta only while the local count still belongs to it. */
async function settleStock(row: Row, refused: boolean): Promise<void> {
  const productId = row.productId ?? row.product_id;
  if (!row.local_purchase_stock_at || typeof productId !== "string") return;
  const direct = await dexieDB.products.get(productId);
  const product = direct && rowMatchesCurrentScope(direct) ? direct
    : await dexieDB.products.filter((item) => rowMatchesCurrentScope(item) && identities(item).includes(productId)).first();
  if (!product || !ownsPurchaseStock(row, product)) return;
  const clean: typeof product = { ...product };
  delete clean.local_purchase_stock_op;
  if (refused) {
    const now = nowIso();
    clean.stockBaseQty = roundMoney(Number(product.stockBaseQty) - Number(row.local_purchase_stock_delta));
    if (row.local_purchase_stock_size) {
      clean.sellingUnits = moveSizeStock(product.sellingUnits, String(row.local_purchase_stock_size), -Number(row.local_purchase_stock_size_delta));
    }
    clean.updatedAt = clean.updated_at = now;
  }
  await dexieDB.products.put(clean);
}

/** A purchase operation updates two local projections as well as its primary entity.
 * Release them together, but only after every operation the row shows has settled.
 * Accepted ones leave the row as it is. If the server refused an edit or a delete,
 * the row goes back to the server's figures, so that the owner can make the change
 * again here; the refused one stays in review. The transaction prevents a new local
 * payment racing this cleanup.
 */
export async function acknowledgeCompletedPurchaseRows(): Promise<number> {
  let acknowledged = 0;
  await dexieDB.transaction("rw", [dexieDB.sync_outbox, dexieDB.sync_conflicts, dexieDB.products, dexieDB.purchase_bills, dexieDB.inventory_movements], async () => {
    const events = await dexieDB.sync_outbox.filter(rowMatchesCurrentScope).toArray();
    const purchaseEvents = events.filter((event) => PURCHASE_OPERATIONS.has(event.operation_type));
    if (!purchaseEvents.length) return;
    for (const tableName of TABLES) {
      const table = dexieDB.table(tableName);
      const rows = await table.filter(rowMatchesCurrentScope).toArray();
      for (const row of rows) {
        if (!isLocalPurchaseOverride(row)) continue;
        const related = purchaseEvents.filter((event) => shows(row, tableName, event));
        // Waiting and failed operations still own their optimistic changes.
        if (!related.length || related.some((event) => event.status !== "SYNCED" && event.status !== "CONFLICT")) continue;
        // Also preserve a separate stock mutation on the same physical row.
        if (events.some((event) => event.status !== "SYNCED" && !PURCHASE_OPERATIONS.has(event.operation_type) && identities(row).includes(event.entity_id))) continue;
        let released: Row | null = row;
        const conflicts = related.filter((event) => event.status === "CONFLICT");
        if (conflicts.length) {
          // A refused payment is money that has left the shop: it stays on the bill
          // until a person decides, unless an edit or delete was refused as well.
          const refused = conflicts.filter((event) => event.operation_type.endsWith("_PURCHASE_BILL")).map((event) => event.clientEventId);
          if (!refused.length) continue;
          const reviews = await dexieDB.sync_conflicts.filter((review) => rowMatchesCurrentScope(review) && refused.includes(String(review.source_event_id))).toArray();
          released = serverCopy(row, reviews.sort((a, b) => Number(a.server_version) - Number(b.server_version)));
          if (!released) continue;
        } else {
          const marker = row.local_purchase_operation_id;
          const overrideAt = Date.parse(String(row.local_purchase_override_at ?? row.localPurchaseOverrideAt ?? ""));
          const proof = related.some((event) => marker
            ? marker === event.clientEventId
            : Number.isFinite(overrideAt) && Date.parse(event.last_attempt_at ?? "") >= overrideAt);
          if (!proof) continue;
        }
        await settleStock(row, conflicts.length > 0);
        const clean: Row = { ...released, sync_status: "synced" };
        for (const key of MARKERS) delete clean[key];
        await table.put(clean);
        acknowledged += 1;
      }
    }
  });
  return acknowledged;
}

/**
 * Refused edits and deletes the owner may clear from review, by change id: the
 * purchase is back on the server's figures, so nothing is lost with them. While a row
 * still shows one, the release above needs it to know that it was refused. A refused
 * payment or new purchase never qualifies: the server does not have that money or stock.
 */
export async function clearablePurchaseRefusals(): Promise<Set<unknown>> {
  let refused = (await dexieDB.sync_outbox.filter(rowMatchesCurrentScope).toArray())
    .filter((event) => event.status === "CONFLICT" && event.operation_type.endsWith("_PURCHASE_BILL"));
  if (refused.length) for (const tableName of TABLES) {
    const rows: Row[] = await dexieDB.table(tableName).filter((row) => rowMatchesCurrentScope(row) && isLocalPurchaseOverride(row)).toArray();
    refused = refused.filter((event) => !rows.some((row) => shows(row, tableName, event)));
  }
  return new Set(refused.map((event) => event.clientEventId));
}
