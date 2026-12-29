import { billReadIdentityKeys, firstString } from "@/lib/offline/read-indexes";
import { roundMoney } from "@/lib/money";
import type { Table } from "dexie";
import {
  dexieDB,
  offlineDB,
  rowMatchesCurrentScope,
  type PendingSyncEvent,
} from "@/lib/offline/db";
import { getOfflineScope, nowIso } from "@/lib/offline/context";
import {
  writeInstantCache,
  pruneRecentRows,
} from "@/lib/offline/instant-cache";
import type { Bill, SyncPushEventResult } from "@/types/api";

const FINANCIAL_TABLES = [
  "bills",
  "bill_items",
  "payments",
  "customer_ledger",
  "inventory_movements",
] as const;

type MutableRow = Record<string, unknown>;

function isRecord(value: unknown): value is MutableRow {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getStringFrom(record: unknown, keys: string[]): string | undefined {
  return isRecord(record) ? firstString(record, keys) : undefined;
}

function getArrayFrom(record: unknown, keys: string[]): MutableRow[] {
  if (!isRecord(record)) return [];
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value.filter(isRecord);
  }
  return [];
}

function getNumberFrom(record: unknown, keys: string[]): number | undefined {
  if (!isRecord(record)) return undefined;
  for (const key of keys) {
    const value = record[key];
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}
function readMoney(record: unknown, keys: string[], fallback = 0): number {
  const value = getNumberFrom(record, keys);
  return value === undefined ? fallback : roundMoney(value);
}

function paymentMode(payment: unknown): string {
  return isRecord(payment) ? String(payment.mode ?? "").toLowerCase() : "";
}

function isCreditPayment(payment: unknown): boolean {
  return paymentMode(payment) === "credit";
}

function sumPayments(payments: unknown[], credit: boolean): number {
  return roundMoney(
    payments
      .filter((payment) => isCreditPayment(payment) === credit)
      .reduce<number>((sum, payment) => sum + readMoney(payment, ["amount"], 0), 0),
  );
}

function billTotal(record: unknown): number {
  return readMoney(record, ["grandTotal", "grand_total", "totalAmount", "total_amount", "netAmount", "net_amount", "actualAmount", "actual_amount"], 0);
}

function billCreditAmount(record: unknown, payments: unknown[] = []): number {
  return readMoney(record, ["creditAmount", "credit_amount", "dueAmount", "due_amount"], sumPayments(payments, true));
}

function billPaidAmount(record: unknown, payments: unknown[] = []): number {
  return readMoney(record, ["paidAmount", "paid_amount", "buyerPaidAmount", "buyer_paid_amount"], sumPayments(payments, false));
}

function shouldProtectLocalUdhar(
  localBill: MutableRow | undefined,
  serverBill: MutableRow,
  serverPayments: MutableRow[],
): boolean {
  if (!localBill) return false;
  const localPayments = Array.isArray(localBill.payments) ? localBill.payments : [];
  const localCredit = billCreditAmount(localBill, localPayments);
  if (localCredit <= 0) return false;

  const total = billTotal(serverBill) || billTotal(localBill);
  const serverCredit = billCreditAmount(serverBill, serverPayments);
  const serverPaid = billPaidAmount(serverBill, serverPayments);
  const serverHasCreditPayment = serverPayments.some(isCreditPayment);

  return (
    serverCredit <= 0.009 ||
    serverPaid >= Math.max(0, total - 0.009) ||
    serverHasCreditPayment
  );
}

function localUdharIntegrityFields(localBill: MutableRow | undefined): MutableRow {
  if (!localBill) return {};
  const localPayments = Array.isArray(localBill.payments) ? localBill.payments : [];
  const paidAmount = billPaidAmount(localBill, localPayments);
  const creditAmount = billCreditAmount(localBill, localPayments);
  const total = billTotal(localBill);
  return {
    paidAmount,
    paid_amount: paidAmount,
    buyerPaidAmount: paidAmount,
    buyer_paid_amount: paidAmount,
    creditAmount,
    credit_amount: creditAmount,
    dueAmount: roundMoney(Math.max(0, total - paidAmount)),
    due_amount: roundMoney(Math.max(0, total - paidAmount)),
    paymentStatus: creditAmount > 0 ? (paidAmount > 0 ? "partial" : "credit") : "paid",
    payment_status: creditAmount > 0 ? (paidAmount > 0 ? "partial" : "credit") : "paid",
  };
}

const UNSYNCED_BILL_STATUSES = new Set([
  "local_only",
  "pending_sync",
  "syncing",
  "failed",
  "conflict",
  "draft",
]);

function readBooleanFrom(record: unknown, keys: string[]): boolean | undefined {
  if (!isRecord(record)) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true") return true;
      if (normalized === "false") return false;
    }
  }
  return undefined;
}

export function isBillSynced(bill: Record<string, unknown>): boolean {
  const explicit = readBooleanFrom(bill, ["isSynced", "is_synced"]);
  if (explicit !== undefined) return explicit;
  const syncStatus = String(bill.sync_status ?? "").toLowerCase();
  const status = String(bill.status ?? "").toLowerCase();
  if (UNSYNCED_BILL_STATUSES.has(syncStatus)) return false;
  if (UNSYNCED_BILL_STATUSES.has(status)) return false;
  return true;
}

/**
 * A "merged twin" is the local optimistic bill row after its server copy has
 * synced back: reconcile stamps merged_into_id (and deleted_at) on it. It is a
 * sync artifact, NOT a user-deleted bill, so it must never appear in the recycle
 * bin. Financial aggregation, reports, and sales already exclude merged_into_id;
 * this predicate lets the Bills recycle-bin view apply the same rule.
 */
export function isMergedBillTwin(bill: Record<string, unknown>): boolean {
  const mergedInto = typeof bill.merged_into_id === "string"
    ? bill.merged_into_id
    : typeof bill.mergedIntoId === "string" ? bill.mergedIntoId : null;
  if (!mergedInto) return false;
  // A row can never be a twin of ITSELF. The surviving row can inherit this marker
  // from the tombstone it replaced (same id), and treating that as "merged away"
  // would hide a real bill from the list.
  //
  // Only the row's OWN keys count as "itself" — NOT server_id. A genuine tombstone is
  // stamped with server_id AND merged_into_id both set to the surviving row's server id
  // (see tombstoneMergedRow), so counting server_id here rejected every real twin and
  // put a phantom "deleted" bill in the recycle bin for every synced bill.
  const self = [bill.id, bill.local_id].filter((v) => typeof v === "string");
  return !self.includes(mergedInto);
}

export function withBillSyncFlag<T extends object>(bill: T): T & { isSynced: boolean; is_synced: boolean } {
  const synced = isBillSynced(bill as Record<string, unknown>);
  return {
    ...bill,
    isSynced: synced,
    is_synced: synced,
  };
}

function normalizeBillSignatureText(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function getBillTotalForSignature(bill: Record<string, unknown>): string | undefined {
  const amount = getNumberFrom(bill, [
    "grandTotal",
    "grand_total",
    "totalAmount",
    "total_amount",
    "netAmount",
    "net_amount",
  ]);
  return amount === undefined ? undefined : amount.toFixed(2);
}

function getBillCreatedBucket(bill: Record<string, unknown>): string | undefined {
  const created = getStringFrom(bill, ["createdAt", "created_at", "billDate", "bill_date"]);
  if (!created) return undefined;
  const time = new Date(created).getTime();
  if (!Number.isFinite(time)) return created.slice(0, 16);
  // Five-minute buckets are tight enough to catch local->server echoes without
  // hiding genuine repeated purchases later in the day.
  return String(Math.floor(time / (5 * 60 * 1000)));
}

function billItemSignature(bill: Record<string, unknown>): string | undefined {
  const items = getArrayFrom(bill, ["items", "billItems", "bill_items"]);
  if (items.length === 0) return undefined;
  return items
    .map((item) => {
      const name = normalizeBillSignatureText(getStringFrom(item, ["name", "productName", "product_name"]));
      const product = normalizeBillSignatureText(getStringFrom(item, ["productId", "product_id", "product_local_id"]));
      const qty = getNumberFrom(item, ["quantity", "qty"])?.toFixed(3) ?? "";
      const rate = getNumberFrom(item, ["ratePerRateUnit", "rate_per_rate_unit", "rate", "price"])?.toFixed(2) ?? "";
      return `${product || name}:${qty}:${rate}`;
    })
    .sort()
    .join(";");
}

function billCurrency(bill: Record<string, unknown>): string {
  // Bills created before market snapshots were introduced are INR.
  return getStringFrom(bill, ["currencyCode", "currency_code"]) ?? "INR";
}

function billContentSignature(bill: Record<string, unknown>): string | undefined {
  const total = getBillTotalForSignature(bill);
  const createdBucket = getBillCreatedBucket(bill);
  const items = billItemSignature(bill);
  if (!total || !createdBucket || !items) return undefined;
  const customer = normalizeBillSignatureText(
    getStringFrom(bill, ["customerId", "customer_id", "customerName", "customer_name", "customerMobile", "customer_mobile"]),
  );
  const billType = normalizeBillSignatureText(getStringFrom(bill, ["billType", "bill_type"]));
  return [billCurrency(bill), createdBucket, billType, customer, total, items].join("|");
}

function sameOptionalScope(left: Record<string, unknown>, right: Record<string, unknown>, key: string): boolean {
  const leftValue = getStringFrom(left, [key]);
  const rightValue = getStringFrom(right, [key]);
  return !leftValue || !rightValue || leftValue === rightValue;
}

function billTimeDistanceMinutes(left: Record<string, unknown>, right: Record<string, unknown>): number {
  const leftCreated = getStringFrom(left, ["createdAt", "created_at", "billDate", "bill_date"]);
  const rightCreated = getStringFrom(right, ["createdAt", "created_at", "billDate", "bill_date"]);
  if (!leftCreated || !rightCreated) return Number.POSITIVE_INFINITY;
  const leftTime = new Date(leftCreated).getTime();
  const rightTime = new Date(rightCreated).getTime();
  if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime)) return Number.POSITIVE_INFINITY;
  return Math.abs(leftTime - rightTime) / 60_000;
}

function sameMoney(left: number | undefined, right: number | undefined): boolean {
  if (left === undefined || right === undefined) return true;
  return Math.abs(roundMoney(left) - roundMoney(right)) < 0.005;
}

function customerEchoKey(bill: Record<string, unknown>): string {
  return normalizeBillSignatureText(
    getStringFrom(bill, [
      "customerId",
      "customer_id",
      "customerName",
      "customer_name",
      "customerMobile",
      "customer_mobile",
      "mobile",
    ]),
  );
}

function customerMobileKey(bill: Record<string, unknown>): string {
  return normalizeBillSignatureText(getStringFrom(bill, ["customerMobile", "customer_mobile", "mobile"]));
}

function hasPendingLocalBillIdentity(bill: Record<string, unknown>): boolean {
  const billNo = normalizeBillSignatureText(getStringFrom(bill, ["billNo", "billNumber", "bill_no", "number"]));
  const id = normalizeBillSignatureText(getStringFrom(bill, ["id", "local_id", "localId", "clientBillId", "client_bill_id"]));
  return billNo.startsWith("pending") || id.includes("local") || id.includes("pending");
}

export function isLikelySyncedCopyOfPendingBill(
  pendingBill: Record<string, unknown>,
  syncedBill: Record<string, unknown>,
): boolean {
  if (isBillSynced(pendingBill) || !isBillSynced(syncedBill)) return false;
  if (!sameOptionalScope(pendingBill, syncedBill, "tenant_id")) return false;
  if (!sameOptionalScope(pendingBill, syncedBill, "store_id")) return false;
  if (billCurrency(pendingBill) !== billCurrency(syncedBill)) return false;

  const pendingTotal = getNumberFrom(pendingBill, ["grandTotal", "grand_total", "totalAmount", "total_amount", "netAmount", "net_amount"]);
  const syncedTotal = getNumberFrom(syncedBill, ["grandTotal", "grand_total", "totalAmount", "total_amount", "netAmount", "net_amount"]);
  if (!sameMoney(pendingTotal, syncedTotal)) return false;
  if (!sameMoney(getNumberFrom(pendingBill, ["paidAmount", "paid_amount"]), getNumberFrom(syncedBill, ["paidAmount", "paid_amount"]))) return false;
  if (!sameMoney(getNumberFrom(pendingBill, ["creditAmount", "credit_amount", "dueAmount", "due_amount"]), getNumberFrom(syncedBill, ["creditAmount", "credit_amount", "dueAmount", "due_amount"]))) return false;

  const pendingCustomer = customerEchoKey(pendingBill);
  const syncedCustomer = customerEchoKey(syncedBill);
  const pendingMobile = customerMobileKey(pendingBill);
  const syncedMobile = customerMobileKey(syncedBill);
  if (pendingMobile && syncedMobile && pendingMobile !== syncedMobile) return false;
  if (pendingCustomer && syncedCustomer && pendingCustomer !== syncedCustomer) return false;

  const pendingSignature = billContentSignature(pendingBill);
  const syncedSignature = billContentSignature(syncedBill);
  if (pendingSignature && syncedSignature) return pendingSignature === syncedSignature;

  return hasPendingLocalBillIdentity(pendingBill) && billTimeDistanceMinutes(pendingBill, syncedBill) <= 90;
}

function getServerEntityFromPushResult(
  result: SyncPushEventResult,
): MutableRow {
  const candidates = [
    result.bill,
    result.entity,
    result.result,
    isRecord(result.result) ? result.result.bill : undefined,
    isRecord(result.result) ? result.result.entity : undefined,
    isRecord(result.result) ? result.result.data : undefined,
    result.data,
    isRecord(result.data) ? result.data.bill : undefined,
  ];

  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const hasBillShape =
      getStringFrom(candidate, [
        "id",
        "billId",
        "bill_id",
        "server_id",
        "serverId",
        "billNo",
        "billNumber",
        "bill_no",
      ]) ||
      Array.isArray(candidate.items) ||
      Array.isArray(candidate.bill_items) ||
      Array.isArray(candidate.payments);
    if (hasBillShape) return candidate;
  }
  return {};
}

function getServerBillId(
  result: SyncPushEventResult,
  serverBill: MutableRow,
): string | undefined {
  return (
    getStringFrom(result, [
      "serverBillId",
      "server_bill_id",
      "billId",
      "bill_id",
      "server_id",
      "serverId",
      "entity_id",
      "entityId",
      "id",
    ]) ??
    getStringFrom(serverBill, [
      "id",
      "server_id",
      "serverId",
      "billId",
      "bill_id",
    ])
  );
}

function getLocalBillId(
  event: PendingSyncEvent,
  result: SyncPushEventResult,
  serverBill: MutableRow,
): string {
  return (
    getStringFrom(event.payload, [
      "localBillId",
      "local_bill_id",
      "clientBillId",
      "client_bill_id",
    ]) ??
    getStringFrom(result, [
      "localBillId",
      "local_bill_id",
      "local_id",
      "localId",
    ]) ??
    getStringFrom(serverBill, [
      "localBillId",
      "local_bill_id",
      "local_id",
      "localId",
    ]) ??
    event.entity_id
  );
}

function getBillNo(serverBill: MutableRow, localBill: MutableRow | undefined) {
  return (
    getStringFrom(serverBill, ["billNo", "billNumber", "bill_no", "number"]) ??
    getStringFrom(localBill, ["billNo", "billNumber", "bill_no", "number"])
  );
}

function getCreatedAt(server: MutableRow, local?: MutableRow) {
  return (
    getStringFrom(server, ["createdAt", "created_at"]) ??
    getStringFrom(local, ["createdAt", "created_at"]) ??
    nowIso()
  );
}

function getUpdatedAt(server: MutableRow, local?: MutableRow) {
  return (
    getStringFrom(server, ["updatedAt", "updated_at"]) ??
    getStringFrom(local, ["updatedAt", "updated_at"]) ??
    nowIso()
  );
}

function normalizeSyncedBill(
  localBill: MutableRow | undefined,
  existingServerBill: MutableRow | undefined,
  serverBill: MutableRow,
  localBillId: string,
  serverBillId: string,
): MutableRow {
  const scope = getOfflineScope();
  const billNo = getBillNo(serverBill, localBill ?? existingServerBill);
  const serverItems = getArrayFrom(serverBill, [
    "items",
    "billItems",
    "bill_items",
  ]);
  const serverPayments = getArrayFrom(serverBill, [
    "payments",
    "billPayments",
    "bill_payments",
  ]);
  const localItems = Array.isArray(localBill?.items) ? localBill.items : [];
  const localPayments = Array.isArray(localBill?.payments)
    ? localBill.payments
    : [];
  const serverStatus = getStringFrom(serverBill, ["status"]);
  const localStatus = getStringFrom(localBill, ["status"]);
  const nextStatus =
    serverStatus ??
    (localStatus === "pending_sync"
      ? "completed"
      : (localStatus ?? "completed"));
  const protectUdhar = shouldProtectLocalUdhar(localBill, serverBill, serverPayments);
  const safePayments = protectUdhar ? localPayments : (serverPayments.length > 0 ? serverPayments : localPayments);
  const udharFields = protectUdhar ? localUdharIntegrityFields(localBill) : {};

  return {
    ...(localBill ?? {}),
    ...(existingServerBill ?? {}),
    ...serverBill,
    id: serverBillId,
    local_id: localBillId,
    server_id: serverBillId,
    billNo,
    billNumber:
      getStringFrom(serverBill, [
        "billNumber",
        "billNo",
        "bill_no",
        "number",
      ]) ?? billNo,
    status: nextStatus,
    createdAt:
      getStringFrom(serverBill, ["createdAt", "created_at"]) ??
      getStringFrom(localBill, ["createdAt", "created_at"]),
    updatedAt: getUpdatedAt(serverBill, localBill),
    created_at: getCreatedAt(serverBill, localBill),
    updated_at: getUpdatedAt(serverBill, localBill),
    deleted_at: null,
    deletedAt: null,
    tenant_id:
      getStringFrom(serverBill, ["tenant_id", "tenantId"]) ??
      getStringFrom(localBill, ["tenant_id", "tenantId"]) ??
      scope.tenant_id,
    store_id:
      getStringFrom(serverBill, ["store_id", "storeId"]) ??
      getStringFrom(localBill, ["store_id", "storeId"]) ??
      scope.store_id,
    device_id:
      getStringFrom(localBill, ["device_id", "deviceId"]) ?? scope.device_id,
    sync_status: "synced",
    isSynced: true,
    is_synced: true,
    clientBillId:
      getStringFrom(serverBill, ["clientBillId", "client_bill_id"]) ??
      getStringFrom(localBill, ["clientBillId", "client_bill_id"]) ??
      localBillId,
    client_bill_id:
      getStringFrom(serverBill, ["client_bill_id", "clientBillId"]) ??
      getStringFrom(localBill, ["client_bill_id", "clientBillId"]) ??
      localBillId,
    localBillId,
    local_bill_id: localBillId,
    idempotency_key:
      getStringFrom(serverBill, ["idempotency_key", "idempotencyKey"]) ??
      getStringFrom(localBill, ["idempotency_key", "idempotencyKey"]),
    idempotencyKey:
      getStringFrom(serverBill, ["idempotencyKey", "idempotency_key"]) ??
      getStringFrom(localBill, ["idempotencyKey", "idempotency_key"]),
    version:
      getNumberFrom(serverBill, ["version", "server_version"]) ??
      getNumberFrom(localBill, ["version"]) ??
      1,
    items: serverItems.length > 0 ? serverItems : localItems,
    payments: safePayments,
    ...udharFields,
  };
}

async function putIdMapping(
  entityType: string,
  localId?: string,
  serverId?: string,
): Promise<void> {
  if (!localId || !serverId || localId === serverId) return;
  const scope = getOfflineScope();
  await dexieDB.id_mappings.put({
    local_id: localId,
    server_id: serverId,
    entity_type: entityType,
    tenant_id: scope.tenant_id,
    store_id: scope.store_id,
    updated_at: nowIso(),
  });
}

async function getRowsByBillId(
  tableName: (typeof FINANCIAL_TABLES)[number],
  billId: string,
): Promise<MutableRow[]> {
  const table = dexieDB.table(tableName) as Table<MutableRow, string>;
  const rows = new Map<string, MutableRow>();
  const add = (items: MutableRow[]) =>
    items.forEach((item) => {
      const id = getStringFrom(item, ["id"]);
      if (id) rows.set(id, item);
    });
  const batches = await Promise.all(["bill_id", "billId", "reference_id"].map((field) => table
    .where(field).equals(billId).filter(rowMatchesCurrentScope).toArray().catch(() => [])));
  batches.forEach(add);
  return [...rows.values()];
}

function tombstoneMergedRow(row: MutableRow, serverId: string): MutableRow {
  const now = nowIso();
  return {
    ...row,
    server_id: serverId,
    merged_into_id: serverId,
    sync_status: "synced",
    isSynced: true,
    is_synced: true,
    deleted_at: now,
    deletedAt: now,
    updated_at: now,
    updatedAt: now,
  };
}

function mergeChildRow(
  localRow: MutableRow | undefined,
  serverRow: MutableRow | undefined,
  fallbackId: string,
  billId: string,
): MutableRow {
  const scope = getOfflineScope();
  const localId = getStringFrom(localRow, ["local_id", "localId", "id"]);
  const serverId = getStringFrom(serverRow, ["id", "server_id", "serverId"]);
  const id = serverId ?? getStringFrom(localRow, ["id"]) ?? fallbackId;
  const now = nowIso();
  return {
    ...(localRow ?? {}),
    ...(serverRow ?? {}),
    id,
    local_id: localId,
    server_id: serverId ?? getStringFrom(localRow, ["server_id", "serverId"]),
    billId,
    bill_id: billId,
    reference_id:
      getStringFrom(localRow, ["reference_id"]) ===
      getStringFrom(localRow, ["billId", "bill_id"])
        ? billId
        : (getStringFrom(localRow, ["reference_id"]) ??
          getStringFrom(serverRow, ["reference_id"])),
    tenant_id:
      getStringFrom(serverRow, ["tenant_id", "tenantId"]) ??
      getStringFrom(localRow, ["tenant_id", "tenantId"]) ??
      scope.tenant_id,
    store_id:
      getStringFrom(serverRow, ["store_id", "storeId"]) ??
      getStringFrom(localRow, ["store_id", "storeId"]) ??
      scope.store_id,
    device_id:
      getStringFrom(localRow, ["device_id", "deviceId"]) ?? scope.device_id,
    sync_status: "synced",
    deleted_at: null,
    deletedAt: null,
    updated_at: getUpdatedAt(serverRow ?? {}, localRow) ?? now,
    updatedAt: getUpdatedAt(serverRow ?? {}, localRow) ?? now,
  };
}

/**
 * Keys for pairing a server child row with the local row it came from, most
 * specific first.
 *
 * Both sides emit keys under every label they carry — product id AND name — so
 * a pair still meets even when the local row still holds a local product id and
 * the server's row holds the server's. Quantity and rate narrow it; the bare
 * label is the last rung, which is enough to tell two different products apart
 * on the same bill.
 *
 * Returns nothing for a row with no label. Such a row keeps the positional
 * fallback, which is the best available for something this sparse.
 */
function childRowPairingKeys(row: MutableRow): string[] {
  const labels = [
    getStringFrom(row, ["productId", "product_id", "product_local_id"]),
    getStringFrom(row, ["name", "productName", "product_name"]),
    getStringFrom(row, ["mode", "method", "paymentMethod", "payment_method"]),
    getStringFrom(row, ["entryType", "entry_type", "type"]),
  ]
    .map((value) => normalizeBillSignatureText(value))
    .filter((value): value is string => Boolean(value));
  if (labels.length === 0) return [];

  const quantity = getNumberFrom(row, ["quantity", "qty"]);
  const rate = getNumberFrom(row, [
    "ratePerRateUnit",
    "rate_per_rate_unit",
    "rate",
    "price",
    "amount",
  ]);
  const keys: string[] = [];
  for (const label of labels) {
    if (quantity !== undefined && rate !== undefined) {
      keys.push(`${label}|${quantity.toFixed(3)}|${rate.toFixed(2)}`);
    }
    if (quantity !== undefined) keys.push(`${label}|${quantity.toFixed(3)}`);
    if (rate !== undefined) keys.push(`${label}|r${rate.toFixed(2)}`);
    keys.push(label);
  }
  return [...new Set(keys)];
}

/**
 * Decide which local row each server child row is an echo of.
 *
 * Returns one entry per server row, aligned by index; `undefined` means the
 * server row is genuinely new and has no local twin.
 *
 * Three rungs, in order:
 *
 * 1. **Server id.** A local row already carrying this server id IS that row's
 *    record. Unambiguous, so it wins.
 * 2. **What the row is** — product (or name) plus quantity and rate. This is the
 *    rung that was missing, and on a bill's FIRST sync it is the only one that
 *    can fire: no local row has a server id yet, so every line used to drop
 *    straight to position.
 * 3. **Position**, last, for rows too sparse to key on. Two identical lines on
 *    one bill also land here, where either pairing gives the same answer.
 *
 * Why position alone was wrong: the two lists are not in the same order.
 * `getRowsByBillId` reads the local rows out of a Dexie index, so they come back
 * ordered by primary key — a random `bill_item_<uuid>` — while the server echoes
 * its rows in cart order. A two-line bill had an even chance of pairing each
 * server item with the wrong local row. `mergeChildRow` then wrote the server's
 * camelCase money over the other line's stale snake_case money, and every reader
 * that prefers `line_total` — the printed receipt, the WhatsApp copy, the bill
 * screen — showed one line's total against another line's product: three packets
 * of butter at ₹60, one tube of toothpaste at ₹186. The bill total stayed right,
 * which is what kept it hidden.
 */
export function pairServerChildRows(
  serverRows: MutableRow[],
  localRows: MutableRow[],
): (MutableRow | undefined)[] {
  const byServerId = new Map<string, MutableRow>();
  for (const row of localRows) {
    const id = getStringFrom(row, ["id"]);
    if (id) byServerId.set(id, row);
    const serverId = getStringFrom(row, ["server_id", "serverId"]);
    if (serverId && !byServerId.has(serverId)) byServerId.set(serverId, row);
  }

  const unclaimedInOrder = localRows.filter((row) => {
    const serverId = getStringFrom(row, ["server_id", "serverId"]);
    const id = getStringFrom(row, ["id"]);
    return !(serverId && serverId === id);
  });
  const byBusinessKey = new Map<string, MutableRow[]>();
  for (const row of unclaimedInOrder) {
    for (const key of childRowPairingKeys(row)) {
      const bucket = byBusinessKey.get(key);
      if (bucket) bucket.push(row);
      else byBusinessKey.set(key, [row]);
    }
  }

  const claimed = new Set<string>();
  const isClaimed = (row: MutableRow | undefined) =>
    Boolean(row) && claimed.has(getStringFrom(row!, ["id"]) ?? "");
  const claimByBusinessKey = (serverRow: MutableRow): MutableRow | undefined => {
    for (const key of childRowPairingKeys(serverRow)) {
      const match = byBusinessKey.get(key)?.find((row) => !isClaimed(row));
      if (match) return match;
    }
    return undefined;
  };

  let nextUnclaimed = 0;
  return serverRows.map((serverRow) => {
    const serverRowId = getStringFrom(serverRow, ["id", "server_id", "serverId"]);
    let localRow = serverRowId ? byServerId.get(serverRowId) : undefined;
    if (isClaimed(localRow)) localRow = undefined;
    if (!localRow) localRow = claimByBusinessKey(serverRow);
    while (!localRow && nextUnclaimed < unclaimedInOrder.length) {
      const candidate = unclaimedInOrder[nextUnclaimed];
      nextUnclaimed += 1;
      if (!isClaimed(candidate)) localRow = candidate;
    }
    const localRowId = localRow ? getStringFrom(localRow, ["id"]) : undefined;
    if (localRowId) claimed.add(localRowId);
    return localRow;
  });
}

async function reconcileChildRows(
  tableName:
    | "bill_items"
    | "payments"
    | "customer_ledger"
    | "inventory_movements",
  localBillId: string,
  serverBillId: string,
  serverRows: MutableRow[],
  entityType: string,
): Promise<void> {
  const table = dexieDB.table(tableName) as Table<MutableRow, string>;
  // Look under BOTH ids. The first reconcile rewrites each child row's billId to
  // the server's, so a second echo of the same bill — a re-push, or the same
  // change arriving again on pull — found nothing under the local bill id,
  // treated every server row as new, and inserted a full duplicate set beside
  // the originals. A device ended up holding ten bill_items for five real lines,
  // every local twin stuck at "pending_sync" forever, and the extra rows showed
  // up as a phantom second entry in Top Selling Products.
  const candidateRows = [
    ...(await getRowsByBillId(tableName, localBillId)),
    ...(localBillId === serverBillId ? [] : await getRowsByBillId(tableName, serverBillId)),
  ];
  const seenRowIds = new Set<string>();
  const localRows = candidateRows.filter((row) => {
    const id = getStringFrom(row, ["id"]);
    if (!id || seenRowIds.has(id)) return false;
    seenRowIds.add(id);
    // A row already merged away is settled. It must not be re-matched or re-put:
    // mergeChildRow stamps `deleted_at: null` unconditionally, so feeding a
    // tombstone back through it RESURRECTS the twin as a live row — which is how
    // one bill line became two.
    if (getStringFrom(row, ["merged_into_id"])) return false;
    if (getStringFrom(row, ["deleted_at", "deletedAt"])) return false;
    return true;
  });

  const pairedLocalRows = pairServerChildRows(serverRows, localRows);
  const usedLocalIds = new Set<string>();

  for (const [index, serverRow] of serverRows.entries()) {
    const localRow = pairedLocalRows[index];
    if (localRow) {
      const localRowId = getStringFrom(localRow, ["id"]);
      if (localRowId) usedLocalIds.add(localRowId);
    }
    const fallbackId =
      getStringFrom(localRow, ["id"]) ??
      `${entityType}_${serverBillId}_${index}`;
    const merged = mergeChildRow(localRow, serverRow, fallbackId, serverBillId);
    await table.put(merged);
    const localId = getStringFrom(localRow, ["id", "local_id", "localId"]);
    const serverId = getStringFrom(merged, ["server_id", "id"]);
    await putIdMapping(entityType, localId, serverId);
    const localPrimaryId = getStringFrom(localRow, ["id"]);
    const mergedId = getStringFrom(merged, ["id"]);
    if (localRow && localPrimaryId && mergedId && localPrimaryId !== mergedId) {
      await table.put(tombstoneMergedRow(localRow, mergedId));
    }
  }

  for (const localRow of localRows) {
    const localRowId = getStringFrom(localRow, ["id"]);
    if (localRowId && usedLocalIds.has(localRowId)) continue;
    const merged = mergeChildRow(
      localRow,
      undefined,
      localRowId ?? `${entityType}_${serverBillId}_${usedLocalIds.size}`,
      serverBillId,
    );
    await table.put(merged);
  }
}

function collectServerLedgerRows(
  result: SyncPushEventResult,
  serverBill: MutableRow,
): MutableRow[] {
  const rows: MutableRow[] = [];
  const addOne = (value: unknown) => {
    if (isRecord(value)) rows.push(value);
  };
  const addMany = (value: unknown) => {
    if (Array.isArray(value)) rows.push(...value.filter(isRecord));
  };

  addOne(result.udharLedgerEntry);
  addOne(result.udhar_ledger_entry);
  addMany(result.udharLedgerEntries);
  addMany(result.udhar_ledger_entries);
  addMany(result.ledgerEntries);
  addMany(result.ledger_entries);
  addMany(result.customerLedgerEntries);
  addMany(result.customer_ledger_entries);
  addMany(result.customer_ledger);

  if (isRecord(result.result)) {
    addOne(result.result.udharLedgerEntry);
    addOne(result.result.udhar_ledger_entry);
    addMany(result.result.udharLedgerEntries);
    addMany(result.result.udhar_ledger_entries);
    addMany(result.result.ledgerEntries);
    addMany(result.result.ledger_entries);
    addMany(result.result.customerLedgerEntries);
    addMany(result.result.customer_ledger_entries);
    addMany(result.result.customer_ledger);
  }

  addOne(serverBill.udharLedgerEntry);
  addOne(serverBill.udhar_ledger_entry);
  addMany(serverBill.udharLedgerEntries);
  addMany(serverBill.udhar_ledger_entries);
  addMany(serverBill.ledgerEntries);
  addMany(serverBill.ledger_entries);
  addMany(serverBill.customer_ledger);

  const seen = new Set<string>();
  return rows.filter((row, index) => {
    const key = getStringFrom(row, [
      "id",
      "server_id",
      "serverId",
      "localLedgerEntryId",
      "local_ledger_entry_id",
      "localLedgerId",
      "local_ledger_id",
      "clientLedgerId",
      "client_ledger_id",
      "ledgerUniqueId",
      "ledger_unique_id",
    ]) ?? `${getStringFrom(row, ["source_id", "sourceId", "bill_id", "billId"]) ?? "row"}:${index}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function reconcileLedgerRows(
  localBillId: string,
  serverBillId: string,
  serverBill: MutableRow,
  result: SyncPushEventResult,
): Promise<void> {
  const serverRows = collectServerLedgerRows(result, serverBill);
  await reconcileChildRows(
    "customer_ledger",
    localBillId,
    serverBillId,
    serverRows,
    "ledger_entry",
  );
}

async function reconcileSaleMovements(
  localBillId: string,
  serverBillId: string,
): Promise<void> {
  const localRows = await getRowsByBillId("inventory_movements", localBillId);
  const table = dexieDB.inventory_movements as Table<MutableRow, string>;
  for (const row of localRows) {
    const id = getStringFrom(row, ["id"]);
    if (!id) continue;
    await table.put({
      ...row,
      billId: serverBillId,
      bill_id: serverBillId,
      reference_id: serverBillId,
      sync_status: "synced",
      updated_at: nowIso(),
      updatedAt: nowIso(),
    });
  }
}

function prepareReceipt(event: PendingSyncEvent, result: SyncPushEventResult) {
  const serverBill = getServerEntityFromPushResult(result);
  const serverBillId = getServerBillId(result, serverBill);
  const localBillId = getLocalBillId(event, result, serverBill);
  if (!serverBillId) return null;

  const serverItems = getArrayFrom(serverBill, [
    "items",
    "billItems",
    "bill_items",
  ]);
  const serverPayments = getArrayFrom(serverBill, [
    "payments",
    "billPayments",
    "bill_payments",
  ]);

  return async () => {
    const localBill = await dexieDB.bills.get(localBillId);
    const existingServerBill =
      (await dexieDB.bills.get(serverBillId)) ??
      (await dexieDB.bills
        .where("server_id")
        .equals(serverBillId)
        .first()
        .catch(() => undefined));
    const syncedBill = normalizeSyncedBill(
      localBill,
      existingServerBill,
      serverBill,
      localBillId,
      serverBillId,
    );

    await putIdMapping("bill", localBillId, serverBillId);
    await dexieDB.bills.put(syncedBill as never);
    if (localBill && localBillId !== serverBillId) {
      await dexieDB.bills.put(
        tombstoneMergedRow(localBill, serverBillId) as never,
      );
    }

    await reconcileChildRows(
      "bill_items",
      localBillId,
      serverBillId,
      serverItems,
      "bill_item",
    );
    const protectUdhar = shouldProtectLocalUdhar(localBill, serverBill, serverPayments);
    await reconcileChildRows(
      "payments",
      localBillId,
      serverBillId,
      protectUdhar ? [] : serverPayments,
      "payment",
    );
    await reconcileLedgerRows(localBillId, serverBillId, serverBill, result);
    await reconcileSaleMovements(localBillId, serverBillId);
  };
}

export async function reconcileSyncedBillFromPush(
  event: PendingSyncEvent,
  result: SyncPushEventResult,
): Promise<boolean> {
  const exchange = event.operation_type === "CREATE_EXCHANGE";
  if (!exchange && event.operation_type !== "CREATE_BILL") return false;

  // A mapping or a single receipt cannot acknowledge both sides of an exchange.
  const writes: ReturnType<typeof prepareReceipt>[] = [];
  if (exchange) {
    const replacement = event.payload.replacement;
    const refund = result.result?.bill;
    const debit = result.result?.replacement;
    const sale = isRecord(debit) && isRecord(debit.bill) ? debit.bill : null;
    if (!isRecord(replacement) || !isRecord(refund) || !sale
      || !getStringFrom(refund, ["id"]) || !getStringFrom(sale, ["id"]) || refund.id === sale.id
      || refund.billType !== "sales_return" || sale.billType !== "normal_sale"
      || refund.clientBillId !== event.entity_id || refund.clientBillId !== event.payload.localBillId
      || typeof replacement.localBillId !== "string" || replacement.localBillId === event.entity_id
      || sale.clientBillId !== replacement.localBillId) return false;
    writes.push(prepareReceipt(event, { bill: refund }));
    writes.push(prepareReceipt({ ...event, entity_id: replacement.localBillId, payload: replacement }, { bill: sale }));
  } else {
    writes.push(prepareReceipt(event, result));
  }
  if (writes.some(write => !write)) return false;
  await dexieDB.open();
  await dexieDB.transaction(
    "rw",
    [
      dexieDB.bills,
      dexieDB.bill_items,
      dexieDB.payments,
      dexieDB.customer_ledger,
      dexieDB.inventory_movements,
      dexieDB.id_mappings,
    ],
    async () => {
      for (const write of writes) await write!();
    },
  );

  await refreshBillAndPaymentCaches();
  return true;
}

export const billIdentityKeys = billReadIdentityKeys;

/**
 * Deterministic same-bill check based only on the client-generated identity
 * (clientBillId / localBillId / idempotencyKey). A pending local bill stores its
 * client id as its own primary id/local_id, so those are matched against the
 * server bill's client identity. Server ids are intentionally excluded — a pending
 * local bill and its synced server echo never share a server id, only the client id.
 *
 * When this returns true the two rows are provably the same bill, so the sync merge
 * path can collapse them without relying on the fuzzy content/time heuristic. This
 * only becomes true once the backend stamps the durable client identity onto the
 * bill, so legacy bills (no client identity) correctly fall through to the heuristic.
 */
/**
 * True when a bill carries a durable, client-generated identity (clientBillId or
 * idempotencyKey). Such a bill is collapsed to its twin SOLELY by that identity;
 * the createdAt/content heuristic must never be applied to it. Only legacy bills
 * (created before the backend stamped a durable identity) fall back to the
 * heuristic — which is why that path is gated on the absence of this.
 */
export function hasDurableClientIdentity(bill: Record<string, unknown>): boolean {
  return Boolean(
    getStringFrom(bill, ["clientBillId", "client_bill_id"]) ||
      getStringFrom(bill, ["idempotencyKey", "idempotency_key"]),
  );
}

export function billsShareClientIdentity(
  localBill: Record<string, unknown>,
  serverBill: Record<string, unknown>,
): boolean {
  const serverClientIdentity = new Set(
    [
      getStringFrom(serverBill, ["clientBillId", "client_bill_id"]),
      getStringFrom(serverBill, ["localBillId", "local_bill_id"]),
      getStringFrom(serverBill, ["idempotency_key", "idempotencyKey"]),
    ].filter((key): key is string => Boolean(key)),
  );
  if (serverClientIdentity.size === 0) return false;
  const localIdentity = [
    getStringFrom(localBill, ["id"]),
    getStringFrom(localBill, ["local_id", "localId"]),
    getStringFrom(localBill, ["localBillId", "local_bill_id"]),
    getStringFrom(localBill, ["clientBillId", "client_bill_id"]),
    getStringFrom(localBill, ["idempotency_key", "idempotencyKey"]),
  ].filter((key): key is string => Boolean(key));
  return localIdentity.some((key) => serverClientIdentity.has(key));
}

function isDeleted(row: Record<string, unknown>): boolean {
  return row.deleted_at != null || row.deletedAt != null;
}

function syncPriority(row: Record<string, unknown>): number {
  const syncStatus = String(row.sync_status ?? "");
  const status = String(row.status ?? "").toLowerCase();
  // A local cancellation already reversed stock and money atomically. Until its
  // server acknowledgement arrives (or an owner repairs the conflict), showing
  // an older synced active twin would expose destructive actions again and make
  // the ledger disagree with the bill screen.
  if (status === "cancelled") return 5;
  if (isBillSynced(row) || syncStatus === "synced") return 4;
  if (syncStatus === "failed" || syncStatus === "conflict") return 1;
  if (
    status === "pending_sync" ||
    syncStatus === "pending_sync" ||
    syncStatus === "syncing"
  )
    return 2;
  return 3;
}

export function dedupeBillsForDisplay<T extends object>(
  bills: T[],
  options: { includeUserDeleted?: boolean } = {},
): T[] {
  const candidates = bills
    .filter((bill) => options.includeUserDeleted
      ? !isMergedBillTwin(bill as Record<string, unknown>)
      : !isDeleted(bill as Record<string, unknown>))
    .map((bill) => withBillSyncFlag(bill));
  const sorted = [...candidates].sort((a, b) => {
    const priorityDelta =
      syncPriority(b as Record<string, unknown>) -
      syncPriority(a as Record<string, unknown>);
    if (priorityDelta !== 0) return priorityDelta;
    const bRecord = b as Record<string, unknown>;
    const aRecord = a as Record<string, unknown>;
    return String(
      bRecord.updated_at ??
        bRecord.updatedAt ??
        bRecord.created_at ??
        bRecord.createdAt ??
        "",
    ).localeCompare(
      String(
        aRecord.updated_at ??
          aRecord.updatedAt ??
          aRecord.created_at ??
          aRecord.createdAt ??
          "",
      ),
    );
  });
  const seen = new Set<string>();
  // A matching basket narrows the search. It cannot prove that a sale is
  // an echo because it omits scope, mobile and the paid/credit split.
  const syncedBySignature = new Map<string, MutableRow[]>();
  const syncedWithoutSignature: MutableRow[] = [];
  const picked: Array<T & { isSynced: boolean; is_synced: boolean }> = [];
  for (const bill of sorted) {
    const record = bill as Record<string, unknown>;
    const keys = billIdentityKeys(record);
    if (keys.some((key) => seen.has(key))) continue;

    const synced = isBillSynced(record);
    // The content/time heuristic is a LEGACY-ONLY fallback. A pending bill that
    // carries a durable client identity was already collapsed against its synced
    // twin by the identity `seen` check above; if it survived to here it is a
    // genuinely distinct sale, so it must NOT be folded into an unrelated synced
    // bill that merely shares a total/time bucket (e.g. the same item sold twice
    // in five minutes). Only bills lacking a clientBillId/idempotencyKey fall back.
    const legacyFallback = !hasDurableClientIdentity(record);
    if (synced) {
      const signature = billContentSignature(record);
      if (signature) {
        const bucket = syncedBySignature.get(signature);
        if (bucket) bucket.push(record);
        else syncedBySignature.set(signature, [record]);
      } else {
        syncedWithoutSignature.push(record);
      }
    } else if (legacyFallback) {
      const signature = billContentSignature(record);
      const matches = (candidate: T | MutableRow) =>
        isLikelySyncedCopyOfPendingBill(record, candidate as MutableRow);
      // When either side lacks items the legacy time-based fallback still applies.
      if (signature
        ? syncedBySignature.get(signature)?.some(matches) || syncedWithoutSignature.some(matches)
        : picked.some(matches)) continue;
    }

    keys.forEach((key) => seen.add(key));
    picked.push(bill);
  }
  return picked.sort((a, b) => {
    const bRecord = b as Record<string, unknown>;
    const aRecord = a as Record<string, unknown>;
    return String(bRecord.createdAt ?? bRecord.created_at ?? "").localeCompare(
      String(aRecord.createdAt ?? aRecord.created_at ?? ""),
    );
  }) as T[];
}

function paymentIdentityKeys(payment: Record<string, unknown>): string[] {
  return [
    getStringFrom(payment, ["id"]),
    getStringFrom(payment, ["server_id", "serverId"]),
    getStringFrom(payment, ["local_id", "localId"]),
    getStringFrom(payment, [
      "clientPaymentId",
      "client_payment_id",
      "localPaymentId",
      "local_payment_id",
    ]),
    getStringFrom(payment, ["idempotencyKey", "idempotency_key"]),
  ].filter((key): key is string => Boolean(key));
}

function isLocalLikePaymentId(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  const normalized = value.toLowerCase();
  return (
    normalized.startsWith("payment_") ||
    normalized.startsWith("local_") ||
    normalized.startsWith("tmp_") ||
    normalized.startsWith("temp_") ||
    normalized.includes("pending")
  );
}

function isLocalPaymentEcho(payment: Record<string, unknown>): boolean {
  const status = String(payment.sync_status ?? payment.status ?? "").toLowerCase();
  if (["pending_sync", "syncing", "failed", "conflict", "local_only"].includes(status)) return true;
  return (
    isLocalLikePaymentId(payment.id) ||
    isLocalLikePaymentId(payment.local_id) ||
    isLocalLikePaymentId(payment.localId) ||
    isLocalLikePaymentId(payment.bill_id) ||
    isLocalLikePaymentId(payment.billId)
  );
}

function isServerPaymentEcho(payment: Record<string, unknown>): boolean {
  const status = String(payment.sync_status ?? payment.status ?? "").toLowerCase();
  if (status === "synced") return true;
  if (typeof payment.server_id === "string" || typeof payment.serverId === "string") return true;
  const id = String(payment.id ?? "");
  return id.length > 0 && !isLocalLikePaymentId(id);
}

function paymentEchoSignature(payment: Record<string, unknown>): string | null {
  const customerId = getStringFrom(payment, ["customer_id", "customerId"]);
  const mode = getStringFrom(payment, ["mode"])?.toLowerCase();
  const amount = getNumberFrom(payment, ["amount"]);
  if (!mode || amount === undefined || amount <= 0) return null;

  const paidAt = getStringFrom(payment, [
    "paid_at",
    "paidAt",
    "created_at",
    "createdAt",
  ]);
  const time = paidAt ? new Date(paidAt).getTime() : NaN;
  if (!Number.isFinite(time)) return null;
  const fifteenMinuteBucket = Math.floor(time / (15 * 60 * 1000));
  const customerKey = customerId ?? "walk-in";

  return `payment-echo:${customerKey}|${mode}|${amount.toFixed(2)}|${fifteenMinuteBucket}`;
}

function paymentBillDisplaySignature(payment: Record<string, unknown>): string | null {
  const billId = getStringFrom(payment, [
    "bill_id",
    "billId",
    "localBillId",
    "local_bill_id",
    "serverBillId",
    "server_bill_id",
  ]);
  const customerId = getStringFrom(payment, ["customer_id", "customerId"]);
  const mode = getStringFrom(payment, ["mode"])?.toLowerCase();
  const amount = getNumberFrom(payment, ["amount"]);
  if (!mode || amount === undefined || amount <= 0) return null;

  const paidAt = getStringFrom(payment, [
    "paid_at",
    "paidAt",
    "created_at",
    "createdAt",
  ]);
  const time = paidAt ? new Date(paidAt).getTime() : NaN;
  if (!Number.isFinite(time)) return null;

  const billKey = billId ?? `customer:${customerId ?? "walk-in"}`;
  const fiveMinuteBucket = Math.floor(time / (5 * 60 * 1000));
  return `payment-display:${billKey}|${mode}|${amount.toFixed(2)}|${fiveMinuteBucket}`;
}

function paymentBillEchoBaseSignature(payment: Record<string, unknown>): string | null {
  const billId = getStringFrom(payment, [
    "bill_id",
    "billId",
    "localBillId",
    "local_bill_id",
    "serverBillId",
    "server_bill_id",
  ]);
  const customerId = getStringFrom(payment, ["customer_id", "customerId"]);
  const mode = getStringFrom(payment, ["mode"])?.toLowerCase();
  const amount = getNumberFrom(payment, ["amount"]);
  if (!mode || amount === undefined || amount <= 0) return null;
  return `payment-bill-echo:${billId ?? `customer:${customerId ?? "walk-in"}`}|${mode}|${amount.toFixed(2)}`;
}

function paymentTimeMs(payment: Record<string, unknown>): number {
  const raw = getStringFrom(payment, ["paid_at", "paidAt", "created_at", "createdAt"]);
  const time = raw ? new Date(raw).getTime() : NaN;
  return Number.isFinite(time) ? time : NaN;
}

function isNearPaymentEcho(previous: Record<string, unknown>, current: Record<string, unknown>): boolean {
  if (!shouldCollapsePaymentEcho(previous, current)) return false;
  const previousTime = paymentTimeMs(previous);
  const currentTime = paymentTimeMs(current);
  return Number.isFinite(previousTime) &&
    Number.isFinite(currentTime) &&
    Math.abs(previousTime - currentTime) <= 5 * 60 * 1000;
}

function shouldCollapsePaymentEcho(previous: Record<string, unknown>, current: Record<string, unknown>): boolean {
  const previousMode = getStringFrom(previous, ["mode"])?.toLowerCase();
  const currentMode = getStringFrom(current, ["mode"])?.toLowerCase();
  if (!previousMode || previousMode !== currentMode) return false;
  const oneLocal = isLocalPaymentEcho(previous) || isLocalPaymentEcho(current);
  const oneServer = isServerPaymentEcho(previous) || isServerPaymentEcho(current);
  return oneLocal && oneServer;
}

export function dedupePaymentsForDisplay<T extends object>(payments: T[]): T[] {
  const candidates = payments.filter(
    (payment) => !isDeleted(payment as Record<string, unknown>),
  );
  const seenIdentity = new Set<string>();
  const pickedByEchoSignature = new Map<string, T>();
  const pickedByDisplaySignature = new Map<string, T>();
  const pickedByBillEchoBase = new Map<string, T[]>();
  const picked: T[] = [];

  for (const payment of candidates.sort((a, b) => {
    const priorityDelta =
      syncPriority(b as Record<string, unknown>) -
      syncPriority(a as Record<string, unknown>);
    if (priorityDelta !== 0) return priorityDelta;
    const bRecord = b as Record<string, unknown>;
    const aRecord = a as Record<string, unknown>;
    return String(bRecord.updated_at ?? bRecord.updatedAt ?? bRecord.created_at ?? bRecord.createdAt ?? "")
      .localeCompare(String(aRecord.updated_at ?? aRecord.updatedAt ?? aRecord.created_at ?? aRecord.createdAt ?? ""));
  })) {
    const record = payment as Record<string, unknown>;
    const identityKeys = paymentIdentityKeys(record);
    if (identityKeys.some((key) => seenIdentity.has(key))) continue;

    // Supplier installments have durable ledger/client ids. Equal amounts in
    // the same minute may be separate installments or different suppliers.
    if (record.kind === "supplier_payment") {
      identityKeys.forEach((key) => seenIdentity.add(key));
      picked.push(payment);
      continue;
    }

    const displaySignature = paymentBillDisplaySignature(record);
    if (displaySignature && pickedByDisplaySignature.has(displaySignature)) {
      identityKeys.forEach((key) => seenIdentity.add(key));
      continue;
    }

    // Fixed time buckets alone miss a local/server pair that straddles a
    // five-minute boundary (for example 10:04:59 and 10:05:02). Compare the
    // actual timestamps for the same bill/mode/amount before counting both.
    const billEchoBase = paymentBillEchoBaseSignature(record);
    const nearbyBillEcho = billEchoBase
      ? (pickedByBillEchoBase.get(billEchoBase) ?? []).find((previous) =>
          isNearPaymentEcho(previous as Record<string, unknown>, record))
      : undefined;
    if (nearbyBillEcho) {
      identityKeys.forEach((key) => seenIdentity.add(key));
      continue;
    }

    const echoSignature = paymentEchoSignature(record);
    const previousEcho = echoSignature ? pickedByEchoSignature.get(echoSignature) : undefined;
    if (previousEcho && shouldCollapsePaymentEcho(previousEcho as Record<string, unknown>, record)) {
      identityKeys.forEach((key) => seenIdentity.add(key));
      continue;
    }

    identityKeys.forEach((key) => seenIdentity.add(key));
    if (echoSignature && !pickedByEchoSignature.has(echoSignature)) {
      pickedByEchoSignature.set(echoSignature, payment);
    }
    if (displaySignature && !pickedByDisplaySignature.has(displaySignature)) {
      pickedByDisplaySignature.set(displaySignature, payment);
    }
    if (billEchoBase) {
      const existing = pickedByBillEchoBase.get(billEchoBase) ?? [];
      existing.push(payment);
      pickedByBillEchoBase.set(billEchoBase, existing);
    }
    picked.push(payment);
  }
  return picked.sort((a, b) => {
    const bRecord = b as Record<string, unknown>;
    const aRecord = a as Record<string, unknown>;
    return String(
      bRecord.paid_at ??
        bRecord.paidAt ??
        bRecord.created_at ??
        bRecord.createdAt ??
        "",
    ).localeCompare(
      String(
        aRecord.paid_at ??
          aRecord.paidAt ??
          aRecord.created_at ??
          aRecord.createdAt ??
          "",
      ),
    );
  });
}

function billItemIdentityKeys(item: Record<string, unknown>): string[] {
  return [
    getStringFrom(item, ["id"]),
    getStringFrom(item, ["server_id", "serverId"]),
    getStringFrom(item, ["local_id", "localId"]),
    getStringFrom(item, [
      "billItemId",
      "bill_item_id",
      "clientBillItemId",
      "client_bill_item_id",
      "localBillItemId",
      "local_bill_item_id",
      "localItemId",
      "local_item_id",
    ]),
  ].filter((key): key is string => Boolean(key));
}

function itemAmount(item: Record<string, unknown>): number {
  const quantity = getNumberFrom(item, ["quantity", "qty"]) ?? 0;
  const rate = getNumberFrom(item, ["ratePerRateUnit", "rate_per_rate_unit", "rate", "price"]) ?? 0;
  return roundMoney(getNumberFrom(item, ["line_total", "lineTotal", "total"]) ?? quantity * rate);
}

function billItemBusinessSignature(item: Record<string, unknown>): string | null {
  const product = normalizeBillSignatureText(getStringFrom(item, ["productId", "product_id", "product_local_id"]));
  const name = normalizeBillSignatureText(getStringFrom(item, ["name", "productName", "product_name"]));
  const quantity = getNumberFrom(item, ["quantity", "qty"]);
  const rate = getNumberFrom(item, ["ratePerRateUnit", "rate_per_rate_unit", "rate", "price"]);
  const total = itemAmount(item);
  if (!product && !name) return null;
  if (quantity === undefined && rate === undefined && total <= 0) return null;
  return [
    product || name,
    getStringFrom(item, ["trackedUnitId", "tracked_unit_id"]) ?? "",
    (quantity ?? 0).toFixed(3),
    (rate ?? 0).toFixed(2),
    total.toFixed(2),
  ].join("|");
}

function billItemPriority(item: Record<string, unknown>): number {
  let score = syncPriority(item);
  if (getStringFrom(item, ["server_id", "serverId"])) score += 3;
  if (getStringFrom(item, ["local_id", "localId", "localItemId", "local_item_id"])) score += 1;
  return score;
}

export function dedupeBillItemsForDisplay<T extends object>(items: T[], expectedTotal?: number): T[] {
  const candidates = items
    .filter((item) => !isDeleted(item as Record<string, unknown>))
    .sort((a, b) => billItemPriority(b as Record<string, unknown>) - billItemPriority(a as Record<string, unknown>));
  const seenIdentity = new Set<string>();
  const picked: T[] = [];

  for (const item of candidates) {
    const record = item as Record<string, unknown>;
    const identityKeys = billItemIdentityKeys(record);
    if (identityKeys.length > 0 && identityKeys.some((key) => seenIdentity.has(key))) continue;
    identityKeys.forEach((key) => seenIdentity.add(key));
    picked.push(item);
  }

  const expected = Math.abs(Number(expectedTotal ?? 0));
  const total = picked.reduce((sum, item) => sum + Math.abs(itemAmount(item as Record<string, unknown>)), 0);
  if (!Number.isFinite(expected) || expected <= 0 || total <= expected + 0.01) {
    return picked.sort((a, b) => String((a as Record<string, unknown>).createdAt ?? (a as Record<string, unknown>).created_at ?? "").localeCompare(String((b as Record<string, unknown>).createdAt ?? (b as Record<string, unknown>).created_at ?? "")));
  }

  const bySignature = new Map<string, T>();
  for (const item of picked) {
    const signature = billItemBusinessSignature(item as Record<string, unknown>);
    if (!signature) {
      bySignature.set(`id:${picked.indexOf(item)}`, item);
      continue;
    }
    const previous = bySignature.get(signature);
    if (!previous || billItemPriority(item as Record<string, unknown>) > billItemPriority(previous as Record<string, unknown>)) {
      bySignature.set(signature, item);
    }
  }

  return [...bySignature.values()].sort((a, b) => String((a as Record<string, unknown>).createdAt ?? (a as Record<string, unknown>).created_at ?? "").localeCompare(String((b as Record<string, unknown>).createdAt ?? (b as Record<string, unknown>).created_at ?? "")));
}

export async function findDuplicateLocalPaymentForServerPayment(
  serverPayment: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const mode = getStringFrom(serverPayment, ["mode"])?.toLowerCase();
  const amount = getNumberFrom(serverPayment, ["amount"]);
  const serverBillId = getStringFrom(serverPayment, ["bill_id", "billId"]);
  const customerId = getStringFrom(serverPayment, ["customer_id", "customerId"]);
  const serverSignature = paymentEchoSignature(serverPayment);

  const candidates = new Map<string, Record<string, unknown>>();
  if (serverBillId) {
    for (const row of await getRowsByBillId("payments", serverBillId)) {
      const id = getStringFrom(row, ["id"]);
      if (id) candidates.set(id, row);
    }
  }

  if (customerId) {
    const customerRows = await dexieDB.payments
      .where("customer_id")
      .equals(customerId)
      .filter(rowMatchesCurrentScope)
      .toArray()
      .catch(() => []);
    for (const row of customerRows as unknown as Record<string, unknown>[]) {
      const id = getStringFrom(row, ["id"]);
      if (id) candidates.set(id, row);
    }
  }

  if (candidates.size === 0) {
    const fallbackRows = await dexieDB.payments
      .filter(rowMatchesCurrentScope)
      .toArray()
      .catch(() => []);
    for (const row of fallbackRows as unknown as Record<string, unknown>[]) {
      const id = getStringFrom(row, ["id"]);
      if (id) candidates.set(id, row);
    }
  }

  return [...candidates.values()].find((payment) => {
    if (payment.deleted_at != null || payment.deletedAt != null) return false;
    if (getStringFrom(payment, ["server_id", "serverId"])) return false;
    const localMode = getStringFrom(payment, ["mode"])?.toLowerCase();
    const sameMode = !mode || !localMode || localMode === mode;
    const localAmount = getNumberFrom(payment, ["amount"]);
    const sameAmount =
      amount === undefined ||
      localAmount === undefined ||
      Math.abs(localAmount - amount) < 0.005;
    const signatureMatches =
      serverSignature != null && paymentEchoSignature(payment) === serverSignature;
    return sameMode && sameAmount && (signatureMatches || shouldCollapsePaymentEcho(serverPayment, payment));
  });
}

export async function refreshBillAndPaymentCaches(): Promise<void> {
  const [bills, payments] = await Promise.all([
    offlineDB.getAll<Record<string, unknown>>("bills"),
    offlineDB.getAll<Record<string, unknown>>("payments"),
  ]);
  writeInstantCache(
    "bills",
    pruneRecentRows(dedupeBillsForDisplay(bills) as unknown as Bill[], 30),
    30,
  );
  writeInstantCache(
    "payments",
    pruneRecentRows(dedupePaymentsForDisplay(payments), 30),
    30,
  );
}

export function uniqueRows<T extends { id: string }>(rows: T[]): T[] {
  const byId = new Map<string, T>();
  for (const row of rows) byId.set(row.id, { ...byId.get(row.id), ...row });
  return [...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Bring in identity twins before deduplication, even if an older twin was cancelled. */
export async function readBillIdentityTwins<T extends Record<string, unknown> & { id: string }>(seeds: T[]): Promise<T[]> {
  let rows = uniqueRows(seeds);
  const seen = new Set<string>();
  for (;;) {
    // Legacy content/time matching is global. Keep that established fallback;
    // ordinary bills with durable client IDs never need a whole-history read.
    if (rows.some((row) => !hasDurableClientIdentity(row))) {
      return uniqueRows([...rows, ...await offlineDB.getAll<T>("bills")]);
    }
    const frontier = [...new Set(rows.flatMap(billIdentityKeys))].filter((id) => !seen.has(id));
    if (!frontier.length) return rows;
    frontier.forEach((id) => seen.add(id));
    rows = uniqueRows([...rows, ...await offlineDB.getWhere<T>("bills", "_read_bill_ids", frontier)]);
  }
}
