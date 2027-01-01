import crypto from "node:crypto";
import { commitExchange, exchangeSchema } from "./exchange.js";
import { recordSupplierPayment } from "../suppliers/supplierPayments.service.js";
import { copyPurchaseMoneyToMovement, findPurchaseMovement, settledSinceBuying } from "../suppliers/purchase-money.js";
import { serializableTransaction } from "../../lib/transactions.js";
import { accountingMarketSnapshot, assertAccountingMarketClaim, shopAccountingMarket } from "../shops/market-policy.js";
import { z } from "zod";
import db from "../../db.js";
import { env } from "../../config/env.js";
import { AppError } from "../../middleware/error.js";
import { verifyOwnerPinProof } from "../../middleware/permissions.js";
import { isReadOnlyRole, roleHasPermission } from "../../core/permissions/rbac.js";
import { confirmBillSchema } from "../bills/bills.schema.js";
import { CREDIT_LIMIT_EXCEEDED, assertSensitiveBillReason, deriveSensitiveBillActions, splitUnaskedCreditLimit } from "../bills/bill-sensitive-approval.js";
import { assertCopyOfSavedBill } from "../bills/saved-bill-copy.js";
import { BILL_REPLICA_ITEM_COLUMNS, BILL_REPLICA_PAYMENT_SELECT, cancelBill, confirmBill, createSaleReturn, restoreCancelledBill, restoreDeletedBill, softDeleteBill } from "../bills/bills.service.js";
import { createCustomerSchema, updateCustomerSchema, udharPaymentSchema } from "../customers/customers.schema.js";
import { createCustomer, getCustomer, recordUdharPayment, restoreCustomer, reverseUdharPayment, softDeleteCustomer, updateCustomer } from "../customers/customers.service.js";
import { damageSchema, correctionSchema, purchaseSchema } from "../inventory/inventory.schema.js";
import { correctStock, recordDamage, recordPurchase } from "../inventory/inventory.service.js";
import { stockLedgerProvenance } from "../inventory/stock-ledger-provenance.js";
import { createProductSchema, updateProductSchema } from "../products/products.schema.js";
import { bindProductBarcode, createProduct, getProduct, restoreDeletedProduct, softDeleteProduct, updateProduct } from "../products/products.service.js";
import { createSupplierSchema, updateSupplierSchema } from "../suppliers/suppliers.schema.js";
import { createSupplier, restoreSupplier, softDeleteSupplier, updateSupplier } from "../suppliers/suppliers.service.js";
import { createExpenseSchema, updateExpenseSchema } from "../expenses/expenses.schema.js";
import { createExpense, softDeleteExpense, updateExpense } from "../expenses/expenses.service.js";
import { recordDailyClosingDrawerCount } from "../reports/dailyClosingSnapshot.service.js";
import { AUDIT_MODULES, AUDIT_RESULTS, createAuditLog } from "../audit/audit.service.js";
import { recordBillLoyalty, reverseBillLoyalty } from "../loyalty/loyalty.service.js";
import {
  buildSyncResult,
  classifySyncError,
  getClientEventId,
  getEventOwnerPin,
  getEventPayload,
  isDuplicateSyncedEvent,
  removeSensitiveSyncFields,
  SYNC_EVENT_STATUSES,
  SYNC_EVENT_TYPES,
} from "../../utils/syncRules.js";
import { describeZodError } from "../../utils/validationMessage.js";
import { decodeCursor, encodeCursor, PULL_DEFAULT_LIMIT, PULL_MAX_LIMIT } from "./sync.schema.js";
import { compactFeedRows, PULL_COMPACTION_MAX_SCAN, PULL_COMPACTION_SCAN_FACTOR } from "./sync-feed-compaction.js";
import { compareWithFirstSyncEvent, compareWithSavedBill, savedBillColumns, SYNC_EVENT_COMPARISON } from "./sync-event-intent.js";
import { explainSyncFailure } from "./sync-explain.js";
import { asTillNamedIt, planIdName, readIdNames } from "./sync-id-names.js";
import { EVENT_TOPICS, publishEvent } from "../../lib/eventBus.js";
import { moneyAmount, quantityAmount } from "../../utils/validationSchemas.js";
import { addMoney, moneyShadows, round2, toPaise, toPaiseBigInt } from "../../utils/money.js";
import { toBaseQty } from "../../utils/units.js";
import { calculateCustomerUdharBalance, lockCustomerUdharBalance, syncCustomerUdharBalance } from "../udhar/udharBalance.service.js";
import { postFinancialLedgerRows } from "../finance/general-ledger.service.js";
import {
  decrementLocationInventory,
  getLocationQuantity,
  incrementLocationInventory,
  resolveOperationalLocation,
  setLocationInventory,
} from "../stores/location-context.service.js";
import { consumeInventoryLotsForMovement } from "../inventory-lots/inventoryLots.service.js";

const protectedProductFields = [
  "stockBaseQty",
  "defaultPricePerRateUnit",
  "retailPricePerRateUnit",
  "retailFromQuantity",
  "wholesalePricePerRateUnit",
  "wholesaleFromQuantity",
  "costPerRateUnit",
  "minPricePerRateUnit",
  "gstRate",
  "hsn",
  "mrp",
  "barcode",
  "sku",
  "sellingUnits",
  "variantAxes",
  "packagingMode",
  "batchTrackingEnabled",
  "drugSchedule",
  "isActive",
  "status",
];

const numericProtectedProductFields = new Set([
  "stockBaseQty",
  "defaultPricePerRateUnit",
  "retailPricePerRateUnit",
  "retailFromQuantity",
  "wholesalePricePerRateUnit",
  "wholesaleFromQuantity",
  "costPerRateUnit",
  "minPricePerRateUnit",
  "gstRate",
  "mrp",
]);

function normalizedProductApprovalValue(field, value) {
  if (numericProtectedProductFields.has(field)) return round2(Number(value ?? 0));
  if (["hsn", "barcode", "sku", "drugSchedule"].includes(field)) {
    const text = value == null ? "" : String(value).trim().toLowerCase();
    return text || null;
  }
  if (["batchTrackingEnabled", "isActive"].includes(field)) return Boolean(value);
  if (field === "status") return String(value ?? "active").trim().toLowerCase();
  if (field === "packagingMode") return String(value ?? "pooled").trim().toLowerCase();
  if (field === "variantAxes") {
    return (Array.isArray(value) ? value : []).map((axis) => ({
      name: String(axis?.name ?? "").trim().toLowerCase(),
      values: (Array.isArray(axis?.values) ? axis.values : []).map((item) => String(item).trim().toLowerCase()),
    }));
  }
  if (field === "sellingUnits") {
    return (Array.isArray(value) ? value : []).map((unit) => ({
      unitCode: String(unit?.unitCode ?? "").trim().toLowerCase(),
      barcode: String(unit?.barcode ?? "").trim() || null,
      conversionToBase: round2(Number(unit?.conversionToBase ?? 0)),
      defaultPrice: round2(Number(unit?.defaultPrice ?? 0)),
      minimumPrice: unit?.minimumPrice == null ? null : round2(Number(unit.minimumPrice)),
      maximumPrice: unit?.maximumPrice == null ? null : round2(Number(unit.maximumPrice)),
      costPrice: unit?.costPrice == null ? null : round2(Number(unit.costPrice)),
      onHandQty: unit?.onHandQty == null ? null : round2(Number(unit.onHandQty)),
      lowStockThreshold: unit?.lowStockThreshold == null ? null : round2(Number(unit.lowStockThreshold)),
      reorderLevel: unit?.reorderLevel == null ? null : round2(Number(unit.reorderLevel)),
      variantValue1: String(unit?.variantValue1 ?? "").trim().toLowerCase() || null,
      variantValue2: String(unit?.variantValue2 ?? "").trim().toLowerCase() || null,
      isDefault: Boolean(unit?.isDefault),
      isActive: unit?.isActive !== false,
    })).sort((a, b) => a.unitCode.localeCompare(b.unitCode));
  }
  return value;
}

function protectedProductChanges(existing, changes) {
  return protectedProductFields.filter((field) => {
    if (!Object.prototype.hasOwnProperty.call(changes ?? {}, field)) return false;
    return JSON.stringify(normalizedProductApprovalValue(field, existing?.[field]))
      !== JSON.stringify(normalizedProductApprovalValue(field, changes[field]));
  });
}

const SYNC_CONFLICT_RETENTION_DAYS = 90;
const SYNC_CONFLICT_SNAPSHOT_MAX_CHARS = 64 * 1024;
const SYNC_DEVICE_STALE_AFTER_MS = 15 * 60 * 1000;
const SYNC_DEVICE_ONLINE_WINDOW_MS = 5 * 60 * 1000;

function syncConflictExpiry() {
  return new Date(Date.now() + SYNC_CONFLICT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

function snapshotJson(value, fallback = null) {
  if (value === undefined || value === null) return fallback;
  const sanitized = removeSensitiveSyncFields(value);
  const serialized = JSON.stringify(sanitized);
  if (serialized.length <= SYNC_CONFLICT_SNAPSHOT_MAX_CHARS) return serialized;
  return JSON.stringify({
    truncated: true,
    originalCharacters: serialized.length,
    reason: "Conflict snapshot exceeded the 64 KiB privacy and storage limit",
  });
}

function publicSyncConflict(row) {
  if (!row) return null;
  return {
    id: row.id,
    source_event_id: row.sourceEventId,
    client_conflict_id: row.clientConflictId,
    device_id: row.deviceId,
    reported_by_user_id: row.reportedByUserId,
    entity_type: row.entityType,
    entity_id: row.entityId,
    reason_code: row.reasonCode,
    message: row.message,
    status: row.status,
    local_snapshot: safeJsonParse(row.localSnapshotJson),
    server_snapshot: safeJsonParse(row.serverSnapshotJson),
    base_snapshot: safeJsonParse(row.baseSnapshotJson),
    server_version: row.serverVersion,
    resolution: row.resolution,
    merged_payload: safeJsonParse(row.mergedPayloadJson),
    resolution_note: row.resolutionNote,
    resolved_by_user_id: row.resolvedByUserId,
    resolved_by_device_id: row.resolvedByDeviceId,
    version: row.version,
    detected_at: row.detectedAt?.toISOString?.() ?? row.detectedAt,
    resolved_at: row.resolvedAt?.toISOString?.() ?? row.resolvedAt,
    expires_at: row.expiresAt?.toISOString?.() ?? row.expiresAt,
    created_at: row.createdAt?.toISOString?.() ?? row.createdAt,
    updated_at: row.updatedAt?.toISOString?.() ?? row.updatedAt,
  };
}

export function conflictEntityFromEvent(event) {
  const type = String(event?.type ?? "UNKNOWN");
  const payload = getEventPayload(event);
  const nested = payload.product ?? payload.customer ?? payload.bill ?? payload.supplier ?? {};
  // Order matters: UDHAR_PAYMENT contains neither CUSTOMER nor BILL, while
  // RECORD_SUPPLIER_PAYMENT contains SUPPLIER. Financial and stock events must
  // never be mislabelled as a mutable contact conflict because that would make
  // the UI offer destructive "keep local/cloud" resolution for ledger history.
  let entityType = "sync_event";
  if (type.includes("DRAWER") || type.includes("DAILY_CLOSING")) entityType = "daily_closing";
  else if (type.includes("UDHAR") || type.includes("LEDGER_ADJUSTMENT")) entityType = "udhar";
  else if (type.includes("PAYMENT")) entityType = "payment";
  else if (type.includes("PURCHASE")) entityType = "purchase";
  else if (type.includes("BILL")) entityType = "bill";
  else if (type.includes("STOCK") || type.includes("DAMAGE")) entityType = "stock_ledger";
  else if (type.includes("PRODUCT")) entityType = "product";
  else if (type.includes("CUSTOMER")) entityType = "customer";
  else if (type.includes("SUPPLIER")) entityType = "supplier";
  const identityByEntity = {
    product: [payload.productId, payload.localProductId],
    customer: [payload.customerId, payload.localCustomerId],
    supplier: [payload.supplierId, payload.localSupplierId],
    bill: [payload.billId, payload.localBillId],
    udhar: [payload.ledgerEntryId, payload.paymentId, payload.customerId, payload.localCustomerId],
    payment: [payload.paymentId, payload.ledgerEntryId, payload.supplierId, payload.customerId],
    purchase: [payload.purchaseHistoryId, payload.localPurchaseHistoryId, payload.productId, payload.localProductId],
    stock_ledger: [payload.inventoryMovementId, payload.productId, payload.localProductId],
    daily_closing: [payload.date],
  };
  const entityId = [
    ...(identityByEntity[entityType] ?? []),
    nested.id,
    nested.localId,
    nested.local_id,
    getClientEventId(event),
  ].find((value) => typeof value === "string" && value.length > 0);
  return { entityType, entityId: entityId ?? "unknown" };
}

function canonicalConflictResolution(value) {
  if (value === "resolved_by_owner") return "use_server";
  if (value === "ignored_by_owner") return "dismiss";
  return value;
}

const MUTABLE_CONFLICT_ENTITIES = new Set(["product", "products", "customer", "customers", "supplier", "suppliers"]);

function conflictEntitySnapshot(rawSnapshot, entityType) {
  const snapshot = rawSnapshot && typeof rawSnapshot === "object" && !Array.isArray(rawSnapshot) ? rawSnapshot : {};
  const payload = snapshot.payload && typeof snapshot.payload === "object" && !Array.isArray(snapshot.payload) ? snapshot.payload : {};
  const singular = String(entityType).toLowerCase().replace(/s$/, "");
  for (const candidate of [payload[singular], snapshot[singular], payload.entity, snapshot.entity, payload, snapshot]) {
    if (
      candidate &&
      typeof candidate === "object" &&
      !Array.isArray(candidate) &&
      Object.keys(candidate).length > 0
    ) return candidate;
  }
  return {};
}

// Conflict snapshots are whole records captured off a device row or a server DTO, not
// hand-written patches: they carry client-only sync columns, server-managed columns, and
// `null` for every empty optional field. Feeding one straight into an update schema fails
// validation on the nulls alone ("Expected string, received null" for hsn/brand/imageUrl…),
// which is why every owner choice used to die with a generic error. Project the snapshot
// onto the fields an owner decision is actually allowed to move instead, so the outcome is
// deterministic and no unrelated schema strictness can break the resolve path.
function conflictText(value) {
  if (value === null) return null; // explicit "this field is empty in the chosen version"
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function conflictRequiredText(value) {
  const text = conflictText(value);
  return typeof text === "string" ? text : undefined;
}

function conflictNumber(value) {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function conflictBoolean(value) {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === 0) return value === 1;
  return undefined;
}

function conflictEnum(value, allowed) {
  const text = conflictRequiredText(value);
  return text && allowed.includes(text) ? text : undefined;
}

function compactConflictUpdate(candidate) {
  return Object.fromEntries(Object.entries(candidate).filter(([, value]) => value !== undefined));
}

// Stock, cost and packaging are deliberately absent: on-hand quantity, weighted-average
// cost and selling units move through their own primitives (stock ledger, purchase
// reconciliation, writeSellingUnits) and must never be restored by spreading a snapshot.
// The product-level price still flows to the default selling unit via updateProduct.
function conflictProductUpdate(selected) {
  return compactConflictUpdate({
    name: conflictRequiredText(selected.name),
    category: conflictRequiredText(selected.category),
    displayUnit: conflictRequiredText(selected.displayUnit),
    baseUnit: conflictRequiredText(selected.baseUnit),
    rateUnit: conflictRequiredText(selected.rateUnit),
    packagingMode: conflictEnum(selected.packagingMode, ["pooled", "per_pack"]),
    hsn: conflictText(selected.hsn),
    barcode: conflictText(selected.barcode),
    sku: conflictText(selected.sku),
    brand: conflictText(selected.brand),
    description: conflictText(selected.description),
    imageUrl: conflictText(selected.imageUrl),
    minPricePerRateUnit: conflictNumber(selected.minPricePerRateUnit),
    defaultPricePerRateUnit: conflictNumber(selected.defaultPricePerRateUnit),
    gstRate: conflictNumber(selected.gstRate),
    mrp: conflictNumber(selected.mrp),
    reorderLevel: conflictNumber(selected.reorderLevel),
    lowStockThreshold: conflictNumber(selected.lowStockThreshold),
    isLooseItem: conflictBoolean(selected.isLooseItem),
    batchTrackingEnabled: conflictBoolean(selected.batchTrackingEnabled),
    aliases: Array.isArray(selected.aliases)
      ? selected.aliases.filter((alias) => typeof alias === "string" && alias.trim().length > 0)
      : undefined,
    // Trade details ride the snapshot so choosing a version restores the fabric,
    // the salt or the OEM number along with everything else on the row. The
    // service merges rather than replaces, so this can only add or overwrite the
    // keys the chosen version actually carried — a detail the other version had
    // and this one never mentioned survives the resolution.
    attributes: selected.attributes && typeof selected.attributes === "object" && !Array.isArray(selected.attributes)
      ? selected.attributes
      : undefined,
  });
}

// udharAmount/totalUdhar stay out: the outstanding balance is ledger-derived, never
// restorable from a snapshot.
function conflictCustomerUpdate(selected) {
  return compactConflictUpdate({
    name: conflictRequiredText(selected.name),
    mobile: conflictText(selected.mobile),
    address: conflictText(selected.address),
    gstNumber: conflictText(selected.gstNumber),
    stateCode: conflictText(selected.stateCode),
    type: conflictEnum(selected.type, ["regular", "udhar"]),
    udharLimit: selected.udharLimit,
    dueDate: selected.dueDate,
    promiseToPayDate: selected.promiseToPayDate,
    notes: selected.notes,
  });
}

function conflictSupplierUpdate(selected) {
  return compactConflictUpdate({
    name: conflictRequiredText(selected.name),
    mobile: conflictText(selected.mobile),
    address: conflictText(selected.address),
  });
}

async function applyMutableConflictChoice(shopId, conflict, resolution, mergedPayload) {
  const entityType = String(conflict.entityType ?? "").toLowerCase();
  if (!MUTABLE_CONFLICT_ENTITIES.has(entityType)) {
    throw new AppError(
      "Financial, stock, bill, payment, udhar, and purchase conflicts cannot be overwritten. Use the record's reversal or compensating-entry workflow.",
      409,
      "SYNC_CONFLICT_COMPENSATING_ENTRY_REQUIRED",
    );
  }
  const local = safeJsonParse(conflict.localSnapshotJson) ?? {};
  const server = safeJsonParse(conflict.serverSnapshotJson) ?? {};
  const selected = resolution === "manual_merge"
    ? mergedPayload
    : resolution === "use_local"
      ? conflictEntitySnapshot(local, entityType)
      : conflictEntitySnapshot(server, entityType);
  const hasSelection = selected && typeof selected === "object" && !Array.isArray(selected)
    && Object.keys(selected).length > 0;
  if (!hasSelection) {
    // "Keep cloud" means leave the server record exactly as it stands, so there is
    // nothing to write and nothing that needs writing. A refusal answers with a
    // message rather than a record (PACKAGING_UNIT_HAS_STOCK, for one), so those
    // conflicts are stored with no server snapshot — and used to dead-end here with
    // "the selected version is incomplete", leaving the shop a review it could never
    // clear. Only use_local and manual_merge genuinely need a payload to apply.
    if (resolution === "use_server") return null;
    throw new AppError("The selected conflict version is unavailable", 409, "SYNC_CONFLICT_SNAPSHOT_MISSING");
  }

  const id = String(selected.serverId ?? selected.server_id ?? selected.id ?? conflict.entityId ?? "");
  if (!id) throw new AppError("Conflict record identity is unavailable", 409, "SYNC_CONFLICT_ENTITY_ID_MISSING");
  const projected = entityType.startsWith("product")
    ? conflictProductUpdate(selected)
    : entityType.startsWith("customer")
      ? conflictCustomerUpdate(selected)
      : conflictSupplierUpdate(selected);
  if (Object.keys(projected).length === 0) {
    throw new AppError("The selected conflict version has no restorable fields", 409, "SYNC_CONFLICT_SNAPSHOT_MISSING");
  }
  if (entityType.startsWith("product")) {
    await updateProduct(shopId, id, updateProductSchema.parse(projected));
  } else if (entityType.startsWith("customer")) {
    const parsed = updateCustomerSchema.parse(projected);
    delete parsed.udharAmount;
    await updateCustomer(shopId, id, parsed);
  } else {
    await updateSupplier(shopId, id, updateSupplierSchema.parse(projected));
  }
  return selected;
}

export async function reportSyncConflict(shopId, input, actor = {}) {
  // A push conflict is already durable on the server under sourceEventId. Older
  // clients still report the same item after receiving the push response; link
  // that client id to the authoritative row instead of creating a second owner
  // review card for one failed operation.
  const linkedSourceEventId = typeof input.server_version === "string"
    ? input.server_version.trim()
    : "";
  if (linkedSourceEventId) {
    const sourceConflict = await db.syncConflict.findFirst({
      where: {
        shopId,
        sourceEventId: linkedSourceEventId,
        entityType: input.entity_type,
        entityId: input.entity_id,
      },
    });
    if (sourceConflict) {
      let linked = sourceConflict;
      if (!sourceConflict.clientConflictId) {
        const occupiedClientId = await db.syncConflict.findFirst({
          where: { shopId, clientConflictId: input.client_conflict_id },
          select: { id: true },
        });
        if (!occupiedClientId) {
          try {
            linked = await db.syncConflict.update({
              where: { id: sourceConflict.id },
              data: { clientConflictId: input.client_conflict_id },
            });
          } catch {
            linked = await db.syncConflict.findUnique({ where: { id: sourceConflict.id } }) ?? sourceConflict;
          }
        }
      }
      return publicSyncConflict(linked);
    }
  }
  const create = {
    shopId,
    clientConflictId: input.client_conflict_id,
    deviceId: actor.deviceId ?? null,
    reportedByUserId: actor.userId ?? null,
    entityType: input.entity_type,
    entityId: input.entity_id,
    reasonCode: input.reason_code,
    message: input.message,
    status: "open",
    localSnapshotJson: snapshotJson(input.local_snapshot, "{}"),
    serverSnapshotJson: snapshotJson(input.server_snapshot),
    baseSnapshotJson: snapshotJson(input.base_snapshot),
    serverVersion: input.server_version == null ? null : String(input.server_version),
    expiresAt: syncConflictExpiry(),
  };
  const row = await db.syncConflict.upsert({
    where: {
      shopId_clientConflictId: {
        shopId,
        clientConflictId: input.client_conflict_id,
      },
    },
    create,
    update: {
      deviceId: create.deviceId,
      reportedByUserId: create.reportedByUserId,
      reasonCode: create.reasonCode,
      message: create.message,
      localSnapshotJson: create.localSnapshotJson,
      serverSnapshotJson: create.serverSnapshotJson,
      baseSnapshotJson: create.baseSnapshotJson,
      serverVersion: create.serverVersion,
      expiresAt: create.expiresAt,
    },
  });
  return publicSyncConflict(row);
}

export async function listSyncConflicts(shopId, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 100);
  const decoded = decodeCursor(options.cursor);
  const where = {
    shopId,
    ...(options.status && options.status !== "all" ? { status: options.status } : {}),
    ...(options.entity_type ? { entityType: options.entity_type } : {}),
    ...(decoded
      ? {
          OR: [
            { createdAt: { lt: decoded.date } },
            { createdAt: decoded.date, id: { lt: decoded.id } },
          ],
        }
      : {}),
  };
  const [rows, open, resolved, dismissed] = await Promise.all([
    db.syncConflict.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    }),
    db.syncConflict.count({ where: { shopId, status: "open" } }),
    db.syncConflict.count({ where: { shopId, status: "resolved" } }),
    db.syncConflict.count({ where: { shopId, status: "dismissed" } }),
  ]);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    conflicts: page.map(publicSyncConflict),
    summary: { open, resolved, dismissed },
    pagination: {
      hasMore,
      nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null,
      limit,
    },
  };
}

export async function resolveSyncConflict(shopId, input, actor = {}) {
  const existing = await db.syncConflict.findFirst({
    where: {
      shopId,
      OR: [
        { id: input.conflict_id },
        { clientConflictId: input.conflict_id },
      ],
    },
  });
  if (!existing) throw new AppError("Sync conflict not found", 404, "SYNC_CONFLICT_NOT_FOUND");

  const resolution = canonicalConflictResolution(input.resolution);
  const targetStatus = resolution === "dismiss" ? "dismissed" : "resolved";
  if (existing.status !== "open") {
    if (existing.status === targetStatus && existing.resolution === resolution) {
      return publicSyncConflict(existing);
    }
    throw new AppError("Sync conflict was already resolved by another device", 409, "SYNC_CONFLICT_ALREADY_RESOLVED");
  }

  const expectedVersion = input.expected_version ?? existing.version;
  const resolvedAt = new Date();
  const claimed = await db.syncConflict.updateMany({
    where: {
      id: existing.id,
      shopId,
      status: "open",
      version: expectedVersion,
    },
    data: {
      status: "resolving",
      version: { increment: 1 },
      expiresAt: syncConflictExpiry(),
    },
  });
  if (claimed.count !== 1) {
    throw new AppError("Sync conflict changed on another device; refresh before resolving", 409, "SYNC_CONFLICT_VERSION_MISMATCH");
  }
  let selectedPayload = input.merged_payload;
  try {
    if (targetStatus === "resolved") {
      selectedPayload = await applyMutableConflictChoice(shopId, existing, resolution, input.merged_payload);
    }
  } catch (error) {
    // Undo the whole claim, version included. Reopening while leaving the version
    // incremented burned a number the device can never learn: it keeps sending the
    // expected_version it was given, so every later attempt failed the optimistic
    // check with "changed on another device" and refreshing did not help — one
    // failed decision locked the review out of being resolved at all.
    await db.syncConflict.updateMany({
      where: { id: existing.id, shopId, status: "resolving", version: expectedVersion + 1 },
      data: { status: "open", version: { decrement: 1 }, expiresAt: syncConflictExpiry() },
    });
    throw error;
  }
  const updated = await db.syncConflict.update({
    where: { id: existing.id },
    data: {
      status: targetStatus,
      resolution,
      mergedPayloadJson: snapshotJson(selectedPayload),
      resolutionNote: input.note ?? null,
      resolvedByUserId: actor.userId ?? null,
      resolvedByDeviceId: actor.deviceId ?? null,
      resolvedAt,
      expiresAt: syncConflictExpiry(),
    },
  });
  const sourceIdentity = existing.sourceEventId
    ?? (existing.clientConflictId && existing.serverVersion ? String(existing.serverVersion) : null);
  let linkedConflictIds = [];
  if (sourceIdentity) {
    const linkedConflicts = await db.syncConflict.findMany({
      where: {
        shopId,
        id: { not: existing.id },
        status: "open",
        entityType: existing.entityType,
        entityId: existing.entityId,
        OR: [
          { sourceEventId: sourceIdentity },
          { sourceEventId: null, serverVersion: sourceIdentity },
        ],
      },
      select: { id: true },
    });
    linkedConflictIds = linkedConflicts.map((conflict) => conflict.id);
    if (linkedConflictIds.length > 0) {
      await db.syncConflict.updateMany({
        where: { shopId, id: { in: linkedConflictIds }, status: "open" },
        data: {
          status: targetStatus,
          resolution,
          mergedPayloadJson: snapshotJson(selectedPayload),
          resolutionNote: input.note ?? null,
          resolvedByUserId: actor.userId ?? null,
          resolvedByDeviceId: actor.deviceId ?? null,
          resolvedAt,
          expiresAt: syncConflictExpiry(),
          version: { increment: 1 },
        },
      });
    }
  }
  await createAuditLog({
    shopId,
    userId: actor.userId ?? null,
    action: "SYNC_CONFLICT_RESOLVED",
    entityType: "SyncConflict",
    entityId: existing.id,
    before: { status: existing.status, version: existing.version },
    after: { status: updated.status, resolution: updated.resolution, version: updated.version },
    metadata: {
      deviceId: actor.deviceId ?? null,
      entityType: existing.entityType,
      entityId: existing.entityId,
      reasonCode: existing.reasonCode,
      linkedConflictIds,
    },
  });
  return publicSyncConflict(updated);
}

/** Not async: the write is handed to the transaction that ends the event, and awaiting it here would run it alone. */
function writeSyncEventConflict(shopId, event, classified, error, user, serverVersion) {
  const eventId = getClientEventId(event);
  const entity = conflictEntityFromEvent(event);
  const message = error?.message || "Sync event conflict";
  return db.syncConflict.upsert({
    where: { shopId_sourceEventId: { shopId, sourceEventId: eventId } },
    create: {
      shopId,
      sourceEventId: eventId,
      deviceId: user?.deviceId ?? null,
      reportedByUserId: user?.userId ?? null,
      entityType: entity.entityType,
      entityId: entity.entityId,
      reasonCode: classified.code,
      message,
      localSnapshotJson: snapshotJson(event, "{}"),
      serverSnapshotJson: snapshotJson(error?.serverSnapshot ?? error?.server_record),
      serverVersion,
      expiresAt: syncConflictExpiry(),
    },
    update: {
      reasonCode: classified.code,
      message,
      localSnapshotJson: snapshotJson(event, "{}"),
      serverSnapshotJson: snapshotJson(error?.serverSnapshot ?? error?.server_record),
      serverVersion,
      expiresAt: syncConflictExpiry(),
    },
  });
}

const SYNC_EVENT_CONTENT_CHANGED = "SYNC_EVENT_CONTENT_CHANGED";
// Installed tills hide a message that says "purchase" or "payment", or is over 160 characters.
const SYNC_EVENT_CONTENT_CHANGED_MESSAGE = "An earlier copy of this entry had different details, so this one was not saved. Check both before entering it again.";

/**
 * A known event id came back with other content. It is parked for the owner in a review of
 * its own: `sourceEventId` stays empty because that one belongs to the first event, whose
 * row, result, mappings and conflict are not touched. The same change sent again finds the
 * review it already has.
 */
async function refuseChangedSyncEvent(shopId, event, { existing, comparison }, user) {
  const eventId = getClientEventId(event);
  const { type } = event;
  const sent = JSON.stringify([eventId, type, removeSensitiveSyncFields(getEventPayload(event))]);
  const key = { shopId, clientConflictId: `changed-event-${crypto.createHash("sha256").update(sent).digest("hex")}` };
  const about = {
    source_event_id: eventId,
    type: existing.type,
    status: existing.status,
    first_sent_at: existing.createdAt,
    changed_fields: comparison.fields,
    comparison_version: comparison.version,
  };

  let row = await db.syncConflict.findUnique({ where: { shopId_clientConflictId: key } });
  if (!row) {
    try {
      row = await db.syncConflict.create({
        data: {
          ...key,
          deviceId: user?.deviceId ?? null,
          reportedByUserId: user?.userId ?? null,
          ...conflictEntityFromEvent(event),
          reasonCode: SYNC_EVENT_CONTENT_CHANGED,
          message: SYNC_EVENT_CONTENT_CHANGED_MESSAGE,
          localSnapshotJson: snapshotJson(event, "{}"),
          // Beside it, what was sent first. Another type's content is not a version of this record.
          serverSnapshotJson: existing.type === type ? snapshotJson(comparison.firstEvent?.payload) : null,
          baseSnapshotJson: snapshotJson(about),
          expiresAt: syncConflictExpiry(),
        },
      });
      await createAuditLog({
        shopId,
        userId: user?.userId,
        deviceId: user?.deviceId ?? null,
        action: "OFFLINE_SYNC_CONFLICT",
        entityType: "SyncConflict",
        entityId: row.id,
        metadata: { eventId, type, code: SYNC_EVENT_CONTENT_CHANGED, first: about },
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      row = await db.syncConflict.findUniqueOrThrow({ where: { shopId_clientConflictId: key } });
    }
  }

  return buildSyncResult({
    eventId,
    type,
    status: "conflict",
    success: false,
    code: SYNC_EVENT_CONTENT_CHANGED,
    error: SYNC_EVENT_CONTENT_CHANGED_MESSAGE,
    result: { code: SYNC_EVENT_CONTENT_CHANGED, retryable: false, conflict: publicSyncConflict(row), conflict_id: row.id },
  });
}

// Bills cancelled/restored offline before their first sync have no server id yet, so the
// client legitimately sends `serverBillId: null` (and a null/short reason). `.optional()` only
// tolerates a *missing* key, not an explicit null, and `.default()` never fires for null — so
// these were rejected with `INVALID_EVENT` and got stuck as conflicts. Accept nullish ids, and
// coerce a null/blank/too-short reason to the default instead of throwing.
const nullishBillId = z.string().min(1).nullish();
const cancellationReason = (fallback) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim().length >= 3 ? value.trim() : undefined),
    z.string().default(fallback),
  );

const cancelPayloadSchema = z.object({
  billId: nullishBillId,
  serverBillId: nullishBillId,
  reason: cancellationReason("Offline cancellation sync"),
}).passthrough();


const restoreBillPayloadSchema = z.object({
  billId: nullishBillId,
  serverBillId: nullishBillId,
  reason: cancellationReason("Offline restore sync"),
}).passthrough();

const createProductPayloadSchema = z.object({
  product: createProductSchema.optional(),
}).passthrough();

const drawerCountPayloadSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  openingCashPaise: z.number().int().min(0).max(2_000_000_000).default(0),
  manualCashInPaise: z.number().int().min(0).max(2_000_000_000).default(0),
  manualCashOutPaise: z.number().int().min(0).max(2_000_000_000).default(0),
  countedCashPaise: z.number().int().min(0).max(2_000_000_000),
  clientExpectedCashPaise: z.number().int().min(-2_000_000_000).max(2_000_000_000).optional(),
  baseRevision: z.number().int().min(0).max(2_000_000_000).default(0),
  countedAt: z.string().datetime(),
  storeId: z.string().min(1).optional(),
}).passthrough();

const productIdPayloadSchema = z.object({
  productId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  reason: z.string().optional(),
}).passthrough();

const updateProductPayloadSchema = z.object({
  productId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  changes: updateProductSchema.optional(),
}).passthrough();

/**
 * Capture-on-first-scan, arriving from the outbox.
 *
 * The client may only know its own local product id when the bind is queued (the product
 * itself can still be an unsynced CREATE_PRODUCT in the same batch), so every id spelling
 * is accepted here and resolved through the normal id-mapping path.
 */
const bindProductBarcodePayloadSchema = z.object({
  barcode: z.string().trim().min(1).max(64),
  serverProductId: z.string().min(1).optional(),
  productId: z.string().min(1).optional(),
  localProductId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
}).passthrough();

const adjustStockPayloadSchema = z.object({
  adjustmentType: z.enum(["correction", "damage"]).default("correction"),
  productId: z.string().min(1),
  newStockBaseQty: quantityAmount().optional(),
  quantity: quantityAmount({ positive: true }).optional(),
  enteredUnit: z.string().optional(),
  note: z.string().optional(),
}).passthrough();

const udharPaymentPayloadSchema = z.object({
  customerId: z.string().min(1),
  amount: moneyAmount({ positive: true }).optional(),
  mode: z.enum(["cash", "upi", "bank"]).optional(),
  note: z.string().optional(),
  payment: udharPaymentSchema.optional(),
}).passthrough();

const ledgerAdjustmentPayloadSchema = z.object({
  ledgerEntryId: z.string().min(1).optional(),
  customerId: z.string().min(1),
  amount: moneyAmount({ min: -100_000_000 }),
  note: z.string().optional(),
}).passthrough();

const reverseUdharPaymentPayloadSchema = z.object({
  ledgerEntryId: z.string().min(1).optional(),
  serverLedgerEntryId: z.string().min(1).optional(),
  customerId: z.string().min(1),
  reason: z.string().min(3).default("Offline udhar payment reversal sync"),
}).passthrough();

const customerLifecyclePayloadSchema = z.object({
  customerId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  reason: z.string().optional(),
}).passthrough();

const createSupplierPayloadSchema = z.object({
  supplier: createSupplierSchema.optional(),
}).passthrough();

const updateSupplierPayloadSchema = z.object({
  supplierId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  changes: updateSupplierSchema.optional(),
}).passthrough();

const supplierLifecyclePayloadSchema = z.object({
  supplierId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  reason: z.string().optional(),
}).passthrough();

const stockPurchasePayloadSchema = purchaseSchema;

const stockSalePayloadSchema = z.object({
  productId: z.string().min(1),
  quantity: quantityAmount({ positive: true }),
  enteredUnit: z.string().min(1),
  note: z.string().optional(),
  allowNegativeStock: z.boolean().optional(),
  allowStockShortfall: z.boolean().optional(),
  negativeStockAllowed: z.boolean().optional(),
}).passthrough();

const purchaseBillLifecyclePayloadSchema = z.object({
  purchaseHistoryId: z.string().min(1).optional().nullable(),
  purchaseBillId: z.string().min(1).optional().nullable(),
  stockLedgerId: z.string().min(1).optional().nullable(),
  movementId: z.string().min(1).optional().nullable(),
  inventoryMovementId: z.string().min(1).optional().nullable(),
  localPurchaseHistoryId: z.string().min(1).optional().nullable(),
  localMovementId: z.string().min(1).optional().nullable(),
  productId: z.string().min(1).optional().nullable(),
  supplierId: z.string().min(1).optional().nullable(),
  supplierName: z.string().optional().nullable(),
  invoiceNumber: z.string().optional().nullable(),
  billAmount: moneyAmount().optional(),
  purchasePaidAmount: moneyAmount().optional(),
  purchaseDueAmount: moneyAmount().optional(),
  purchasePaymentStatus: z.string().optional(),
  purchasePaymentMode: z.string().optional().nullable(),
  quantity: quantityAmount({ positive: true }).optional(),
  enteredUnit: z.string().trim().min(1).optional(),
  // The same correction in the size's own pieces, for a product that counts each size apart.
  sellingUnitQty: quantityAmount({ positive: true }).optional(),
  sellingUnitCode: z.string().trim().min(1).optional().nullable(),
  locationId: z.string().trim().min(1).optional().nullable(),
  match: z.record(z.any()).optional(),
}).passthrough();

const supplierPaymentPayloadSchema = z.object({
  purchaseHistoryId: z.string().min(1).optional().nullable(),
  purchaseBillId: z.string().min(1).optional().nullable(),
  localPurchaseHistoryId: z.string().min(1).optional().nullable(),
  paymentId: z.string().min(1),
  amount: moneyAmount({ positive: true }),
  mode: z.enum(["cash", "upi", "bank", "card"]).default("cash"),
  reference: z.string().max(120).optional().nullable(),
  paidAt: z.string().datetime().optional(),
  match: z.record(z.any()).optional(),
}).passthrough();

const reverseSupplierPaymentPayloadSchema = z.object({
  paymentId: z.string().min(1),
  reason: z.string().trim().min(3).max(240),
}).passthrough();


const updateCustomerPayloadSchema = z.object({
  customerId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  baseUpdatedAt: z.string().datetime().optional(),
  changes: updateCustomerSchema.optional(),
}).passthrough();

const SYNC_ENTITY_TYPES = Object.freeze({
  PRODUCT: "product",
  CUSTOMER: "customer",
  BILL: "bill",
  SUPPLIER: "supplier",
  LEDGER_ENTRY: "ledger_entry",
  PURCHASE_HISTORY: "purchase_history",
  STOCK_LEDGER: "inventory_movement",
  EXPENSE: "expense",
});

const SYNC_PROCESSING_STALE_MS = 2 * 60 * 1000;

/**
 * The lines and tenders a pulled bill carries.
 *
 * A pull is the same offline replica /api/bills serves, delivered far more often:
 * every device, on a cadence that starts at 2.5s. So it sends the same columns —
 * the ones a column-by-column audit found a reader for — rather than whole rows.
 *
 * What that leaves out, measured over 397 one-line bills (1136KB of payload,
 * 99.9% of it bills): the seven BillItem *Paise mirrors, which no screen reads
 * because the client does its money in the Float columns, and the eight Payment
 * columns with no reader reachable through a bill. 156KB of that response, and
 * the same share of every incremental pull after it.
 *
 * `items: true` is NOT the same thing as this, and going back to it would quietly
 * put all fifteen columns back on every device's sync. Both pull protocols use
 * this, and tests/sync-pull-carries-the-same-replica.examples.js holds them to it.
 */
const PULL_BILL_CHILDREN = {
  items: { select: BILL_REPLICA_ITEM_COLUMNS },
  payments: BILL_REPLICA_PAYMENT_SELECT,
};

/**
 * Pull all data changed on or after `since`, with optional cursor-keyset pagination.
 *
 * Pagination design:
 *   - Each entity is independently limited to `limit` rows (default 500, max 1000).
 *   - Records are ordered by (updatedAt ASC, id ASC) — deterministic, no skips.
 *   - Keyset clause: (updatedAt > cursorDate) OR (updatedAt = cursorDate AND id > cursorId)
 *   - `hasMore` is true if ANY entity returned exactly `limit` rows (may have more pages).
 *   - `nextCursor` is the updatedAt|id of the last record returned across all entities.
 *   - The `sync` metadata object is a NEW top-level field in data; all existing fields
 *     (products, customers, bills, stockLedger, udharLedger, syncedAt) are unchanged.
 *
 * StockLedger: previously filtered by createdAt. Changed to updatedAt for consistency.
 *   StockLedger is append-only, so updatedAt == createdAt on all existing rows —
 *   this change is safe and produces identical results for current data.
 *
 * Soft-deleted products/customers are included when their updatedAt >= since,
 * so the frontend can remove/mark them locally.
 *
 * Tenant isolation: every query is scoped by shopId from the JWT.
 */
/**
 * Bills carry their durable client identity — clientBillId, idempotencyKey,
 * sourceDeviceId — as real columns, persisted by confirmBill. pullSince returns
 * those columns directly on EVERY bill (Prisma findMany with no `select` includes
 * them), so the client can always collapse a pending local bill into its synced
 * server twin by clientBillId, with no dependence on any recent-events window.
 *
 * This fallback exists ONLY for legacy rows whose clientBillId column is still
 * null (created before the durable-identity migration). For those — and only
 * those — it reconstructs the identity from the original CREATE_BILL sync event.
 * Bills that already have the column are returned untouched and never re-query
 * the event log. Capped at a recent window because null-id rows are old and rare;
 * any that fall outside it are still covered by the client's content/time
 * heuristic. Never clobbers a real column value.
 */
async function backfillLegacyBillIdentity(shopId, bills) {
  const legacy = bills.filter((bill) => !bill.clientBillId && !bill.idempotencyKey);
  if (legacy.length === 0) return bills; // common path: every bill already carries the columns
  const events = await db.offlineSyncEvent.findMany({
    where: { shopId, type: SYNC_EVENT_TYPES.CREATE_BILL, status: SYNC_EVENT_STATUSES.SYNCED },
    orderBy: { updatedAt: "desc" },
    take: 500,
    select: { resultJson: true, requestJson: true },
  });
  const identityByBillId = new Map();
  for (const event of events) {
    const result = safeJsonParse(event.resultJson);
    const request = safeJsonParse(event.requestJson);
    const billId = result?.billId ?? result?.serverBillId ?? result?.bill?.id;
    if (!billId || identityByBillId.has(billId)) continue;
    const clientBillId = result?.clientBillId ?? result?.client_bill_id
      ?? request?.payload?.clientBillId ?? request?.payload?.localBillId
      ?? request?.payload?.local_bill_id ?? null;
    const idempotencyKey = result?.idempotencyKey ?? result?.idempotency_key
      ?? request?.payload?.idempotencyKey ?? request?.payload?.idempotency_key ?? null;
    const sourceDeviceId = result?.sourceDeviceId ?? request?.payload?.sourceDeviceId ?? null;
    if (clientBillId || idempotencyKey) {
      identityByBillId.set(billId, { clientBillId, idempotencyKey, sourceDeviceId });
    }
  }
  if (identityByBillId.size === 0) return bills;
  return bills.map((bill) => {
    if (bill.clientBillId || bill.idempotencyKey) return bill; // never overwrite a real column
    const identity = identityByBillId.get(bill.id);
    if (!identity) return bill;
    return {
      ...bill,
      clientBillId: identity.clientBillId ?? bill.clientBillId ?? null,
      idempotencyKey: identity.idempotencyKey ?? bill.idempotencyKey ?? null,
      sourceDeviceId: bill.sourceDeviceId ?? identity.sourceDeviceId ?? null,
    };
  });
}

async function attachSupplierPayments(shopId, purchases) {
  if (!purchases.length) return purchases;
  const entries = await db.financialLedger.findMany({
    where: { shopId, purchaseBillId: { in: purchases.map((row) => row.id) }, sourceType: { in: ["supplier_payment", "supplier_payment_reversal"] } },
    orderBy: [{ businessDate: "asc" }, { id: "asc" }],
    // Only what is sent below. The whole row, with its evidenceJson, is nearly four times as large.
    select: { id: true, sourceType: true, sourceId: true, purchaseBillId: true, supplierId: true, amountPaise: true, paymentMode: true, businessDate: true, createdAt: true },
  });
  const byPurchase = new Map();
  for (const entry of entries) {
    const rows = byPurchase.get(entry.purchaseBillId) ?? [];
    rows.push({
      id: entry.id, server_id: entry.id,
      ...(entry.sourceType === "supplier_payment" ? { local_id: entry.sourceId } : {}),
      kind: "supplier_payment", status: "active", sync_status: "synced",
      purchase_history_id: entry.purchaseBillId, supplier_id: entry.supplierId,
      amount: Number(entry.amountPaise) / 100, mode: entry.paymentMode,
      paid_at: entry.businessDate, created_at: entry.createdAt,
      ...(entry.sourceType === "supplier_payment_reversal" ? { reverses_payment_id: entry.sourceId } : {}),
    });
    byPurchase.set(entry.purchaseBillId, rows);
  }
  return purchases.map((purchase) => ({ ...purchase, supplierPayments: byPurchase.get(purchase.id) ?? [] }));
}

export async function pullSince(shopId, since, { cursor, limit, cursors, role, afterSeq } = {}) {
  if (afterSeq !== undefined) return pullBySequence(shopId, afterSeq, { limit, role });
  const sinceDate = new Date(since);
  limit = Math.min(
    typeof limit === "number" ? limit : PULL_DEFAULT_LIMIT,
    PULL_MAX_LIMIT
  );

  // Kept explicit for the legacy static/runtime contract: old clients pass a single cursor.
  const legacyCursorParsed = decodeCursor(cursor);
  const entityCursorMap = buildEntityCursorMap({ legacyCursor: legacyCursorParsed ? cursor : null, cursors });

  function buildWhere(entityName, extraWhere = {}) {
    const base = { shopId, updatedAt: { gte: sinceDate }, ...extraWhere };
    const cursorParsed = decodeCursor(entityCursorMap[entityName]);
    if (!cursorParsed) return base;
    return {
      ...base,
      OR: [
        { updatedAt: { gt: cursorParsed.date } },
        { updatedAt: cursorParsed.date, id: { gt: cursorParsed.id } },
      ],
    };
  }

  const orderBy = [{ updatedAt: "asc" }, { id: "asc" }];

  // A cashier device receives no suppliers, purchase history or expenses. That was
  // already true of the RESPONSE — the rows were fetched and then replaced with []
  // on the way out — but it was not true of the work, and it was not true of the
  // cursor.
  //
  // The cursor is the part that mattered. It advanced off rows the device never
  // got, and it is keyed `entity:<name>` against tenant/store/device — not against
  // the user. So a cashier syncing on the counter machine moved the suppliers
  // cursor past the shop's whole supplier history, and when the owner signed in on
  // that same machine the next pull started AFTER it. Those rows were never
  // delivered and nothing re-requests them: clearSyncCursors() only runs inside
  // forceCloudSnapshotImport(), which has no callers. The device would show an
  // empty supplier list and no expense history for good, while sync reported it
  // was up to date.
  //
  // Not querying at all fixes both: no work, and the cursor stays where it is, so
  // whoever signs in next with the role to see those rows gets them from there.
  const privileged = role === "owner" || role === "admin";

  const [products, customers, rawBills, stockLedger, udharLedger, suppliers, purchaseHistory, expenses] = await Promise.all([
    db.product.findMany({
      where: buildWhere("products"),
      include: { sellingUnits: { orderBy: [{ isDefault: "desc" }, { name: "asc" }] } },
      orderBy,
      take: limit,
    }),
    db.customer.findMany({ where: buildWhere("customers"), orderBy, take: limit }),
    db.bill.findMany({ where: buildWhere("bills"), include: PULL_BILL_CHILDREN, orderBy, take: limit }),
    db.stockLedger.findMany({ where: buildWhere("stockLedger"), orderBy, take: limit }),
    db.udharLedger.findMany({ where: buildWhere("udharLedger"), orderBy, take: limit }),
    privileged ? db.supplier.findMany({ where: buildWhere("suppliers"), orderBy, take: limit }) : [],
    privileged ? db.purchaseHistory.findMany({ where: buildWhere("purchaseHistory"), orderBy, take: limit }) : [],
    privileged ? db.expense.findMany({ where: buildWhere("expenses"), orderBy, take: limit }) : [],
  ]);
  const bills = await backfillLegacyBillIdentity(shopId, rawBills);

  const entitySets = { products, customers, bills, stockLedger, udharLedger, suppliers, purchaseHistory, expenses };
  const hasMoreByEntity = Object.fromEntries(
    Object.entries(entitySets).map(([entity, rows]) => [entity, rows.length === limit])
  );
  const hasMore = Object.values(hasMoreByEntity).some(Boolean);

  // Production-safe pagination: every entity advances independently. This prevents
  // a large customers page, for example, from being skipped when products/bills
  // advance a shared cursor. Empty entity pages keep their prior cursor.
  const entityCursors = Object.fromEntries(
    Object.entries(entitySets).map(([entity, rows]) => [
      entity,
      rows.length ? encodeCursor(rows[rows.length - 1].updatedAt, rows[rows.length - 1].id) : (entityCursorMap[entity] ?? null),
    ])
  );

  const lastRecord = findLastRecord(Object.values(entitySets));
  const nextCursor = lastRecord ? encodeCursor(lastRecord.updatedAt, lastRecord.id) : null;
  const returnedCount = Object.values(entitySets).reduce((sum, rows) => sum + rows.length, 0);

  // Role-aware redaction: a cashier/staff device must not receive cost or profit data
  // (it lives in inspectable IndexedDB even when the UI hides it). Products and bills
  // are still fetched whole and redacted here, because the device does need the rest
  // of those rows; the three entity types it needs nothing from were not fetched at
  // all, and their cursors stayed put with them.
  return {
    syncedAt: new Date().toISOString(),
    products: privileged ? products : products.map(redactProductCostForCashier),
    customers,
    bills: privileged ? bills : bills.map(redactBillProfitForCashier),
    stockLedger,
    udharLedger,
    // Already [] for an unprivileged role — it was never queried.
    suppliers,
    purchaseHistory: privileged ? await attachSupplierPayments(shopId, purchaseHistory) : [],
    expenses,
    sync: {
      hasMore,
      hasMoreByEntity,
      nextCursor, // legacy single cursor for old clients; new clients should use entityCursors.
      entityCursors,
      serverTime: new Date().toISOString(),
      limit,
      returnedCount,
    },
  };
}

const CASHIER_HIDDEN_PRODUCT_FIELDS = ["costPerRateUnit", "costPerRateUnitPaise"];
const CASHIER_HIDDEN_SELLING_UNIT_FIELDS = ["costPrice", "costPricePaise"];
const CASHIER_HIDDEN_BILL_FIELDS = ["grossProfit", "grossProfitPaise"];
const CASHIER_HIDDEN_BILL_ITEM_FIELDS = [
  "costPerRateUnit", "costPerRateUnitPaise",
  "lineCost", "lineCostPaise",
  "lineProfit", "lineProfitPaise",
];

function omitFields(row, fields) {
  if (!row || typeof row !== "object") return row;
  const clone = { ...row };
  for (const field of fields) delete clone[field];
  return clone;
}

function redactProductCostForCashier(product) {
  const redacted = omitFields(product, CASHIER_HIDDEN_PRODUCT_FIELDS);
  if (Array.isArray(redacted.sellingUnits)) {
    redacted.sellingUnits = redacted.sellingUnits.map((unit) => omitFields(unit, CASHIER_HIDDEN_SELLING_UNIT_FIELDS));
  }
  return redacted;
}

export async function getCurrentServerSeq(shopId) {
  const aggregate = await db.changeLog.aggregate({ where: { shopId }, _max: { seq: true } });
  return String(aggregate._max.seq ?? 0n);
}

function databaseSequence(value) {
  if (!/^\d+$/.test(String(value))) {
    throw new AppError("Server sequence must be a non-negative integer", 400, "SYNC_ACK_INVALID");
  }
  if (!env.DATABASE_URL.startsWith("file:")) return BigInt(value);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new AppError("Server sequence exceeds the supported local range", 400, "SYNC_ACK_INVALID");
  }
  return parsed;
}

export async function acknowledgeDeviceSequence(shopId, deviceId, serverSeq) {
  if (!deviceId) throw new AppError("Device id required", 400, "DEVICE_REQUIRED");
  const acknowledged = databaseSequence(serverSeq);
  const currentServerSeq = databaseSequence(await getCurrentServerSeq(shopId));
  if (acknowledged > currentServerSeq) {
    throw new AppError(
      "Cannot acknowledge a sequence that the server has not issued",
      409,
      "SYNC_ACK_AHEAD_OF_SERVER"
    );
  }

  const now = new Date();
  const updated = await db.device.updateMany({
    where: {
      shopId,
      deviceId,
      status: "active",
      OR: [
        { lastAppliedServerSeq: null },
        { lastAppliedServerSeq: { lte: acknowledged } },
      ],
    },
    data: {
      lastAppliedServerSeq: acknowledged,
      lastSyncAckAt: now,
      lastSyncAt: now,
      lastSeenAt: now,
      lastActiveAt: now,
    },
  });

  const device = await db.device.findUnique({
    where: { shopId_deviceId: { shopId, deviceId } },
    select: {
      deviceId: true,
      status: true,
      lastAppliedServerSeq: true,
      lastSyncAckAt: true,
    },
  });
  if (!device || device.status !== "active") {
    throw new AppError("Active device not found", 404, "DEVICE_NOT_FOUND");
  }

  const applied = BigInt(device.lastAppliedServerSeq ?? 0);
  const current = BigInt(currentServerSeq);
  return {
    device_id: device.deviceId,
    accepted: updated.count === 1,
    stale_ack_ignored: updated.count === 0,
    applied_server_seq: String(applied),
    server_seq: String(current),
    lag: String(current > applied ? current - applied : 0n),
    acknowledged_at: device.lastSyncAckAt?.toISOString() ?? null,
  };
}

export async function getDeviceSyncFleet(shopId) {
  const serverSeq = BigInt(await getCurrentServerSeq(shopId));
  const now = Date.now();
  const devices = await db.device.findMany({
    where: { shopId, status: "active" },
    orderBy: [{ lastSeenAt: "desc" }, { createdAt: "asc" }],
    select: {
      deviceId: true,
      deviceName: true,
      platform: true,
      appVersion: true,
      lastSeenAt: true,
      lastSyncAt: true,
      lastSyncAckAt: true,
      lastAppliedServerSeq: true,
    },
  });

  const rows = devices.map((device) => {
    const applied = BigInt(device.lastAppliedServerSeq ?? 0);
    const lag = serverSeq > applied ? serverSeq - applied : 0n;
    const ackAgeMs = device.lastSyncAckAt ? Math.max(0, now - device.lastSyncAckAt.getTime()) : null;
    const seenAgeMs = device.lastSeenAt ? Math.max(0, now - device.lastSeenAt.getTime()) : null;
    const state = device.lastAppliedServerSeq === null
      ? "never_acknowledged"
      : lag === 0n
        ? "current"
        : ackAgeMs !== null && ackAgeMs > SYNC_DEVICE_STALE_AFTER_MS
          ? "stale"
          : "behind";
    return {
      device_id: device.deviceId,
      device_name: device.deviceName,
      platform: device.platform,
      app_version: device.appVersion,
      state,
      online: seenAgeMs !== null && seenAgeMs <= SYNC_DEVICE_ONLINE_WINDOW_MS,
      applied_server_seq: String(applied),
      server_seq: String(serverSeq),
      lag: String(lag),
      last_seen_at: device.lastSeenAt?.toISOString() ?? null,
      last_sync_at: device.lastSyncAt?.toISOString() ?? null,
      acknowledged_at: device.lastSyncAckAt?.toISOString() ?? null,
    };
  });

  const count = (state) => rows.filter((row) => row.state === state).length;
  const summary = {
    total: rows.length,
    current: count("current"),
    behind: count("behind"),
    stale: count("stale"),
    never_acknowledged: count("never_acknowledged"),
  };
  return {
    server_seq: String(serverSeq),
    generated_at: new Date(now).toISOString(),
    stale_after_seconds: SYNC_DEVICE_STALE_AFTER_MS / 1000,
    summary: { ...summary, attention: summary.behind + summary.stale + summary.never_acknowledged },
    devices: rows,
  };
}

async function pullBySequence(shopId, afterSeq, { limit, role } = {}) {
  const cursor = env.DATABASE_URL.startsWith("file:") ? Number(afterSeq || 0) : BigInt(afterSeq || "0");
  const pageLimit = Math.min(typeof limit === "number" ? limit : PULL_DEFAULT_LIMIT, PULL_MAX_LIMIT);
  const scanLimit = Math.min(pageLimit * PULL_COMPACTION_SCAN_FACTOR, PULL_COMPACTION_MAX_SCAN);
  const logs = await db.changeLog.findMany({
    where: { shopId, seq: { gt: cursor } },
    orderBy: { seq: "asc" },
    take: scanLimit + 1,
  });
  const scanned = logs.slice(0, scanLimit);
  const feedContinuesBeyondScan = logs.length > scanLimit;
  const { winners, consumed, stoppedAtLimit } = compactFeedRows(scanned, pageLimit);
  // Only rows the compaction actually consumed may be stepped over: the cursor
  // this page returns is what the device acknowledges, and anything past it that
  // was read but not sent would be skipped for good.
  const page = scanned.slice(0, consumed);
  const hasMore = stoppedAtLimit || feedContinuesBeyondScan;
  const privileged = role === "owner" || role === "admin";
  const rowsByIdentity = await loadSequenceEntities(shopId, winners);
  const changes = [];
  for (const log of winners) {
    if (!privileged && (log.entityType === "supplier" || log.entityType === "purchase_history" || log.entityType === "expense")) continue;
    let entity = rowsByIdentity.get(`${log.entityType}:${log.entityId}`) ?? null;
    if (entity && !privileged && log.entityType === "product") entity = redactProductCostForCashier(entity);
    if (entity && !privileged && log.entityType === "bill") entity = redactBillProfitForCashier(entity);
    const deleted = log.operation === "delete" || !entity;
    changes.push({
      change_id: String(log.seq),
      entity_type: log.entityType,
      entity_id: log.entityId,
      operation_type: deleted ? "delete" : log.operation,
      entity,
      server_version: String(log.seq),
      deleted_at: deleted ? log.createdAt.toISOString() : null,
    });
  }
  const nextServerSeq = String(page.length ? page[page.length - 1].seq : cursor);
  const currentServerSeq = await getCurrentServerSeq(shopId);
  return {
    syncedAt: new Date().toISOString(),
    changes,
    sync: {
      protocol: "server_sequence_v2",
      hasMore,
      nextCursor: nextServerSeq,
      nextServerSeq,
      serverVersion: currentServerSeq,
      serverTime: new Date().toISOString(),
      limit: pageLimit,
      returnedCount: changes.length,
      scannedCount: page.length,
      compactedCount: page.length - winners.length,
    },
  };
}

async function loadSequenceEntities(shopId, logs) {
  const ids = (type) => [...new Set(logs.filter((log) => log.entityType === type && log.operation !== "delete").map((log) => log.entityId))];
  const [products, customers, rawBills, stockLedger, udharLedger, suppliers, purchaseHistory, expenses] = await Promise.all([
    db.product.findMany({ where: { shopId, id: { in: ids("product") } }, include: { sellingUnits: { orderBy: [{ isDefault: "desc" }, { name: "asc" }] } } }),
    db.customer.findMany({ where: { shopId, id: { in: ids("customer") } } }),
    db.bill.findMany({ where: { shopId, id: { in: ids("bill") } }, include: PULL_BILL_CHILDREN }),
    db.stockLedger.findMany({ where: { shopId, id: { in: ids("stock_ledger") } } }),
    db.udharLedger.findMany({ where: { shopId, id: { in: ids("udhar_ledger") } } }),
    db.supplier.findMany({ where: { shopId, id: { in: ids("supplier") } } }),
    db.purchaseHistory.findMany({ where: { shopId, id: { in: ids("purchase_history") } } }),
    db.expense.findMany({ where: { shopId, id: { in: ids("expense") } } }),
  ]);
  const bills = await backfillLegacyBillIdentity(shopId, rawBills);
  const map = new Map();
  for (const [type, rows] of Object.entries({ product: products, customer: customers, bill: bills, stock_ledger: stockLedger, udhar_ledger: udharLedger, supplier: suppliers, purchase_history: await attachSupplierPayments(shopId, purchaseHistory), expense: expenses })) {
    for (const row of rows) map.set(`${type}:${row.id}`, row);
  }
  return map;
}

function redactBillProfitForCashier(bill) {
  // Only profit/cost fields are stripped. The durable client identity
  // (clientBillId, idempotencyKey, sourceDeviceId) is NOT cost data and MUST
  // survive — the cashier device relies on it to collapse its pending local
  // bill into this synced twin instead of double-counting it on the dashboard.
  const redacted = omitFields(bill, CASHIER_HIDDEN_BILL_FIELDS);
  if (Array.isArray(redacted.items)) {
    redacted.items = redacted.items.map((item) => omitFields(item, CASHIER_HIDDEN_BILL_ITEM_FIELDS));
  }
  return redacted;
}

function buildEntityCursorMap({ legacyCursor = null, cursors = null } = {}) {
  const entities = ["products", "customers", "bills", "stockLedger", "udharLedger", "suppliers", "purchaseHistory", "expenses"];
  const map = Object.fromEntries(entities.map((entity) => [entity, legacyCursor || null]));
  if (!cursors) return map;
  const parsed = typeof cursors === "string" ? safeJsonParse(cursors) : cursors;
  if (!parsed || typeof parsed !== "object") return map;
  for (const entity of entities) {
    if (Object.prototype.hasOwnProperty.call(parsed, entity) && parsed[entity] === null) {
      map[entity] = null;
    } else if (typeof parsed[entity] === "string" && decodeCursor(parsed[entity])) {
      map[entity] = parsed[entity];
    }
  }
  return map;
}

function findLastRecord(entityArrays) {
  let last = null;
  for (const arr of entityArrays) {
    if (arr.length === 0) continue;
    const candidate = arr[arr.length - 1];
    if (!last) { last = candidate; continue; }
    const lastTs = last.updatedAt instanceof Date ? last.updatedAt.getTime() : new Date(last.updatedAt).getTime();
    const candTs = candidate.updatedAt instanceof Date ? candidate.updatedAt.getTime() : new Date(candidate.updatedAt).getTime();
    if (candTs > lastTs || (candTs === lastTs && candidate.id > last.id)) last = candidate;
  }
  return last;
}

/**
 * Whether a supplier payment in this push has yet to land: it comes after the event
 * now being applied, or is itself waiting for its purchase. An edit made after that
 * payment can arrive ahead of it, and may have to wait with it.
 */
function hasPendingSupplierPayment(events, results) {
  const isPayment = ({ type }) => type === SYNC_EVENT_TYPES.RECORD_SUPPLIER_PAYMENT;
  return events.slice(results.length + 1).some(isPayment) || results.some((result) => isPayment(result) && result.result?.retryable);
}

/**
 * Replays IndexedDB pending sync events.
 *
 * Important guarantees:
 * - Validates every event payload before applying.
 * - Every result is per-event, so one failed event does not block the full batch.
 * - Stores OfflineSyncEvent rows for idempotency, so duplicate event replay does
 *   not create duplicate bills/payments/stock changes.
 * - Applies shopId filtering through the existing services to block cross-shop access.
 */
export async function pushOfflineActions(shopId, events, user = null) {
  const context = createPushContext(shopId, user);
  const results = [];
  const startedAt = Date.now();

  for (const event of events) {
    context.supplierPaymentPending = hasPendingSupplierPayment(events, results);
    const result = await processOneSyncEvent(shopId, event, user, context);
    if (!result.success) holdBackIdsOf(context, event);
    results.push(result);
  }

  const applied = results.filter((r) => r.success === true).length;
  const failed  = results.length - applied;
  const synced     = results.filter((r) => r.status === "synced").length;
  const duplicates = results.filter((r) => r.status === "duplicate").length;
  const conflicts  = results.filter((r) => r.status === "conflict").length;
  const retryable  = results.filter((r) => !r.success && r.result?.retryable === true).length;

  await recordSyncRunAudit({
    shopId,
    user,
    startedAt,
    counts: { received: events.length, applied, failed, synced, duplicates, conflicts, retryable },
    results,
    events,
  });

  return {
    received: events.length,
    applied,
    failed,
    results,
    summary: {
      received: events.length,
      synced,
      duplicates,
      failed,
      conflicts,
      retryable,
    },
    idMappings: exportContextMappings(context),
    serverTime: new Date().toISOString(),
  };
}

const RECOVERABLE_GUEST_BILL_MESSAGE = "include every guest order line before settling the table";
const RECOVERABLE_GUEST_BILL_REASON_CODES = new Set([
  "GUEST_ORDER_BILL_MISMATCH",
  // Very early conflict rows were written before the originating AppError code
  // was preserved. The exact message and mixed linked/unlinked payload checks
  // below still make this a single-purpose compatibility path.
  "CONFLICT",
]);

function guestBillRecoveryEligibility(stored, conflict, event) {
  if (!stored) return { eligible: false, code: "SOURCE_EVENT_NOT_FOUND" };
  if (!conflict) return { eligible: false, code: "CONFLICT_NOT_FOUND" };
  if (
    conflict.status !== "open" &&
    stored.status === SYNC_EVENT_STATUSES.SYNCED &&
    conflict.resolution === "replayed_after_validation_fix"
  ) return { eligible: false, recovered: true, code: "ALREADY_RECOVERED" };
  if (conflict.status !== "open") return { eligible: false, code: "CONFLICT_NOT_OPEN" };
  if (String(conflict.entityType ?? "").toLowerCase() !== "bill") return { eligible: false, code: "ENTITY_NOT_SUPPORTED" };
  if (!RECOVERABLE_GUEST_BILL_REASON_CODES.has(String(conflict.reasonCode ?? ""))) {
    return { eligible: false, code: "REASON_NOT_SUPPORTED" };
  }
  if (!String(conflict.message ?? "").toLowerCase().includes(RECOVERABLE_GUEST_BILL_MESSAGE)) {
    return { eligible: false, code: "MESSAGE_NOT_SUPPORTED" };
  }
  if (!event || typeof event !== "object") return { eligible: false, code: "EVENT_SNAPSHOT_INVALID" };
  if (String(event.type ?? "").toUpperCase() !== SYNC_EVENT_TYPES.CREATE_BILL) {
    return { eligible: false, code: "EVENT_TYPE_NOT_SUPPORTED" };
  }

  const payload = getEventPayload(event);
  const bill = payload?.bill && typeof payload.bill === "object" && !Array.isArray(payload.bill)
    ? payload.bill
    : payload;
  const items = Array.isArray(bill?.items) ? bill.items : [];
  const hasLinkedLine = items.some((item) => item?.guestOrderId && item?.guestOrderLineId);
  const hasUnlinkedLine = items.some((item) => !item?.guestOrderId && !item?.guestOrderLineId);
  const hasHalfLinkedLine = items.some((item) => Boolean(item?.guestOrderId) !== Boolean(item?.guestOrderLineId));
  if (!hasLinkedLine || !hasUnlinkedLine || hasHalfLinkedLine) {
    return { eligible: false, code: "EVENT_SHAPE_NOT_SUPPORTED" };
  }
  return { eligible: true, code: "ELIGIBLE" };
}

/**
 * Replays the narrow historical QR-bill conflict whose validation rule has now
 * been repaired. The original sync event is immutable once it ends in conflict,
 * so the retry uses a fresh event identity while preserving the bill/payment
 * idempotency keys inside its payload. A successful replay also closes the old
 * event and review record; every other financial conflict remains review-only.
 */
export async function retryStoredSyncConflicts(shopId, opIds = [], user = null) {
  const requestedIds = [...new Set(opIds.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim()))].slice(0, 100);
  const results = [];
  const readSource = async (sourceEventId) => {
    const [stored, conflict] = await Promise.all([
      db.offlineSyncEvent.findUnique({ where: { shopId_eventId: { shopId, eventId: sourceEventId } } }),
      db.syncConflict.findFirst({ where: { shopId, sourceEventId } }),
    ]);
    const event = safeJsonParse(stored?.requestJson);
    return { stored, conflict, event, eligibility: guestBillRecoveryEligibility(stored, conflict, event) };
  };
  /** Another recovery, or an attempt at the event itself, has it. What that one has left is the answer. */
  const leaveToTheOther = async (sourceEventId) => {
    const { eligibility } = await readSource(sourceEventId);
    results.push({
      sourceEventId,
      status: eligibility.recovered ? "already_recovered" : "skipped",
      code: eligibility.eligible ? "SYNC_EVENT_IN_PROGRESS" : eligibility.code,
    });
  };

  for (const sourceEventId of requestedIds) {
    const { stored, conflict, event, eligibility } = await readSource(sourceEventId);
    if (!eligibility.eligible) {
      results.push({
        sourceEventId,
        status: eligibility.recovered ? "already_recovered" : "skipped",
        code: eligibility.code,
      });
      continue;
    }

    const isAtWork = stored.status === SYNC_EVENT_STATUSES.PROCESSING && !isStaleSyncProcessing(stored.updatedAt);
    const held = isAtWork ? null : await takeOverSyncEvent(stored);
    if (!held) {
      await leaveToTheOther(sourceEventId);
      continue;
    }
    const recoveryEventId = `${sourceEventId}:recovery:${held.attempts}`;
    const replayEvent = {
      ...event,
      eventId: recoveryEventId,
      clientEventId: recoveryEventId,
    };
    const replay = (await pushOfflineActions(shopId, [replayEvent], user)).results[0];
    if (!replay?.success) {
      results.push({ sourceEventId, recoveryEventId, status: "failed", code: replay?.code ?? "REPLAY_FAILED", replay });
      continue;
    }

    const ended = await endSyncEvent(held, {
      status: SYNC_EVENT_STATUSES.SYNCED,
      resultJson: JSON.stringify(removeSensitiveSyncFields(replay.result ?? replay)),
      error: null,
    }, [
      db.syncConflict.updateMany({
        where: { id: conflict.id, shopId, status: "open" },
        data: {
          status: "resolved",
          resolution: "replayed_after_validation_fix",
          resolutionNote: "Original bill event replayed successfully after the guest-line compatibility repair.",
          resolvedByUserId: user?.userId ?? user?.id ?? null,
          resolvedByDeviceId: user?.deviceId ?? null,
          resolvedAt: new Date(),
          expiresAt: syncConflictExpiry(),
          version: { increment: 1 },
        },
      }),
    ]);
    if (!ended) {
      await leaveToTheOther(sourceEventId);
      continue;
    }
    results.push({ sourceEventId, recoveryEventId, status: "replayed", code: "RECOVERED", replay });
    await createAuditLog({
      shopId,
      userId: user?.userId ?? user?.id ?? null,
      deviceId: user?.deviceId ?? null,
      module: AUDIT_MODULES.SYNC,
      action: "SYNC_CONFLICT_REPLAYED",
      entityType: "SyncConflict",
      entityId: conflict.id,
      metadata: { sourceEventId, recoveryEventId, entityType: conflict.entityType, entityId: conflict.entityId },
    });
  }

  return {
    requested: requestedIds.length,
    replayed: results.filter((row) => row.status === "replayed").length,
    alreadyRecovered: results.filter((row) => row.status === "already_recovered").length,
    failed: results.filter((row) => row.status === "failed").length,
    skipped: results.filter((row) => row.status === "skipped").length,
    results,
  };
}

/**
 * The explainer reads the event payload only to name the entity that failed, so
 * strip credentials first — audit metadata is read by support staff.
 */
function safeStringifyEvent(event) {
  if (!event) return null;
  try {
    return JSON.stringify(removeSensitiveSyncFields(event));
  } catch {
    return null;
  }
}

/**
 * §2 audit for a sync run: "Sync started / failed / completed".
 *
 * One terminal row per non-empty push batch rather than a started+finished pair.
 * A batch carries `durationMs`, so the start instant is `createdAt - durationMs`
 * and nothing is lost — while devices push on a timer across thousands of
 * stores, so halving the write volume on this hot path matters. Empty batches
 * (idle polls) are not audited at all.
 */
async function recordSyncRunAudit({ shopId, user, startedAt, counts, results, events }) {
  if (!shopId || counts.received === 0) return;

  // Explain the first failure in plain language so the timeline says what broke,
  // not just that something did (§3's "explanation, never bare 'Sync Error'").
  // Results are index-aligned with the events they came from, which is how the
  // explainer recovers the entity reference ("… (Product 982)").
  const failedIndex = results.findIndex((r) => r.success !== true);
  const firstFailure = failedIndex >= 0 ? results[failedIndex] : null;
  const explained = firstFailure
    ? explainSyncFailure({
        type: firstFailure.type,
        error: firstFailure.error,
        code: firstFailure.code,
        requestJson: safeStringifyEvent(events?.[failedIndex]),
      })
    : null;

  // §11: stream the sync outcome so fleet-wide failure spikes are visible
  // without querying every shop's database.
  publishEvent(
    counts.failed > 0 ? EVENT_TOPICS.SYNC_FAILED : EVENT_TOPICS.SYNC_COMPLETED,
    shopId,
    { ...counts, explanation: explained?.explanation ?? null, code: explained?.code ?? null },
    { deviceId: user?.deviceId ?? null },
  ).catch(() => {});

  await createAuditLog({
    shopId,
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    module: AUDIT_MODULES.SYNC,
    action: counts.failed > 0 ? "SYNC_FAILED" : "SYNC_COMPLETED",
    entityType: "sync_batch",
    result: counts.failed > 0 ? AUDIT_RESULTS.FAILURE : AUDIT_RESULTS.SUCCESS,
    durationMs: Date.now() - startedAt,
    metadata: {
      ...counts,
      ...(explained
        ? { failureExplanation: explained.explanation, failureCode: explained.code, retryable: explained.retryable }
        : {}),
    },
  });
}

async function processOneSyncEvent(shopId, event, user, context) {
  const eventId = getClientEventId(event);
  const type = event.type;

  if (!eventId) {
    return buildSyncResult({
      eventId: "",
      type,
      status: "conflict",
      success: false,
      code: "INVALID_EVENT",
      error: "eventId or clientEventId required",
    });
  }

  const claim = await claimSyncEventForProcessing(shopId, eventId, type, removeSensitiveSyncFields(event), user?.deviceId ?? null);

  if (claim.changed) return refuseChangedSyncEvent(shopId, event, claim, user);

  const { comparison } = claim;
  if (!claim.inProgress && [SYNC_EVENT_COMPARISON.FIRST_REQUEST_UNREADABLE, SYNC_EVENT_COMPARISON.ID_NOT_KNOWN].includes(comparison?.outcome)) {
    await createAuditLog({
      shopId,
      userId: user?.userId,
      deviceId: user?.deviceId ?? null,
      action: "SYNC_EVENT_NOT_COMPARED",
      entityType: "OfflineSyncEvent",
      entityId: claim.existing.id,
      metadata: { eventId, type, status: claim.existing.status, reason: comparison.outcome, fields: comparison.fields, comparisonVersion: comparison.version },
    });
  }

  if (claim.duplicate) return answerSavedEvent(shopId, event, claim.existing, context, comparison.firstEvent);
  if (!claim.held) return answerFromStoredEvent(shopId, event, claim.existing);

  try {
    const result = await applySyncEvent(shopId, event, user, context, claim.held);
    if (type === SYNC_EVENT_TYPES.CREATE_EXCHANGE) {
      // Its transaction ended the event and saved the ids together with both receipts.
      return buildSyncResult({ eventId, type, status: "synced", success: true, serverId: result.billId, result });
    }
    const safeResult = removeSensitiveSyncFields(result);

    const ended = await rememberMappingsFromResult(shopId, event, safeResult, context, (writes) => endSyncEvent(claim.held, {
      status: SYNC_EVENT_STATUSES.SYNCED,
      resultJson: JSON.stringify(safeResult),
      error: null,
    }, writes));
    if (!ended) return answerForLostEvent(shopId, event, claim.held, context);

    return buildSyncResult({
      eventId,
      type,
      status: "synced",
      success: true,
      serverId: getServerId(safeResult),
      result: safeResult,
    });
  } catch (error) {
    const classified = classifySyncError(error);
    // A ZodError's own `message` is the whole issue array re-serialised as
    // JSON. This string is what the parked row shows the shopkeeper on the
    // "needs review" card, so it has to be a sentence, not a payload.
    const message = (error?.name === "ZodError" ? describeZodError(error, "This change was rejected") : error?.message)
      || "Sync event failed";
    const needsReview = classified.syncStatus === SYNC_EVENT_STATUSES.CONFLICT;
    const outcome = { code: classified.code, retryable: classified.retryable };

    const ended = await endSyncEvent(claim.held, {
      status: classified.syncStatus,
      error: message,
      // Without its review: a repeat is answered with that row as it is by then.
      resultJson: JSON.stringify(outcome),
    }, needsReview ? [writeSyncEventConflict(shopId, event, classified, error, user, await getCurrentServerSeq(shopId))] : []);
    if (!ended) return answerForLostEvent(shopId, event, claim.held, context);

    const durableConflict = needsReview ? publicSyncConflict(ended[0]) : null;
    if (durableConflict) {
      await createAuditLog({
        shopId,
        userId: user?.userId,
        action: "OFFLINE_SYNC_CONFLICT",
        entityType: "SyncConflict",
        entityId: durableConflict.id,
        metadata: { eventId, type, code: classified.code, message },
      });
    }

    return buildSyncResult({
      eventId,
      type,
      status: classified.resultStatus,
      success: false,
      error: message,
      code: classified.code,
      result: {
        ...outcome,
        ...(durableConflict ? { conflict: durableConflict, conflict_id: durableConflict.id } : {}),
      },
    });
  }
}

/**
 * The answer to an event that is saved already. Older releases saved its ids after it, or moved
 * them, so they are looked at first. While one cannot be saved the till is not told that the
 * event is done: it sends it again, and the event stays saved.
 */
async function answerSavedEvent(shopId, event, existing, context, firstEvent = safeJsonParse(existing.requestJson)) {
  try {
    // The ids the first send named. The repeat's may be the server's by now, or not its own.
    await rememberMappingsFromResult(shopId, firstEvent ?? event, safeJsonParse(existing.resultJson), context, (writes) => (writes.length > 0 ? db.$transaction(writes) : []), { savedBefore: true });
  } catch (error) {
    console.error("Sync ids of a saved event could not be saved", error);
    const { code, resultStatus, retryable } = classifySyncError(error);
    return buildSyncResult({
      eventId: getClientEventId(event),
      type: event.type,
      status: resultStatus,
      success: false,
      error: "This change is saved, but its ids could not be read back. Retry later.",
      code,
      result: { retryable },
    });
  }
  return answerFromStoredEvent(shopId, event, existing);
}

/** What the event's own row says, for a send that did not process it. */
async function answerFromStoredEvent(shopId, event, existing) {
  const eventId = getClientEventId(event);
  const { type } = event;

  if (existing?.status === SYNC_EVENT_STATUSES.SYNCED) {
    const existingResult = safeJsonParse(existing.resultJson);
    return buildSyncResult({
      eventId,
      type,
      status: "duplicate",
      success: true,
      code: "ALREADY_SYNCED",
      serverId: getServerId(existingResult),
      result: existingResult,
    });
  }

  if (existing?.status === SYNC_EVENT_STATUSES.CONFLICT) {
    const existingResult = safeJsonParse(existing.resultJson) ?? {};
    const conflictRow = await db.syncConflict.findFirst({
      where: { shopId, sourceEventId: eventId },
    });
    return buildSyncResult({
      eventId,
      type,
      status: "conflict",
      success: false,
      code: existingResult.code ?? "SYNC_EVENT_CONFLICT",
      error: existing.error ?? "Sync event already ended in conflict. Create a new event after fixing it.",
      result: {
        retryable: false,
        ...existingResult,
        ...(conflictRow ? { conflict: publicSyncConflict(conflictRow), conflict_id: conflictRow.id } : {}),
      },
    });
  }

  return buildSyncResult({
    eventId,
    type,
    status: "failed",
    success: false,
    code: "SYNC_EVENT_IN_PROGRESS",
    error: "This sync event is already being processed. Retry later.",
    result: { retryable: true },
  });
}

/**
 * The answer of an attempt that lost its event while it worked. Its own result is not the
 * event's, so none of it is kept or sent. When the other attempt has saved the event, the rest
 * of this push goes on with the ids that one saved.
 */
async function answerForLostEvent(shopId, event, held, context) {
  const existing = await db.offlineSyncEvent.findUnique({ where: { id: held.id } });
  return existing?.status === SYNC_EVENT_STATUSES.SYNCED
    ? answerSavedEvent(shopId, event, existing, context)
    : answerFromStoredEvent(shopId, event, existing);
}

async function applySyncEvent(shopId, event, user, context, held) {
  assertSyncWriteAllowed(user);
  switch (event.type) {
    case SYNC_EVENT_TYPES.CREATE_BILL:
      // Static contract: applyCreateBill(shopId, event, user) receives authenticated sync user.
      return applyCreateBill(shopId, event, user, context);
    case SYNC_EVENT_TYPES.CANCEL_BILL:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyCancelBill(shopId, event, user, context);
    case SYNC_EVENT_TYPES.RESTORE_BILL:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyRestoreBill(shopId, event, user, context);
    case SYNC_EVENT_TYPES.DELETE_BILL:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyDeleteBill(shopId, event, user, context);
    case SYNC_EVENT_TYPES.RESTORE_DELETED_BILL:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyRestoreDeletedBill(shopId, event, user, context);
    case SYNC_EVENT_TYPES.CREATE_EXCHANGE:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyExchange(shopId, event, user, context, held);
    case SYNC_EVENT_TYPES.SALE_RETURN:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyCreateSaleReturn(shopId, event, user, context);
    case SYNC_EVENT_TYPES.CREATE_PRODUCT:
      assertProductManagementPermission(user);
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyCreateProduct(shopId, event, user);
    case SYNC_EVENT_TYPES.UPDATE_PRODUCT:
      assertProductManagementPermission(user);
      return applyUpdateProduct(shopId, event, user, context);
    // No owner-PIN gate, matching the HTTP route: the point of capture-on-first-scan is
    // that a cashier can teach the catalog a code without fetching the owner. The service
    // refuses to rebind an existing code, so this cannot repoint one.
    case SYNC_EVENT_TYPES.BIND_PRODUCT_BARCODE:
      return applyBindProductBarcode(shopId, event, user, context);
    case SYNC_EVENT_TYPES.DELETE_PRODUCT:
      assertProductManagementPermission(user);
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyDeleteProduct(shopId, event, user, context);
    case SYNC_EVENT_TYPES.RESTORE_PRODUCT:
      assertProductManagementPermission(user);
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyRestoreProduct(shopId, event, user, context);
    case SYNC_EVENT_TYPES.ADJUST_STOCK:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyAdjustStock(shopId, event, user, context);
    case SYNC_EVENT_TYPES.CREATE_CUSTOMER:
      return applyCreateCustomer(shopId, event, user);
    case SYNC_EVENT_TYPES.UPDATE_CUSTOMER:
      return applyUpdateCustomer(shopId, event, user, context);
    case SYNC_EVENT_TYPES.UDHAR_PAYMENT:
      return applyUdharPayment(shopId, event, context);
    case SYNC_EVENT_TYPES.REVERSE_UDHAR_PAYMENT:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyReverseUdharPayment(shopId, event, user, context);
    case SYNC_EVENT_TYPES.CREATE_LEDGER_ADJUSTMENT:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyLedgerAdjustment(shopId, event, user, context);
    case SYNC_EVENT_TYPES.DELETE_CUSTOMER:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyDeleteCustomer(shopId, event, user, context);
    case SYNC_EVENT_TYPES.RESTORE_CUSTOMER:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyRestoreCustomer(shopId, event, user, context);
    case SYNC_EVENT_TYPES.STOCK_PURCHASE:
      return applyStockPurchase(shopId, event, user, context);
    case SYNC_EVENT_TYPES.STOCK_PURCHASE_BATCH:
      return applyStockPurchaseBatch(shopId, event, user, context);
    case SYNC_EVENT_TYPES.STOCK_SALE:
      return applyStockSale(shopId, event, user, context);
    case SYNC_EVENT_TYPES.UPDATE_PURCHASE_BILL:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyUpdatePurchaseBill(shopId, event, user, context);
    case SYNC_EVENT_TYPES.DELETE_PURCHASE_BILL:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyDeletePurchaseBill(shopId, event, user, context);
    case SYNC_EVENT_TYPES.RECORD_SUPPLIER_PAYMENT:
      return applyRecordSupplierPayment(shopId, event, user, context);
    case SYNC_EVENT_TYPES.REVERSE_SUPPLIER_PAYMENT:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyReverseSupplierPayment(shopId, event, user);
    case SYNC_EVENT_TYPES.CREATE_SUPPLIER:
      return applyCreateSupplier(shopId, event, user);
    case SYNC_EVENT_TYPES.UPDATE_SUPPLIER:
      return applyUpdateSupplier(shopId, event, user, context);
    case SYNC_EVENT_TYPES.DELETE_SUPPLIER:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyDeleteSupplier(shopId, event, user, context);
    case SYNC_EVENT_TYPES.RESTORE_SUPPLIER:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyRestoreSupplier(shopId, event, user, context);
    case SYNC_EVENT_TYPES.CREATE_EXPENSE:
      return applyCreateExpense(shopId, event, user, context);
    case SYNC_EVENT_TYPES.UPDATE_EXPENSE:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyUpdateExpense(shopId, event, user, context);
    case SYNC_EVENT_TYPES.DELETE_EXPENSE:
      await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
      return applyDeleteExpense(shopId, event, user, context);
    case SYNC_EVENT_TYPES.RECORD_DRAWER_COUNT:
      return applyRecordDrawerCount(shopId, event, user);
    default:
      throw new AppError(`Unsupported sync event type: ${event.type}`, 400);
  }
}

async function applyRecordDrawerCount(shopId, event, user) {
  const payload = drawerCountPayloadSchema.parse(getEventPayload(event));
  const closing = await recordDailyClosingDrawerCount(shopId, payload.date, {
    ...payload,
    // Legacy `event.store_id` is the shop id, not a StoreLocation id. Only the
    // explicit location captured by modern clients is safe to resolve here.
    storeId: payload.storeId ?? null,
  }, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? event.device_id ?? null,
  });
  return {
    type: event.type,
    dailyClosingId: closing.snapshot?.id ?? null,
    date: closing.date,
    drawer: closing.drawer,
  };
}

async function applyCreateBill(shopId, event, user, context) {
  const payload = getEventPayload(event);
  const billBody = payload.bill ?? payload;
  const existingResult = await findExistingCreateBillResultByIdempotency(shopId, event, payload, billBody, user);
  if (existingResult) {
    assertAccountingMarketClaim(billBody, accountingMarketSnapshot(existingResult.bill ?? {}));
    return existingResult;
  }

  const billIdentity = getCreateBillIdentity(event, payload, billBody);
  const resolvedBillBody = {
    ...(await resolveBillBodyReferences(shopId, billBody, context)),
    ...billIdentity.billBodyFields,
  };
  await validateBillProductExpectations(shopId, resolvedBillBody.items ?? []);

  const parsed = confirmBillSchema.parse(resolvedBillBody);
  const { actions: sensitiveBillActions, creditLimitUnasked } = splitUnaskedCreditLimit(
    await deriveSensitiveBillActions(shopId, parsed),
    parsed.sensitiveActions.includes(CREDIT_LIMIT_EXCEEDED),
  );
  parsed.sensitiveActions = sensitiveBillActions;
  if (sensitiveBillActions.length > 0) {
    assertSensitiveBillReason(sensitiveBillActions, parsed.reason);
    await assertOwnerPermission(shopId, user, parsed.ownerPin, context);
  }
  const creditLedgerClientId = getCreateBillCreditLedgerClientId(payload, billBody);
  // Cashier attribution is server-authoritative. Ignore any frontend-created createdByUserId.
  const bill = await confirmBill(shopId, parsed, {
    userId: user?.userId ?? null,
    userName: user?.userName ?? user?.userEmail ?? null,
    deviceId: billIdentity.sourceDeviceId ?? user?.deviceId ?? null,
    isOfflineReplay: true,
    businessDate: event.client_created_at ?? event.clientCreatedAt ?? event.createdAt ?? new Date().toISOString(),
    // Replayed offline sale: the goods already left the counter, so never drop it for
    // being stock-short — record it and flag any shortfall for reconciliation.
    allowStockShortfall: true,
    ownerPinVerified: sensitiveBillActions.length > 0,
    sensitiveBillActions,
    creditLimitUnasked,
    // Preserve the optimistic ledger row identity so push and pull echoes replace
    // that row instead of posting the same udhar effect a second time locally.
    creditLedgerClientId,
    localBillId: getLocalBillId(payload, billBody),
    syncEventId: getClientEventId(event),
  });
  await recordBillLoyalty(shopId, bill).catch(() => null);
  return buildCreateBillSyncPayload(shopId, bill, payload, billBody);
}

function getCreateBillCreditLedgerClientId(...sources) {
  const arrayKeys = [
    "ledgerEntries",
    "ledger_entries",
    "customerLedgerEntries",
    "customer_ledger_entries",
    "udharLedgerEntries",
    "udhar_ledger_entries",
    "local_ledger_entries",
  ];
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    for (const key of arrayKeys) {
      const rows = Array.isArray(source[key]) ? source[key] : [];
      for (const row of rows) {
        const identity = pickString(
          row?.localLedgerEntryId,
          row?.local_ledger_entry_id,
          row?.localLedgerId,
          row?.local_ledger_id,
          row?.clientLedgerId,
          row?.client_ledger_id,
          row?.ledgerEntryId,
          row?.ledger_entry_id,
        );
        if (identity) return identity;
      }
    }
  }
  return null;
}

/**
 * The bill this sale already is, or null when it is a new one.
 *
 * It is found by what names a sale for good: its own key, or its till and client id. Two tills
 * count alike and one value can sit in several fields, so a short local id only counts for the
 * till that gave it, and only when the sale has no key of its own.
 */
async function findExistingCreateBillResultByIdempotency(shopId, event, payload, billBody, user) {
  const sent = getCreateBillIdentity(event, payload, billBody);
  // A sale that names no till is saved under the one that sent it, so it is looked up there.
  const billIdentity = { ...sent, sourceDeviceId: sent.sourceDeviceId ?? user?.deviceId ?? null };
  const existingBill = await findExistingBillByCreateIdentity(shopId, billIdentity)
    ?? await findBillByLocalIdOfTill(shopId, billIdentity)
    ?? await findBillSavedBeforeKeysWereKept(shopId, event, payload, billIdentity, user);
  if (!existingBill) return null;
  await assertCopyOfSavedBill(db, shopId, existingBill, {
    payload,
    eventId: getClientEventId(event),
    userId: user?.userId ?? null,
    deviceId: billIdentity.sourceDeviceId,
  });
  return buildCreateBillSyncPayload(shopId, existingBill, payload, billBody);
}

/** The bill a sale without a key names by its local id. The mapping says which till gave that id. */
async function findBillByLocalIdOfTill(shopId, { idempotencyKey, sourceDeviceId, clientBillId }) {
  if (idempotencyKey || !sourceDeviceId || !clientBillId) return null;
  const names = await readIdNames(db, { shopId, deviceId: sourceDeviceId, entityTypes: [SYNC_ENTITY_TYPES.BILL], localIds: [clientBillId] });
  const { own, shared } = names(SYNC_ENTITY_TYPES.BILL, clientBillId);
  // An id it gave twice leads to the first bill. What the sale says then decides if it is that one.
  const mapping = [own, shared].find((row) => row?.serverId && row.deviceId === sourceDeviceId);
  return mapping ? db.bill.findFirst({ where: { id: mapping.serverId, shopId }, include: { items: true, payments: true } }) : null;
}

/**
 * Migration 000023 of 13 June 2026 gave bills their key, till and client id. This leaves a
 * server some two weeks to have been updated.
 */
const BILLS_KEEP_THEIR_KEYS_SINCE = new Date("2026-07-01T00:00:00Z");
const BILL_MAY_BE_SAVED_ALREADY = "BILL_MAY_BE_SAVED_ALREADY";
/** The most old events, and old bills, that one sale is compared with. */
const OLD_RECORDS_COMPARED = 20;

/**
 * A bill saved before that names no key, till or client id, so only the event that brought it
 * can say which sale it was. The app has sent all three since its first version.
 *
 * Only a sale dated back then, or one without a date, gets here. A sale of today asks nothing.
 * The date is the till's own and its clock may be wrong, so it decides only that old bills are
 * looked at. A sale is held for the owner when one of them says the same and nothing tells
 * whose it was. Then it is not taken for that bill, and not saved a second time.
 *
 * An offline sale older than 366 days is refused (`resolveBillBusinessDate`), so from July 2027
 * on this has nothing left to do and can go.
 */
async function findBillSavedBeforeKeysWereKept(shopId, event, payload, { idempotencyKey, sourceDeviceId, clientBillId }, user) {
  const soldAt = new Date(event.client_created_at ?? event.clientCreatedAt ?? event.createdAt ?? 0);
  if (soldAt >= BILLS_KEEP_THEIR_KEYS_SINCE) return null;
  const backThen = { shopId, createdAt: { lt: BILLS_KEEP_THEIR_KEYS_SINCE } };
  const nameless = { ...backThen, idempotencyKey: null, sourceDeviceId: null, clientBillId: null };
  if (!await db.bill.findFirst({ where: nameless, select: { id: true } })) return null;

  const synced = { ...backThen, type: SYNC_EVENT_TYPES.CREATE_BILL, status: SYNC_EVENT_STATUSES.SYNCED };
  // Its key when it has one. A client id may be short, and many tills may use it.
  const name = idempotencyKey ?? clientBillId;
  const events = !name ? [] : await db.offlineSyncEvent.findMany({
    // With its quotes, so that `local-7` does not bring `local-70`.
    where: { ...synced, requestJson: { contains: JSON.stringify(name) } },
    select: { requestJson: true, resultJson: true },
    orderBy: { createdAt: "asc" },
    take: OLD_RECORDS_COMPARED + 1,
  });
  for (const { requestJson, resultJson } of events.slice(0, OLD_RECORDS_COMPARED)) {
    const request = safeJsonParse(requestJson);
    const first = getCreateBillIdentity(request, request?.payload, request?.payload?.bill);
    const isSameSale = idempotencyKey
      ? first.idempotencyKey === idempotencyKey
      : first.sourceDeviceId === sourceDeviceId && first.clientBillId === clientBillId;
    // Without its bill, as after a restore of an older backup, the sale is not saved here.
    if (isSameSale) return db.bill.findFirst({ where: { id: safeJsonParse(resultJson)?.billId ?? "", shopId }, include: { items: true, payments: true } });
  }

  const alike = await db.bill.findMany({
    where: { ...nameless, ...savedBillColumns({ payload }) },
    select: { id: true, billNo: true, customerName: true, grandTotal: true, createdAt: true },
    orderBy: { createdAt: "asc" },
    take: OLD_RECORDS_COMPARED + 1,
  });
  for (const bill of alike.slice(0, OLD_RECORDS_COMPARED)) {
    const { outcome } = await compareWithSavedBill(db, shopId, bill.id, { payload }, sourceDeviceId);
    if (![SYNC_EVENT_COMPARISON.SAME, SYNC_EVENT_COMPARISON.ID_NOT_KNOWN].includes(outcome)) continue;
    // Its own first request names another sale.
    if (await db.offlineSyncEvent.findFirst({ where: { ...synced, resultJson: { contains: JSON.stringify(bill.id) } }, select: { id: true } })) continue;
    const error = new AppError("This sale may already be saved as an old bill from before July 2026, so this copy was not added. Check the old bills before entering it again.", 409, BILL_MAY_BE_SAVED_ALREADY);
    error.serverSnapshot = bill;
    throw error;
  }
  if (Math.max(events.length, alike.length) > OLD_RECORDS_COMPARED) {
    // More than one sale may wait for. It is saved, and that is written down.
    await createAuditLog({
      shopId,
      userId: user?.userId ?? null,
      deviceId: sourceDeviceId,
      action: "BILL_COPY_NOT_COMPARED",
      entityType: "OfflineSyncEvent",
      entityId: getClientEventId(event),
      metadata: { eventId: getClientEventId(event), reason: "too_many_old_records", compared: OLD_RECORDS_COMPARED },
    });
  }
  return null;
}

function getLocalBillId(payload, billBody) {
  return payload.localBillId
    ?? payload.local_bill_id
    ?? billBody.localBillId
    ?? billBody.local_bill_id
    ?? billBody.localId
    ?? billBody.local_id
    ?? null;
}

/**
 * The first local id the till gave this bill stays its only one. A copy brings its own when the
 * bill has none yet, as one saved at the counter, and an event later in the same push may name
 * the bill by it.
 */
async function localNameOfBill(shopId, bill, sentLocalBillId) {
  const names = (await db.syncIdMapping.findMany({
    where: { shopId, entityType: SYNC_ENTITY_TYPES.BILL, serverId: bill.id, localId: { not: bill.id } },
    select: { localId: true },
    orderBy: { createdAt: "asc" },
  })).map(({ localId }) => ({ localId: asTillNamedIt(localId) }));
  const own = names.find(({ localId }) => localId === sentLocalBillId);
  if (names.length > 0) return { localBillId: (own ?? names[0]).localId, isOwnName: Boolean(own) || sentLocalBillId === bill.id };
  return { localBillId: (sentLocalBillId === bill.id ? null : sentLocalBillId) ?? bill.clientBillId ?? null, isOwnName: true };
}

async function buildCreateBillSyncPayload(shopId, bill, payload, billBody) {
  const [customer, udharLedgerEntry, stockLedgerEntries, { localBillId, isOwnName }] = await Promise.all([
    bill.customerId
      ? db.customer.findFirst({ where: { id: bill.customerId, shopId } })
      : null,
    bill.creditAmount > 0
      ? db.udharLedger.findFirst({
          where: { shopId, billId: bill.id, type: "debit" },
          orderBy: { createdAt: "desc" },
        })
      : null,
    db.stockLedger.findMany({
      where: { shopId, billId: bill.id, action: "sale" },
      orderBy: { createdAt: "asc" },
    }),
    localNameOfBill(shopId, bill, getLocalBillId(payload, billBody)),
  ]);
  const clientBillId =
    bill.clientBillId ??
    payload.clientBillId ??
    payload.client_bill_id ??
    billBody.clientBillId ??
    billBody.client_bill_id ??
    localBillId;
  const idempotencyKey =
    payload.idempotencyKey ??
    payload.idempotency_key ??
    billBody.idempotencyKey ??
    billBody.idempotency_key ??
    bill.idempotencyKey ??
    null;
  const localLedgerEntryId = isOwnName ? getCreateBillCreditLedgerClientId(payload, billBody) : null;
  const syncUdharLedgerEntry = udharLedgerEntry
    ? {
        ...udharLedgerEntry,
        ...(localLedgerEntryId && {
          localLedgerEntryId,
          local_ledger_entry_id: localLedgerEntryId,
        }),
      }
    : null;

  return {
    entity: "bill",
    action: "CREATE_BILL",
    type: SYNC_EVENT_TYPES.CREATE_BILL,
    billId: bill.id,
    serverBillId: bill.id,
    billNo: bill.billNo,
    localBillId,
    clientBillId,
    idempotencyKey,
    idempotency_key: idempotencyKey,
    bill: toSyncJsonSafe({
      ...bill,
      payments: bill.payments.filter((payment) => payment.mode !== "credit"),
    }),
    billItems: toSyncJsonSafe(bill.items),
    payments: toSyncJsonSafe(bill.payments.filter((payment) => payment.mode !== "credit")),
    customer: toSyncJsonSafe(customer),
    udharLedgerEntry: toSyncJsonSafe(syncUdharLedgerEntry),
    stockLedgerEntries: toSyncJsonSafe(stockLedgerEntries),
    grandTotal: bill.grandTotal,
  };
}

async function applyCancelBill(shopId, event, user, context) {
  const payload = cancelPayloadSchema.parse(getEventPayload(event));
  const billId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.BILL, payload.serverBillId ?? payload.billId ?? payload.localBillId, context);
  if (!billId) throw new AppError("billId required for CANCEL_BILL sync event", 400);

  const bill = await cancelBill(
    shopId,
    billId,
    { reason: payload.reason, idempotentRaceOk: true },
    { userId: user?.userId ?? user?.id ?? null, deviceId: user?.deviceId ?? null, syncEventId: getClientEventId(event) },
  );
  await reverseBillLoyalty(shopId, bill.id).catch(() => null);
  return {
    type: event.type,
    billId: bill.id,
    status: bill.status,
    cancelledAt: bill.cancelledAt,
  };
}

async function applyCreateExpense(shopId, event, user, context) {
  const payload = getEventPayload(event);
  const body = payload.expense ?? payload;
  const localExpenseId = String(
    payload.localExpenseId ?? body.localExpenseId ?? body.clientExpenseId ?? event.eventId,
  );
  const idempotencyKey = String(body.idempotencyKey ?? payload.idempotencyKey ?? event.eventId);
  const parsed = createExpenseSchema.parse({
    ...body,
    idempotencyKey,
    clientExpenseId: body.clientExpenseId ?? localExpenseId,
  });
  const expense = await createExpense(shopId, parsed, {
    idempotencyKey,
    clientExpenseId: localExpenseId,
    sourceDeviceId: user?.deviceId ?? null,
    userId: user?.userId ?? user?.id ?? null,
    userName: user?.userName ?? user?.name ?? null,
    role: user?.role ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    expenseId: expense.id,
    localExpenseId,
    idempotencyKey,
    idempotentReplay: expense.idempotentReplay === true,
    expense: toSyncJsonSafe(expense),
  };
}

async function applyUpdateExpense(shopId, event, user, context) {
  const payload = getEventPayload(event);
  const expenseId = await resolveEntityReference(
    shopId,
    SYNC_ENTITY_TYPES.EXPENSE,
    payload.serverExpenseId ?? payload.expenseId ?? payload.localExpenseId ?? payload.id,
    context,
  );
  if (!expenseId) throw new AppError("expenseId required for UPDATE_EXPENSE sync event", 400);
  const changes = updateExpenseSchema.parse(payload.changes ?? payload.expense ?? {});
  const expense = await updateExpense(shopId, expenseId, changes, {
    idempotencyKey: event.eventId,
    sourceDeviceId: user?.deviceId ?? null,
    userId: user?.userId ?? user?.id ?? null,
    syncEventId: getClientEventId(event),
  });
  return { expenseId: expense.id, localExpenseId: payload.localExpenseId ?? null, expense: toSyncJsonSafe(expense) };
}

async function applyDeleteExpense(shopId, event, user, context) {
  const payload = getEventPayload(event);
  const expenseId = await resolveEntityReference(
    shopId,
    SYNC_ENTITY_TYPES.EXPENSE,
    payload.serverExpenseId ?? payload.expenseId ?? payload.localExpenseId ?? payload.id,
    context,
  );
  if (!expenseId) throw new AppError("expenseId required for DELETE_EXPENSE sync event", 400);
  const expense = await softDeleteExpense(shopId, expenseId, {
    idempotencyKey: event.eventId,
    sourceDeviceId: user?.deviceId ?? null,
    userId: user?.userId ?? user?.id ?? null,
    syncEventId: getClientEventId(event),
  });
  return { expenseId: expense.id, localExpenseId: payload.localExpenseId ?? null, deletedAt: expense.deletedAt };
}

async function applyDeleteBill(shopId, event, user, context) {
  const payload = cancelPayloadSchema.parse(getEventPayload(event));
  const billId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.BILL, payload.serverBillId ?? payload.billId ?? payload.localBillId, context);
  if (!billId) throw new AppError("billId required for DELETE_BILL sync event", 400);
  const bill = await softDeleteBill(shopId, billId, { reason: payload.reason }, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    billId: bill.id,
    status: bill.status,
    deletedAt: bill.deletedAt,
  };
}


/**
 * The original sale a return reverses, or null for a standalone return.
 *
 * Null skips every check against that sale, so it is only ever returned for a
 * payload that names no sale. A lookup that fails must throw: a sale that has
 * not synced yet (SYNC_DEPENDENCY_PENDING) and a database error both retry, and
 * an id the server does not have is refused by createSaleReturn and reviewed.
 *
 * Every spelling is resolved and the bills are compared, not the raw ids: a till
 * id and a server id can name one sale. resolveEntityReference hands an unknown
 * server-style id back unchanged, so beside a known sale it counts as a second
 * one and is reviewed too. A conflict already found outranks a sale still to come.
 */
async function resolveSaleReturnOriginal(shopId, payload, context) {
  const originalRefs = [payload.returnOfBillId, payload.return_of_bill_id, payload.originalBillId, payload.original_bill_id];
  const originals = new Set();
  let waiting = null;
  for (const ref of new Set(originalRefs.filter(Boolean))) {
    try {
      originals.add(await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.BILL, ref, context));
    } catch (error) {
      if (error?.code !== "SYNC_DEPENDENCY_PENDING") throw error;
      waiting = error;
    }
  }
  if (originals.size > 1) {
    throw new AppError(
      "This return names more than one original sale, so it is not clear which one it reverses. Open the original bill and record the return from there.",
      409,
      "SALE_RETURN_ORIGINAL_UNCLEAR",
    );
  }
  if (waiting) throw waiting;
  if (originals.size === 1) return [...originals][0];

  // The till repeats the return's OWN new id as localBillId and clientBillId, so
  // that pair is not a sale. Any other bill id here, or a line taken from an
  // original bill, may be a link this payload failed to state: ask, never guess.
  const ownId = payload.clientBillId ?? payload.client_bill_id;
  const namesAnotherBill = [payload.localBillId, payload.local_bill_id, payload.serverBillId, payload.billId]
    .some((id) => id && id !== ownId);
  if (namesAnotherBill || payload.items?.some((item) => item?.originalBillItemId)) {
    throw new AppError(
      "This return does not say clearly which sale it reverses. Open the original bill and record the return from there.",
      409,
      "SALE_RETURN_ORIGINAL_UNCLEAR",
    );
  }
  return null;
}

async function applyExchange(shopId, event, user, context, held) {
  const { replacement, refundAmount, ...payload } = exchangeSchema.parse(getEventPayload(event));
  const refund = await resolveBillBodyReferences(shopId, payload, context);
  refund.returnOfBillId = await resolveSaleReturnOriginal(shopId, payload, context);
  const sale = await resolveBillBodyReferences(shopId, replacement, context);
  await validateBillProductExpectations(shopId, sale.items);
  let names;
  const result = await commitExchange({
    shopId, attempt: held.attempts, refund, replacement: sale, refundAmount,
    // Read and saved inside the transaction: nobody else can see its receipts yet.
    saveIds: async (tx, saved) => { names = await saveMappings(tx, shopId, event, saved, context); },
    actor: {
      userId: user?.userId ?? null, userName: user?.userName ?? user?.userEmail ?? null,
      deviceId: user?.deviceId ?? null, syncEventId: getClientEventId(event),
      ownerPinVerified: true, allowStockShortfall: true, isOfflineReplay: true,
      businessDate: event.client_created_at ?? event.clientCreatedAt ?? event.createdAt ?? new Date().toISOString(),
    },
  });
  await rememberMappings(shopId, event, names, context);
  return result;
}

async function applyCreateSaleReturn(shopId, event, user, context) {
  const payload = getEventPayload(event);
  // Resolve client product/customer ids to server ids (reuses the CREATE_BILL resolver).
  const resolved = await resolveBillBodyReferences(shopId, payload, context);
  const returnOfBillId = await resolveSaleReturnOriginal(shopId, payload, context);

  const bill = await createSaleReturn(shopId, {
    ...resolved,
    returnOfBillId,
  }, {
    userId: user?.userId ?? null,
    deviceId: pickString(payload.sourceDeviceId, payload.source_device_id, user?.deviceId) || null,
    // Use the same validated till timestamp as the sale and exchange paths.
    // A late refund changes its original closing, not today's drawer.
    isOfflineReplay: true,
    businessDate: event.client_created_at ?? event.clientCreatedAt ?? event.createdAt ?? new Date().toISOString(),
    syncEventId: getClientEventId(event),
  });

  return buildSaleReturnSyncPayload(shopId, bill, payload);
}

async function buildSaleReturnSyncPayload(shopId, bill, payload) {
  const { localBillId } = await localNameOfBill(shopId, bill, payload.localBillId ?? payload.local_bill_id ?? payload.clientBillId ?? payload.client_bill_id);
  const clientBillId = bill.clientBillId ?? localBillId;
  const idempotencyKey =
    payload.idempotencyKey ?? payload.idempotency_key ?? bill.idempotencyKey ?? null;
  return {
    entity: "bill",
    action: "SALE_RETURN",
    type: SYNC_EVENT_TYPES.SALE_RETURN,
    billId: bill.id,
    serverBillId: bill.id,
    billNo: bill.billNo,
    localBillId,
    clientBillId,
    idempotencyKey,
    idempotency_key: idempotencyKey,
    bill: toSyncJsonSafe(bill),
    billItems: toSyncJsonSafe(bill.items ?? []),
    payments: toSyncJsonSafe(bill.payments ?? []),
    grandTotal: bill.grandTotal,
  };
}

async function applyRestoreBill(shopId, event, user, context) {
  const payload = restoreBillPayloadSchema.parse(getEventPayload(event));
  const billId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.BILL, payload.serverBillId ?? payload.billId ?? payload.localBillId, context);
  if (!billId) throw new AppError("billId required for RESTORE_BILL sync event", 400);

  const bill = await restoreCancelledBill(shopId, billId, { reason: payload.reason }, {
    userId: user?.userId ?? user?.id ?? null,
    userName: user?.userName ?? user?.userEmail ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    billId: bill.id,
    status: bill.status,
    restoredAt: bill.updatedAt,
  };
}

async function applyRestoreDeletedBill(shopId, event, user, context) {
  const payload = restoreBillPayloadSchema.parse(getEventPayload(event));
  const billId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.BILL, payload.serverBillId ?? payload.billId ?? payload.localBillId, context);
  if (!billId) throw new AppError("billId required for RESTORE_DELETED_BILL sync event", 400);
  const bill = await restoreDeletedBill(shopId, billId, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    reason: payload.reason,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    billId: bill.id,
    status: bill.status,
    deletedAt: bill.deletedAt,
    restoredAt: bill.updatedAt,
  };
}

async function applyCreateProduct(shopId, event, user = null) {
  const payload = createProductPayloadSchema.parse(getEventPayload(event));
  const productBody = payload.product ?? stripKnownSyncPayloadKeys(payload);
  const parsed = createProductSchema.parse(productBody);
  const identity = getCreateProductIdentity(event, payload, productBody, user);
  // Durable identity makes the create idempotent across retries and cross-device replays.
  const product = await createProduct(shopId, parsed, {
    identity,
    actor: {
      userId: user?.userId ?? user?.id ?? null,
      deviceId: identity.sourceDeviceId ?? user?.deviceId ?? null,
      syncEventId: getClientEventId(event),
      reason: payload.reason ?? null,
    },
    locationId: pickString(payload.locationId, payload.location_id, event?.locationId, event?.location_id),
  });
  return {
    type: event.type,
    productId: product.id,
    localProductId: payload.localProductId ?? productBody.localId ?? identity.clientProductId ?? null,
    updatedAt: product.updatedAt,
  };
}

function getCreateProductIdentity(event, payload, productBody, user = null) {
  const clientProductId = pickString(
    payload?.clientProductId,
    payload?.client_product_id,
    productBody?.clientProductId,
    productBody?.client_product_id,
    payload?.localProductId,
    payload?.local_product_id,
    productBody?.localProductId,
    productBody?.local_product_id,
    productBody?.localId,
    productBody?.local_id,
    event?.entity_id
  );
  const idempotencyKey = pickString(
    payload?.idempotencyKey,
    payload?.idempotency_key,
    productBody?.idempotencyKey,
    productBody?.idempotency_key,
    event?.idempotencyKey,
    event?.idempotency_key
  );
  const sourceDeviceId = pickString(
    payload?.sourceDeviceId,
    payload?.source_device_id,
    productBody?.sourceDeviceId,
    productBody?.source_device_id,
    event?.deviceId,
    event?.device_id,
    user?.deviceId,
    user?.device_id
  );
  return { clientProductId, idempotencyKey, sourceDeviceId };
}

async function applyUpdateProduct(shopId, event, user, context) {
  const payload = updateProductPayloadSchema.parse(getEventPayload(event));
  const productId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.PRODUCT, payload.serverProductId ?? payload.productId ?? payload.localProductId ?? payload.id, context);
  if (!productId) throw new AppError("productId required for UPDATE_PRODUCT sync event", 400);

  // The offline client nests the edited fields under `payload.product` (same shape as
  // CREATE_PRODUCT). Without reading it here the update parsed to {} and silently persisted
  // nothing — stock/price/barcode edits never reached the server.
  const changes = updateProductSchema.parse(payload.changes ?? payload.product ?? stripKnownSyncPayloadKeys(payload));
  const existing = await getProduct(shopId, productId);
  const protectedChanges = protectedProductChanges(existing, changes);
  if (protectedChanges.length) {
    await assertOwnerPermission(shopId, user, getEventOwnerPin(event), context);
  }
  const product = await updateProduct(shopId, productId, changes, {
    actor: {
      userId: user?.userId ?? user?.id ?? null,
      deviceId: pickString(payload.sourceDeviceId, payload.source_device_id, event?.deviceId, event?.device_id, user?.deviceId),
      syncEventId: getClientEventId(event),
      reason: payload.reason ?? null,
    },
    locationId: pickString(payload.locationId, payload.location_id, event?.locationId, event?.location_id),
  });
  return {
    type: event.type,
    productId: product.id,
    updatedAt: product.updatedAt,
  };
}

/**
 * Capture-on-first-scan arriving from an offline till.
 *
 * Nothing is resolved here that the online route does not also resolve — the whole
 * decision lives in products.service.bindProductBarcode, so an offline bind and an online
 * one cannot drift apart. Two devices that bound the same code to different products race
 * at the unique index inside that service: one is applied, the other throws a 409, which
 * classifySyncError turns into `status: "conflict"`, `retryable: false`. The loser is shown
 * the owning product's name in the Sync Status UI and nothing is overwritten.
 */
async function applyBindProductBarcode(shopId, event, user, context) {
  const payload = bindProductBarcodePayloadSchema.parse(getEventPayload(event));
  const productId = await resolveEntityReference(
    shopId,
    SYNC_ENTITY_TYPES.PRODUCT,
    payload.serverProductId ?? payload.productId ?? payload.localProductId ?? payload.id,
    context,
  );
  if (!productId) throw new AppError("productId required for BIND_PRODUCT_BARCODE sync event", 400);

  const sourceDeviceId = pickString(
    payload.sourceDeviceId,
    payload.source_device_id,
    event?.deviceId,
    event?.device_id,
    user?.deviceId,
    user?.device_id,
  );
  const product = await bindProductBarcode(shopId, productId, payload.barcode, {
    identity: {
      sourceDeviceId,
      clientProductId: pickString(payload.localProductId, payload.local_product_id, event?.entity_id),
      syncEventId: getClientEventId(event),
    },
    userId: user?.userId ?? null,
  });

  return {
    type: event.type,
    productId: product.id,
    barcode: product.barcode,
    updatedAt: product.updatedAt,
  };
}


async function applyDeleteProduct(shopId, event, user, context) {
  const payload = productIdPayloadSchema.parse(getEventPayload(event));
  const productId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.PRODUCT, payload.serverProductId ?? payload.productId ?? payload.localProductId ?? payload.id, context);
  if (!productId) throw new AppError("productId required for DELETE_PRODUCT sync event", 400);

  const product = await softDeleteProduct(shopId, productId, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    productId: product.id,
    deletedAt: product.deletedAt,
  };
}

async function applyRestoreProduct(shopId, event, user, context) {
  const payload = productIdPayloadSchema.parse(getEventPayload(event));
  const productId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.PRODUCT, payload.serverProductId ?? payload.productId ?? payload.localProductId ?? payload.id, context);
  if (!productId) throw new AppError("productId required for RESTORE_PRODUCT sync event", 400);

  const product = await restoreDeletedProduct(shopId, productId, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    productId: product.id,
    updatedAt: product.updatedAt,
  };
}

/**
 * A stock movement the shopkeeper counted in ONE packaging ("2 of the 8-pack").
 *
 * The outbox states such a movement twice: `quantity` in base units, which every
 * pooled movement already uses, plus the pack it was counted in and how many of it
 * moved. Only the second form can be attributed to a size, and a per_pack product
 * refuses any base-unit movement it cannot attribute — so without this the shop
 * could bill a pack but never stock it in or out.
 *
 * The pack is resolved against THIS shop's product: a device may only know a local
 * id, so the unit code (stable across devices) is the reliable key. Returns null
 * for pooled movements, which keep counting in base units exactly as before.
 */
async function resolveSyncPackMovement(client, shopId, productId, payload) {
  const packQty = Number(payload?.sellingUnitQty ?? payload?.selling_unit_qty ?? 0);
  if (!productId || !(packQty > 0)) return null;

  const sellingUnitId = pickString(payload?.sellingUnitId, payload?.selling_unit_id);
  const unitCode = pickString(payload?.sellingUnitCode, payload?.selling_unit_code);
  if (!sellingUnitId && !unitCode) return null;

  const sellingUnit = (sellingUnitId
    ? await client.productSellingUnit.findFirst({ where: { id: sellingUnitId, shopId, productId } })
    : null)
    ?? (unitCode
      ? await client.productSellingUnit.findFirst({ where: { shopId, productId, unitCode } })
      : null);
  if (!sellingUnit) return null;

  return { sellingUnitId: sellingUnit.id, sellingUnit, quantity: round2(packQty) };
}

/**
 * Rewrite a parsed stock payload in place onto its packaging, for handlers that
 * pass the payload straight to the inventory service (purchase). A pooled payload
 * is left exactly as it arrived; a per-pack one is restated as "N of this pack" so
 * the service derives base units from the pack's own conversion — and, crucially,
 * so a local device id never reaches the database as a foreign key.
 */
async function applySyncPackMovement(client, shopId, payload) {
  const pack = await resolveSyncPackMovement(client, shopId, payload.productId, payload);
  if (!pack) {
    payload.sellingUnitId = null;
    return null;
  }
  payload.sellingUnitId = pack.sellingUnitId;
  payload.quantity = pack.quantity;
  return pack;
}

// Stable per-event identity so a replayed ADJUST_STOCK (committed but not marked SYNCED,
// then re-claimed) is recognised by inventory.service and never double-applies. The client
// id (idempotencyKey/clientMovementId) is preferred; otherwise we derive a deterministic key
// from the event id, which is stable across retries of the same logical event.
function getAdjustStockIdentity(event, payload) {
  const eventId = getClientEventId(event);
  const idempotencyKey = pickString(
    payload?.idempotencyKey,
    payload?.idempotency_key,
    payload?.clientMovementId,
    payload?.client_movement_id,
    event?.idempotencyKey,
    event?.idempotency_key
  ) ?? (eventId ? `adjust-stock:${eventId}` : null);
  const clientMovementId = pickString(
    payload?.clientMovementId,
    payload?.client_movement_id,
    payload?.localMovementId,
    payload?.local_movement_id
  ) ?? idempotencyKey;
  const sourceDeviceId = pickString(
    payload?.sourceDeviceId,
    payload?.source_device_id,
    event?.deviceId,
    event?.device_id
  );
  return { idempotencyKey, clientMovementId, sourceDeviceId };
}

// Same stable-identity contract as ADJUST_STOCK, for STOCK_PURCHASE. A replayed purchase must
// not increment stock twice, recompute weighted-average cost twice, or write a second
// PurchaseHistory row (which would double the supplier's outstanding due).
function getPurchaseIdentity(event, payload) {
  const eventId = getClientEventId(event);
  const idempotencyKey = pickString(
    payload?.idempotencyKey,
    payload?.idempotency_key,
    payload?.clientMovementId,
    payload?.client_movement_id,
    payload?.movementId,
    payload?.localMovementId,
    payload?.local_movement_id,
    event?.idempotencyKey,
    event?.idempotency_key
  ) ?? (eventId ? `stock-purchase:${eventId}` : null);
  const clientMovementId = pickString(
    payload?.clientMovementId,
    payload?.client_movement_id,
    payload?.movementId,
    payload?.localMovementId,
    payload?.local_movement_id
  ) ?? idempotencyKey;
  const sourceDeviceId = pickString(
    payload?.sourceDeviceId,
    payload?.source_device_id,
    event?.deviceId,
    event?.device_id
  );
  return { idempotencyKey, clientMovementId, sourceDeviceId };
}

async function applyAdjustStock(shopId, event, user, context) {
  const payload = adjustStockPayloadSchema.parse(getEventPayload(event));
  payload.productId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.PRODUCT, payload.serverProductId ?? payload.productId ?? payload.localProductId, context);
  const identity = getAdjustStockIdentity(event, payload);
  identity.userId = user?.userId ?? user?.id ?? null;
  identity.userName = user?.userName ?? user?.userEmail ?? null;
  identity.sourceDeviceId = identity.sourceDeviceId ?? user?.deviceId ?? null;
  identity.syncEventId = getClientEventId(event);
  identity.businessDate = event.client_created_at ?? event.clientCreatedAt ?? event.createdAt ?? new Date().toISOString();

  if (payload.adjustmentType === "damage") {
    if (!payload.quantity || !payload.enteredUnit) {
      throw new AppError("quantity and enteredUnit required for damage stock sync event", 400);
    }

    // Carried through so a per_pack product's write-off lands on the size the
    // shopkeeper actually removed instead of being refused as unattributable.
    const pack = await resolveSyncPackMovement(db, shopId, payload.productId, payload);
    const parsed = damageSchema.parse({
      idempotencyKey: identity.idempotencyKey,
      clientMovementId: identity.clientMovementId,
      locationId: payload.locationId,
      productId: payload.productId,
      quantity: pack?.quantity ?? payload.quantity,
      enteredUnit: payload.enteredUnit,
      sellingUnitId: pack?.sellingUnitId ?? null,
      note: payload.note,
    });
    const data = await recordDamage(shopId, parsed, identity);
    return { type: event.type, adjustmentType: "damage", ...data };
  }

  if (payload.newStockBaseQty === undefined) {
    throw new AppError("newStockBaseQty required for correction stock sync event", 400);
  }

  const parsed = correctionSchema.parse({
    idempotencyKey: identity.idempotencyKey,
    clientMovementId: identity.clientMovementId,
    locationId: payload.locationId,
    productId: payload.productId,
    newStockBaseQty: payload.newStockBaseQty,
    note: payload.note,
  });
  const data = await correctStock(shopId, parsed, identity);
  return { type: event.type, adjustmentType: "correction", ...data };
}

async function applyCreateCustomer(shopId, event, user = null) {
  const payload = getEventPayload(event);
  const customerBody = payload.customer ?? payload;
  const parsed = createCustomerSchema.parse(stripKnownSyncPayloadKeys(customerBody));
  // Sync replays must converge on an existing customer (same mobile) rather than
  // throw, so a retried/cross-device create maps the local id onto one server
  // customer instead of duplicating or sticking as a permanently failed event.
  const customer = await createCustomer(shopId, parsed, {
    reuseExistingMobile: true,
    actor: {
      userId: user?.userId ?? user?.id ?? null,
      deviceId: user?.deviceId ?? null,
      source: "sync",
      syncEventId: getClientEventId(event),
    },
  });
  return {
    type: event.type,
    customerId: customer.id,
    localCustomerId: payload.localCustomerId ?? customerBody.localId ?? null,
  };
}


async function applyUpdateCustomer(shopId, event, user, context) {
  const payload = updateCustomerPayloadSchema.parse(getEventPayload(event));
  const customerId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.CUSTOMER, payload.serverCustomerId ?? payload.customerId ?? payload.localCustomerId ?? payload.id, context);
  if (!customerId) throw new AppError("customerId required for UPDATE_CUSTOMER sync event", 400);

  if (payload.baseUpdatedAt) {
    const current = await getCustomer(shopId, customerId);
    const baseTimestamp = new Date(payload.baseUpdatedAt).getTime();
    const currentTimestamp = new Date(current.updatedAt).getTime();
    if (baseTimestamp !== currentTimestamp) {
      const conflict = new AppError(
        "Customer changed on another device. Review both versions before choosing which contact details to keep.",
        409,
        "SYNC_CUSTOMER_VERSION_CONFLICT",
      );
      conflict.serverSnapshot = current;
      throw conflict;
    }
  }

  // Client nests edited fields under `payload.customer` (see CREATE_CUSTOMER). Reading only
  // `payload.changes`/stripped top-level meant edits parsed to {} and never persisted.
  const changes = updateCustomerSchema.parse(payload.changes ?? payload.customer ?? stripKnownSyncPayloadKeys(payload));
  // Udhar balance is ledger-derived. Offline customer updates must not overwrite it.
  delete changes.udharAmount;
  delete changes.udharAmountPaise;

  if (changes.mobile) {
    const duplicate = await db.customer.findFirst({
      where: {
        shopId,
        mobile: changes.mobile,
        deletedAt: null,
        NOT: { id: customerId },
      },
      select: { id: true },
    });
    if (duplicate) throw new AppError("Customer with this mobile already exists", 409);
  }

  const customer = await updateCustomer(shopId, customerId, changes, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    customerId: customer.id,
    updatedAt: customer.updatedAt,
  };
}

async function applyUdharPayment(shopId, event, context) {
  const payload = udharPaymentPayloadSchema.parse(getEventPayload(event));
  payload.customerId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.CUSTOMER, payload.serverCustomerId ?? payload.customerId ?? payload.localCustomerId, context);
  const payment = payload.payment ?? {
    amount: payload.amount,
    mode: payload.mode,
    note: payload.note,
  };
  const paymentIdentity = getUdharPaymentIdentity(event, payload, payment);
  const parsedPayment = udharPaymentSchema.parse({
    ...payment,
    ...paymentIdentity.paymentFields,
  });
  const data = await recordUdharPayment(shopId, payload.customerId, parsedPayment, {
    deviceId: paymentIdentity.sourceDeviceId ?? context?.user?.deviceId ?? null,
    locationId: payload.locationId ?? payload.location_id ?? payment.locationId ?? payment.location_id ?? null,
    isOfflineReplay: true,
    businessDate: event.client_created_at ?? event.clientCreatedAt ?? event.createdAt ?? new Date().toISOString(),
  });
  return {
    type: event.type,
    localLedgerEntryId: getUdharPaymentLocalReference(event, payload, payment, paymentIdentity),
    localPaymentId: pickString(
      payload.localPaymentId,
      payload.local_payment_id,
      payment.localPaymentId,
      payment.local_payment_id,
      payload.paymentId,
      payload.payment_id,
      payment.paymentId,
      payment.payment_id,
      event.entity_id
    ),
    idempotencyKey: paymentIdentity.idempotencyKey,
    ...data,
  };
}

function getUdharPaymentLocalReference(event, payload, payment, identity) {
  return pickString(
    payload?.localLedgerEntryId,
    payload?.local_ledger_entry_id,
    payload?.ledgerEntryId,
    payload?.ledger_entry_id,
    payment?.localLedgerEntryId,
    payment?.local_ledger_entry_id,
    payment?.ledgerEntryId,
    payment?.ledger_entry_id,
    payload?.clientLedgerId,
    payload?.client_ledger_id,
    payment?.clientLedgerId,
    payment?.client_ledger_id,
    identity?.clientLedgerId,
    payload?.localPaymentId,
    payload?.local_payment_id,
    payment?.localPaymentId,
    payment?.local_payment_id,
    payload?.paymentId,
    payload?.payment_id,
    payment?.paymentId,
    payment?.payment_id,
    event?.entity_id,
    payload?.localId,
    payload?.local_id
  );
}


async function applyReverseUdharPayment(shopId, event, user, context) {
  const payload = reverseUdharPaymentPayloadSchema.parse(getEventPayload(event));
  payload.customerId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.CUSTOMER, payload.serverCustomerId ?? payload.customerId ?? payload.localCustomerId, context);
  const ledgerEntryId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.LEDGER_ENTRY, payload.serverLedgerEntryId ?? payload.ledgerEntryId ?? payload.localLedgerEntryId, context);
  if (!payload.customerId) throw new AppError("customerId required for REVERSE_UDHAR_PAYMENT sync event", 400);
  if (!ledgerEntryId) throw new AppError("ledgerEntryId required for REVERSE_UDHAR_PAYMENT sync event", 400);
  const data = await reverseUdharPayment(
    shopId,
    payload.customerId,
    ledgerEntryId,
    { reason: payload.reason },
    { actorUserId: user?.userId ?? null, deviceId: user?.deviceId ?? null, syncEventId: getClientEventId(event) }
  );
  return { type: event.type, ...data };
}

// Stable identity for a replayed CREATE_LEDGER_ADJUSTMENT so a retried/replayed udhar adjustment
// (committed but not marked SYNCED, or re-pushed under a new event id) is recognised by the
// durable UdharLedger.idempotencyKey and never double-applies to the customer's balance.
function getLedgerAdjustmentIdentity(event, payload) {
  const eventId = getClientEventId(event);
  const idempotencyKey = pickString(
    payload?.idempotencyKey,
    payload?.idempotency_key,
    payload?.clientLedgerId,
    payload?.client_ledger_id,
    payload?.ledgerEntryId,
    payload?.localLedgerEntryId,
    payload?.local_ledger_entry_id,
    payload?.localId,
    event?.idempotencyKey,
    event?.idempotency_key
  ) ?? (eventId ? `ledger-adjust:${eventId}` : null);
  const clientLedgerId = pickString(
    payload?.clientLedgerId,
    payload?.client_ledger_id,
    payload?.ledgerEntryId,
    payload?.localLedgerEntryId,
    payload?.local_ledger_entry_id,
    payload?.localId
  ) ?? idempotencyKey;
  const sourceDeviceId = pickString(
    payload?.sourceDeviceId,
    payload?.source_device_id,
    event?.deviceId,
    event?.device_id
  );
  return { idempotencyKey, clientLedgerId, sourceDeviceId };
}

async function applyLedgerAdjustment(shopId, event, user, context) {
  const rawPayload = getEventPayload(event);
  const payload = ledgerAdjustmentPayloadSchema.parse(rawPayload);
  payload.customerId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.CUSTOMER, payload.serverCustomerId ?? payload.customerId ?? payload.localCustomerId, context);
  if (!payload.customerId) throw new AppError("customerId required for CREATE_LEDGER_ADJUSTMENT sync event", 400);
  const amount = round2(payload.amount);
  if (amount === 0) throw new AppError("Ledger adjustment amount cannot be zero", 400);
  // Identity from the raw payload (the schema may strip unknown keys) so a replay converges.
  const { idempotencyKey, clientLedgerId, sourceDeviceId } = getLedgerAdjustmentIdentity(event, rawPayload);

  const buildReplay = async (client, existing) => {
    const balance = await calculateCustomerUdharBalance(client, shopId, existing.customerId);
    return {
      type: event.type,
      ledgerEntryId: existing.id,
      localLedgerEntryId: payload.ledgerEntryId ?? payload.localLedgerEntryId ?? payload.localId ?? null,
      customerId: existing.customerId,
      newBalance: balance.balance,
      amount,
      idempotentReplay: true,
    };
  };

  try {
    return await db.$transaction(async (tx) => {
      // Before the key too: another attempt at this adjustment may be saving it right now, and
      // its own amount would then count against it in the balance.
      await lockCustomerUdharBalance(tx, shopId, payload.customerId);
      if (idempotencyKey) {
        const existing = await tx.udharLedger.findFirst({ where: { shopId, idempotencyKey } });
        if (existing) return buildReplay(tx, existing);
      }

      const customer = await tx.customer.findFirst({ where: { id: payload.customerId, shopId, deletedAt: null } });
      if (!customer) throw new AppError("Customer not found", 404);

      const currentBalance = await calculateCustomerUdharBalance(tx, shopId, customer.id);
      const nextBalance = addMoney(currentBalance.balance, amount);
      if (toPaise(nextBalance) < 0) {
        const err = new AppError("Ledger adjustment would make udhar balance negative", 409);
        err.code = "UDHAR_ADJUSTMENT_NEGATIVE_BALANCE";
        err.meta = { outstanding: currentBalance.balance, attemptedAdjustment: amount, rawBalance: currentBalance.rawBalance };
        throw err;
      }

      const ledgerAmount = round2(Math.abs(amount));
      const ledger = await tx.udharLedger.create({
        data: {
          ...await shopAccountingMarket(tx, shopId),
          shopId,
          customerId: customer.id,
          customerName: customer.name,
          type: amount >= 0 ? "debit" : "payment",
          amount: ledgerAmount,
          ...moneyShadows({ amount: ledgerAmount }),
          mode: "adjustment",
          note: payload.note ?? "Offline ledger adjustment",
          idempotencyKey,
          clientLedgerId,
          sourceDeviceId,
          sourceType: idempotencyKey ? "adjustment" : null,
          sourceId: idempotencyKey ? customer.id : null,
        },
      });

      const refreshed = await syncCustomerUdharBalance(tx, shopId, customer.id, {
        repairNegative: true,
        repairNote: `System repair after ledger adjustment ${ledger.id}: udhar balance went negative`,
      });

      // The client-side audit row is only a local operator timeline. The server must
      // create its own trusted audit row in the same transaction as the money change;
      // otherwise an audit failure could leave an authoritative adjustment with no
      // durable actor/device trail.
      const audit = await createAuditLog({
        shopId,
        userId: user?.userId ?? user?.id ?? null,
        deviceId: user?.deviceId ?? null,
        action: "UDHAR_LEDGER_ADJUSTED",
        entityType: "UdharLedger",
        entityId: ledger.id,
        before: { balance: currentBalance.balance },
        after: { balance: refreshed.balance, adjustmentAmount: amount },
        metadata: {
          reason: payload.note ?? "Offline ledger adjustment",
          syncEventId: getClientEventId(event),
          idempotencyKey,
        },
        client: tx,
      });
      if (!audit) {
        throw new AppError(
          "Ledger adjustment was not saved because its audit record could not be stored",
          503,
          "UDHAR_ADJUSTMENT_AUDIT_WRITE_FAILED",
        );
      }

      return {
        type: event.type,
        ledgerEntryId: ledger.id,
        localLedgerEntryId: payload.ledgerEntryId ?? payload.localLedgerEntryId ?? payload.localId ?? null,
        customerId: customer.id,
        newBalance: refreshed.balance,
        amount,
      };
    });
  } catch (error) {
    if (error?.code === "P2002" && idempotencyKey) {
      const existing = await db.udharLedger.findFirst({ where: { shopId, idempotencyKey } });
      if (existing) return buildReplay(db, existing);
    }
    throw error;
  }
}

async function applyDeleteCustomer(shopId, event, user, context) {
  const payload = customerLifecyclePayloadSchema.parse(getEventPayload(event));
  const customerId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.CUSTOMER, payload.serverCustomerId ?? payload.customerId ?? payload.localCustomerId ?? payload.id, context);
  if (!customerId) throw new AppError("customerId required for DELETE_CUSTOMER sync event", 400);
  const customer = await softDeleteCustomer(shopId, customerId, {
    actorUserId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    customerId: customer.id,
    deletedAt: customer.deletedAt,
  };
}

async function applyRestoreCustomer(shopId, event, user, context) {
  const payload = customerLifecyclePayloadSchema.parse(getEventPayload(event));
  const customerId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.CUSTOMER, payload.serverCustomerId ?? payload.customerId ?? payload.localCustomerId ?? payload.id, context);
  if (!customerId) throw new AppError("customerId required for RESTORE_CUSTOMER sync event", 400);
  const restored = await restoreCustomer(shopId, customerId, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    customerId: restored.id,
    updatedAt: restored.updatedAt,
  };
}

async function applyStockPurchase(shopId, event, user, context) {
  const rawPayload = normalizeStockPurchaseSyncPayload(getEventPayload(event));
  // Derive identity from the raw payload (purchaseSchema may strip unknown keys) so a replayed
  // purchase is recognised and never doubles stock, cost, or the supplier due.
  // This MUST run before the parse: purchaseSchema is the REST contract and mandates an explicit
  // idempotencyKey, but a synced purchase identifies itself by movementId/event id instead. Parsing
  // first rejected every offline purchase with a permanent CONFLICT — local stock rose while the
  // server never moved, and the supplier's due went unrecorded.
  const identity = getPurchaseIdentity(event, rawPayload);
  identity.userId = user?.userId ?? user?.id ?? null;
  identity.userName = user?.userName ?? user?.userEmail ?? null;
  identity.sourceDeviceId = identity.sourceDeviceId ?? user?.deviceId ?? null;
  identity.syncEventId = getClientEventId(event);
  const payload = stockPurchasePayloadSchema.parse({ ...rawPayload, idempotencyKey: identity.idempotencyKey ?? rawPayload.idempotencyKey });
  payload.productId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.PRODUCT, payload.serverProductId ?? payload.productId ?? payload.localProductId, context);
  if (!payload.productId) throw new AppError("productId required for STOCK_PURCHASE sync event", 400);
  await applySyncPackMovement(db, shopId, payload);
  const data = await recordPurchase(shopId, payload, identity);
  return {
    type: event.type,
    movementId: data.stockLedgerId,
    stockLedgerId: data.stockLedgerId,
    localMovementId: payload.movementId ?? payload.localMovementId ?? payload.localId ?? null,
    productId: data.productId,
    ...data,
  };
}

async function applyStockPurchaseBatch(shopId, event, user, context) {
  const payload = getEventPayload(event);
  const lines = Array.isArray(payload.lines) ? payload.lines : [];
  if (lines.length === 0 || lines.length > 100) {
    throw new AppError("STOCK_PURCHASE_BATCH requires 1 to 100 lines", 400);
  }

  const prepared = [];
  for (const line of lines) {
    const rawPayload = normalizeStockPurchaseSyncPayload(line);
    const identity = getPurchaseIdentity(event, rawPayload);
    identity.userId = user?.userId ?? user?.id ?? null;
    identity.userName = user?.userName ?? user?.userEmail ?? null;
    identity.sourceDeviceId = identity.sourceDeviceId ?? user?.deviceId ?? null;
    identity.syncEventId = getClientEventId(event);
    const parsed = stockPurchasePayloadSchema.parse({
      ...rawPayload,
      idempotencyKey: identity.idempotencyKey ?? rawPayload.idempotencyKey,
    });
    parsed.productId = await resolveEntityReference(
      shopId,
      SYNC_ENTITY_TYPES.PRODUCT,
      parsed.serverProductId ?? parsed.productId ?? parsed.localProductId,
      context,
    );
    if (!parsed.productId) throw new AppError("productId required for STOCK_PURCHASE_BATCH line", 400);
    await applySyncPackMovement(db, shopId, parsed);
    prepared.push({ parsed, identity });
  }

  const movements = await db.$transaction(async (tx) => {
    const results = [];
    for (const { parsed, identity } of prepared) {
      const data = await recordPurchase(shopId, parsed, identity, tx);
      results.push({
        localMovementId: parsed.movementId ?? parsed.localMovementId ?? parsed.localId ?? null,
        movementId: data.stockLedgerId,
        stockLedgerId: data.stockLedgerId,
        productId: data.productId,
        ...data,
      });
    }
    return results;
  });

  return { type: event.type, batchId: payload.batchId ?? event.eventId, movements };
}

function compactText(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizedText(value) {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeStockPurchaseSyncPayload(payload) {
  const source = payload && typeof payload === "object" ? payload : {};
  const billAmount = round2(Number(source.billAmount ?? source.bill_amount ?? source.purchaseBillAmount ?? source.purchase_bill_amount ?? 0));
  const statusHint = normalizedText(source.purchasePaymentStatus ?? source.purchase_payment_status);
  const rawPaid = source.purchasePaidAmount ?? source.purchase_paid_amount ?? source.paidAmount ?? source.paid_amount;
  const numericPaid = rawPaid === undefined || rawPaid === null || rawPaid === "" ? null : Number(rawPaid);
  const paid = round2(Math.max(0, Math.min(
    Number.isFinite(numericPaid) ? numericPaid : statusHint === "paid" ? billAmount : 0,
    Math.max(0, billAmount),
  )));
  const due = round2(Math.max(0, billAmount - paid));
  const status = due <= 0 ? "paid" : paid > 0 ? "partial" : "due";
  const dueDateText = compactText(source.purchaseDueDate ?? source.purchase_due_date);
  const dueDate = dueDateText && /^\d{4}-\d{2}-\d{2}/.test(dueDateText)
    ? dueDateText.slice(0, 10)
    : undefined;

  return {
    ...source,
    purchasePaymentStatus: status,
    purchasePaidAmount: paid,
    purchaseDueAmount: due,
    purchasePaymentMode: paid > 0 ? source.purchasePaymentMode ?? source.purchase_payment_mode : undefined,
    purchaseDueDate: due > 0 ? dueDate : undefined,
  };
}

function moneyClose(left, right) {
  const a = Number(left);
  const b = Number(right);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
  return Math.abs(a - b) <= 0.009;
}

const PURCHASE_REFERENCE_FIELDS = [
  "purchaseHistoryId", "purchaseBillId", "localPurchaseHistoryId", "localPurchaseBillId",
  "stockLedgerId", "inventoryMovementId", "movementId", "localMovementId", "localInventoryMovementId",
];

/**
 * Every id a payload names its purchase by. `match.displayId` is the row that was
 * opened: when two purchases look alike, the till can send the other one's id.
 */
function purchaseReferences(payload) {
  return [...new Set([...PURCHASE_REFERENCE_FIELDS.map((field) => payload[field]), payload.match?.displayId].map(compactText))].filter(Boolean);
}

/**
 * The purchase each id names, and the stock movements among them.
 *
 * The till does not keep ids in the field their name suggests. A purchase it
 * knows only as a stock movement (always so on a cashier's device) arrives with
 * the payment's or the movement's id in the purchase fields, sometimes with the
 * product's id as the movement, and an edited purchase puts its own id in the
 * movement fields. So each id is looked up as what it is.
 */
async function resolvePurchaseLocatorIds(client, shopId, refs, context) {
  const kinds = [SYNC_ENTITY_TYPES.PURCHASE_HISTORY, SYNC_ENTITY_TYPES.STOCK_LEDGER];
  const names = await readNamesInPush(client, shopId, context, kinds, refs);
  const ids = [...refs, ...refs.flatMap((ref) => kinds.map((kind) => names(kind, ref).serverId))].filter(Boolean);
  const movements = await client.stockLedger.findMany({
    where: { shopId, action: "purchase", id: { in: ids } },
    select: { id: true, sourceType: true, sourceId: true },
  });
  // A direct purchase is its movement's source. A purchase-order movement has the
  // whole receipt as its source, and the receipt line names the purchase.
  const receiptLines = await client.purchaseReceiptItem.findMany({
    where: { receipt: { shopId }, receiptId: { in: movements.map((row) => row.sourceId).filter(Boolean) }, stockLedgerId: { in: movements.map((row) => row.id) } },
    select: { stockLedgerId: true, purchaseHistoryId: true },
  });
  const purchaseOfMovement = new Map(movements.map((row) => [row.id, row.sourceType === "purchase"
    ? row.sourceId
    : receiptLines.find((line) => line.stockLedgerId === row.id)?.purchaseHistoryId]));
  const [purchaseRows, productRows] = await Promise.all([
    client.purchaseHistory.findMany({ where: { shopId, id: { in: [...ids, ...purchaseOfMovement.values()].filter(Boolean) } }, select: { id: true } }),
    client.product.findMany({ where: { shopId, id: { in: refs } }, select: { id: true } }),
  ]);
  const purchases = new Set(purchaseRows.map((row) => row.id));
  const products = new Set(productRows.map((row) => row.id));

  const purchaseOf = new Map();
  const movementIds = new Set();
  const unknown = [];
  let waiting = false;
  for (const ref of refs) {
    const mapped = (entityType) => names(entityType, ref).serverId;
    const movementId = [ref, mapped(SYNC_ENTITY_TYPES.STOCK_LEDGER)].find((id) => purchaseOfMovement.has(id));
    // A movement answers only through its own link: edits used to match by
    // resemblance, and left purchase mappings under movement ids.
    const target = [ref, movementId ? purchaseOfMovement.get(movementId) : mapped(SYNC_ENTITY_TYPES.PURCHASE_HISTORY)].find((id) => purchases.has(id));
    if (movementId && !purchases.has(ref)) movementIds.add(movementId);
    if (target) purchaseOf.set(ref, target);
    else if (movementId || products.has(ref)) continue; // Real, but does not say which purchase.
    else if (looksLikeClientLocalId(ref) && !kinds.some(mapped)) waiting = true;
    else unknown.push(ref);
  }
  return { purchaseOf, movementIds, unknown, waiting };
}

/**
 * The purchase an edit or delete names, and that purchase's own stock movement.
 *
 * The till pairs rows that look alike, so even a purchase and a movement sent
 * together can be of two different purchases. The movement therefore comes only
 * from the link stored when the purchase was made, and both rows must agree on
 * it. A purchase from before that link was stored has no `stockLedger`: which
 * movement was its own can only be guessed, so its stock is left alone.
 */
async function findPurchaseLifecycleTarget(tx, shopId, payload, context) {
  const sent = purchaseReferences(payload);
  const [ownMovements, products] = await Promise.all([
    tx.stockLedger.findMany({ where: { shopId, action: "purchase", clientMovementId: { in: sent } }, select: { id: true, clientMovementId: true } }),
    tx.product.findMany({ where: { shopId, id: { in: sent } }, select: { id: true } }),
  ]);
  // The id a movement recorded as the till's own outranks a mapping. A product's id
  // names no purchase, even where an earlier edit mapped it to a movement.
  const idsFor = (ref) => {
    if (isHeldBack(context, SYNC_ENTITY_TYPES.STOCK_LEDGER, ref)) return [ref];
    const own = ownMovements.filter((row) => row.clientMovementId === ref).map((row) => row.id);
    return own.length > 0 ? own : products.some((row) => row.id === ref) ? [] : [ref];
  };
  const { purchaseOf, movementIds, unknown, waiting } = await resolvePurchaseLocatorIds(tx, shopId, [...new Set(sent.flatMap(idsFor))], context);
  const targets = [...new Set(purchaseOf.values())];

  const review = (message, statusCode, code, { advice = "Check the purchase bills, then make the change again.", figures } = {}) => Object.assign(
    new AppError(`${message} ${advice}`, statusCode, code),
    { serverSnapshot: { purchaseHistoryIds: targets, stockLedgerIds: [...movementIds], unknownReferences: unknown, ...figures } },
  );
  if (targets.length > 1) throw review("This change names more than one purchase, so it is not clear which purchase to change.", 409, "PURCHASE_BILL_UNCLEAR");
  if (unknown.length > 0) throw review("This change names a purchase that this shop does not have.", 404, "PURCHASE_BILL_NOT_FOUND");
  if (waiting) throw new AppError("This change depends on a purchase that has not synced yet", 425, "SYNC_DEPENDENCY_PENDING");
  if (targets.length === 0) throw review("This change does not say which purchase it is for.", 409, "PURCHASE_BILL_UNCLEAR");

  const purchaseHistory = await tx.purchaseHistory.findFirstOrThrow({ where: { id: targets[0], shopId } });
  const { stockLedger, agrees } = await findPurchaseMovement(tx, purchaseHistory);
  if (!agrees || (stockLedger && ![...movementIds].every((id) => id === stockLedger.id))) {
    throw review("This purchase and its stock movement do not match, so its stock cannot be changed safely.", 409, "PURCHASE_STOCK_LINK_UNCLEAR");
  }
  // Only an id that led here may be remembered as this purchase's, or its movement's.
  const provenAlias = (ref) => idsFor(ref).some((id) => purchaseOf.has(id));
  return { purchaseHistory, stockLedger, provenAlias, review };
}

function parsePurchaseLifecycleDueDate(value, dueAmount) {
  if (!value || dueAmount <= 0) return null;
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** An amount the payload really carries. A blank or unusable one was left out; it never means ₹0. */
function sentAmount(value) {
  const amount = typeof value === "number" ? value : Number(compactText(value) ?? Number.NaN);
  return amount >= 0 && Number.isFinite(amount * 100) ? round2(amount) : undefined;
}

const DELETED_PURCHASE_MONEY = { billAmount: 0, purchasePaidAmount: 0, purchaseDueAmount: 0, purchasePaymentStatus: "deleted" };

/**
 * The money an edit leaves on its purchase, and the reason a person has to decide
 * instead, if there is one.
 *
 * The till sends the whole bill with every edit, so an amount in it is either the
 * owner's correction or only what that screen happened to show. `match` holds what
 * the screen showed, and the correction counts only while that is still true:
 * - an amount left out is kept as it is;
 * - a purchase whose bill or paid amount has changed since goes to review, because
 *   its paid amount carries supplier payments that screen had not seen;
 * - a screen that shows more paid than the server knows has a payment of its own
 *   still on the way. That payment brings its money itself, so the edit must not;
 * - paid never goes below the supplier payments recorded, which only a reversal undoes.
 */
async function purchaseMoneyAfterEdit(tx, purchase, payload, { history, review, supplierPaymentPending }) {
  const kept = {
    billAmount: purchase.billAmount,
    purchasePaidAmount: purchase.purchasePaidAmount,
    purchaseDueAmount: purchase.purchaseDueAmount,
    purchasePaymentStatus: purchase.purchasePaymentStatus,
  };
  const now = { bill: round2(purchase.billAmount), paid: round2(purchase.purchasePaidAmount) };
  const sent = {
    bill: sentAmount(payload.billAmount ?? payload.purchaseBillAmount ?? payload.amount),
    paid: sentAmount(payload.purchasePaidAmount ?? payload.paidAmount ?? payload.paid),
    due: sentAmount(payload.purchaseDueAmount),
  };
  const seen = { bill: sentAmount(payload.match?.billAmount), paid: sentAmount(payload.match?.purchasePaidAmount) };
  // Installed tills fill in ₹0 paid and ₹0 due when an edit carries no bill amount.
  if (sent.bill === undefined && !sent.paid && !sent.due) return { money: kept };

  const bill = sent.bill ?? now.bill;
  let paid = sent.paid === undefined ? now.paid : Math.min(sent.paid, bill);
  const result = (refusal) => {
    const due = round2(bill - paid);
    const unchanged = bill === now.bill && paid === now.paid;
    return {
      money: unchanged ? kept : { billAmount: bill, purchasePaidAmount: paid, purchaseDueAmount: due, purchasePaymentStatus: due <= 0 ? "paid" : paid > 0 ? "partial" : "due" },
      refusal,
    };
  };
  // Installed tills show their own "needs one more retry" line in place of a message
  // that mentions a purchase or a payment, or is longer than 160 characters.
  const refuse = (code, message, advice) => result(review(message, 409, code, { advice, figures: kept }));
  const figures = `${rupees(now.bill)} with ${rupees(now.paid)} paid and ${rupees(purchase.purchaseDueAmount)} due`;
  const changed = () => refuse("PURCHASE_BILL_CHANGED", `Not saved: this bill is now ${figures}.`, "Make the change on a counter that shows these figures.");

  if (purchase.purchasePaymentStatus === "deleted") {
    return refuse("PURCHASE_BILL_CHANGED", "Not saved: this bill has been deleted.", "Enter it again if it is still needed.");
  }
  if (seen.bill !== undefined && seen.bill !== now.bill) return changed();
  if (seen.paid < now.paid) return changed();
  if (seen.paid > now.paid) {
    const lowered = history.some(({ before, after }) => before?.purchasePaidAmount > after?.purchasePaidAmount)
      || await tx.financialLedger.count({ where: { shopId: purchase.shopId, sourceType: "supplier_payment_reversal", purchaseBillId: purchase.id } }) > 0;
    if (lowered || (sent.paid !== undefined && sent.paid !== seen.paid)) {
      return supplierPaymentPending
        ? result(new AppError("This change depends on a supplier payment that has not synced yet", 425, "SYNC_DEPENDENCY_PENDING"))
        : changed();
    }
    paid = now.paid;
  }
  const partial = sent.bill === undefined || sent.paid === undefined;
  if (bill < paid || (partial && sent.due !== undefined && sent.due !== round2(bill - paid))) {
    return refuse("PURCHASE_BILL_INCOMPLETE", `Not saved: the amounts sent do not add up. This bill is ${figures}.`, "Enter the total and the paid amount together.");
  }
  if (paid !== now.paid) {
    const settled = await settledSinceBuying(tx, purchase.shopId, purchase.id);
    if (settled > 0 && seen.paid === undefined) return changed();
    if (paid < settled) {
      return refuse("PURCHASE_PAID_BELOW_PAYMENTS", `Not saved: ${rupees(settled)} paid later is recorded on this bill, so paid cannot be less.`, "If it is wrong, reverse it in the bill's Pay screen first.");
    }
  }
  return result();
}

function rupees(amount) {
  return `₹${amount.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(amount) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function purchaseLifecycleFields(payload, purchase, money) {
  const { purchasePaidAmount: paid, purchaseDueAmount: due } = money;
  const sentMode = normalizedText(payload.purchasePaymentMode ?? payload.paymentMode);
  // A payment recorded later does not say how the shop paid while buying, so no mode is made up for it.
  const mode = sentMode || (purchase.purchasePaymentMode ?? (paid === purchase.purchasePaidAmount ? null : "cash"));
  return {
    invoiceNumber: compactText(payload.invoiceNumber),
    supplierName: compactText(payload.supplierName),
    ...money,
    purchasePaymentMode: paid > 0 ? (mode === "card" ? "bank" : mode) : null,
    purchaseDueDate: payload.purchaseDueDate === undefined && due > 0 ? purchase.purchaseDueDate : parsePurchaseLifecycleDueDate(payload.purchaseDueDate, due),
  };
}

function purchaseHistoryUpdateData(fields) {
  return {
    ...(fields.supplierName ? { supplierName: fields.supplierName } : {}),
    ...(fields.invoiceNumber !== undefined ? { invoiceNumber: fields.invoiceNumber } : {}),
    billAmount: fields.billAmount,
    ...moneyShadows({ billAmount: fields.billAmount }),
    purchasePaidAmount: fields.purchasePaidAmount,
    purchaseDueAmount: fields.purchaseDueAmount,
    ...moneyShadows({
      purchasePaidAmount: fields.purchasePaidAmount,
      purchaseDueAmount: fields.purchaseDueAmount,
    }),
    purchasePaymentStatus: fields.purchasePaymentStatus,
    purchasePaymentMode: fields.purchasePaymentMode,
    purchaseDueDate: fields.purchaseDueDate,
  };
}

function stockLedgerPurchaseUpdateData(fields) {
  return {
    ...(fields.supplierName ? { supplierName: fields.supplierName } : {}),
    ...(fields.invoiceNumber !== undefined ? { invoiceNumber: fields.invoiceNumber } : {}),
    purchaseBillAmount: fields.billAmount,
    ...moneyShadows({ purchaseBillAmount: fields.billAmount }),
    purchasePaidAmount: fields.purchasePaidAmount,
    purchaseDueAmount: fields.purchaseDueAmount,
    ...moneyShadows({
      purchasePaidAmount: fields.purchasePaidAmount,
      purchaseDueAmount: fields.purchaseDueAmount,
    }),
    purchasePaymentStatus: fields.purchasePaymentStatus,
    purchasePaymentMode: fields.purchasePaymentMode,
    purchaseDueDate: fields.purchaseDueDate,
  };
}

function purchaseLifecycleDataMatches(row, data) {
  if (!row) return true;
  return Object.entries(data).every(([key, expected]) => {
    const actual = row[key];
    if (expected instanceof Date || actual instanceof Date) {
      const expectedTime = expected instanceof Date ? expected.getTime() : new Date(expected).getTime();
      const actualTime = actual instanceof Date ? actual.getTime() : new Date(actual).getTime();
      return expectedTime === actualTime;
    }
    if (typeof expected === "number" || typeof actual === "number") {
      return moneyClose(actual, expected);
    }
    if (typeof expected === "bigint" || typeof actual === "bigint") {
      return String(actual ?? "") === String(expected ?? "");
    }
    return actual === expected;
  });
}

/** Every edit and delete this purchase has had: which event made it, and its money before and after. */
async function purchaseEditHistory(tx, purchase) {
  const rows = await tx.auditLog.findMany({
    where: { shopId: purchase.shopId, action: { in: ["PURCHASE_BILL_UPDATED", "PURCHASE_BILL_DELETED"] }, entityType: "PurchaseHistory", entityId: purchase.id },
    select: { beforeJson: true, afterJson: true, metadataJson: true },
  });
  return rows.map((row) => ({
    eventId: safeJsonParse(row.metadataJson)?.offlineSyncEventId,
    before: safeJsonParse(row.beforeJson)?.purchaseHistory,
    after: safeJsonParse(row.afterJson)?.purchaseHistory,
  }));
}

/**
 * The size a purchase received, and how many of it the owner says there really were.
 *
 * The size is the one this movement recorded, never one the till picks: correcting a
 * delivery of M must not move L. Its conversion is the one it was received at.
 */
async function purchaseSizeCorrection(tx, shopId, product, stockLedger, payload, review) {
  const sellingUnit = stockLedger.sellingUnitId
    ? await tx.productSellingUnit.findFirst({ where: { id: stockLedger.sellingUnitId, shopId, productId: product.id } })
    : null;
  if (!sellingUnit) throw review("This older purchase does not record which size it added, so its quantity cannot be changed here. Correct the size in Stock counts.", 409, "PURCHASE_SIZE_UNCLEAR");
  const newQty = round2(Number(payload.sellingUnitQty ?? 0));
  const named = pickString(payload.sellingUnitCode);
  if (!(newQty > 0) || (named && named.toLowerCase() !== sellingUnit.unitCode.toLowerCase())) {
    throw review("This change does not say how many of which size were bought.", 409, "PURCHASE_SIZE_UNCLEAR");
  }
  const oldBase = round2(Number(stockLedger.changeBaseQty ?? 0));
  const recordedQty = Number(stockLedger.sellingUnitQty ?? 0);
  const conversion = recordedQty > 0 ? oldBase / recordedQty : Number(sellingUnit.conversionToBase);
  const oldQty = recordedQty > 0 ? recordedQty : round2(oldBase / conversion);
  return { sellingUnit, newQty, qtyDelta: round2(newQty - oldQty), newBase: round2(newQty * conversion) };
}

async function applyPurchaseBillLifecycle(shopId, event, user, context, { deleted = false } = {}) {
  const payload = purchaseBillLifecyclePayloadSchema.parse(getEventPayload(event));
  // Optional quantity correction (editing a purchase's quantity). We SET the ledger to the new
  // base qty and move product stock by the difference from the ledger's CURRENT value, so a
  // replay of this same event is idempotent (the second time, oldBase === newBase => delta 0).
  const newQuantity = !deleted && payload.quantity != null && Number.isFinite(Number(payload.quantity))
    ? Number(payload.quantity)
    : null;
  return serializableTransaction(async (tx) => {
    // Found inside the transaction: the link that proves the pair, the comparison and
    // the mutation must use one consistent snapshot, so simultaneous owner corrections
    // and supplier payments cannot overwrite each other based on stale values. The one
    // that loses is run again and then compared with what the other one saved.
    const { purchaseHistory: currentPurchaseHistory, stockLedger: currentStockLedger, provenAlias, review } = await findPurchaseLifecycleTarget(tx, shopId, payload, context);

    // The reply is saved as id mappings, so it repeats only ids proven to be these rows'.
    const localPurchaseHistoryId = provenAlias(payload.localPurchaseHistoryId) ? payload.localPurchaseHistoryId : currentPurchaseHistory.id;
    const localMovementId = provenAlias(payload.localMovementId) ? payload.localMovementId : currentStockLedger?.id ?? null;

    const history = await purchaseEditHistory(tx, currentPurchaseHistory);
    const { money, refusal } = deleted
      ? { money: DELETED_PURCHASE_MONEY }
      : await purchaseMoneyAfterEdit(tx, currentPurchaseHistory, payload, { history, review, supplierPaymentPending: context?.supplierPaymentPending });
    const fields = purchaseLifecycleFields(payload, currentPurchaseHistory, money);
    const purchaseHistoryData = purchaseHistoryUpdateData(fields);

    let stockLedgerData = stockLedgerPurchaseUpdateData(fields);
    let moveStock = null;
    if (newQuantity != null) {
      // The till sends a quantity only when the owner changed it.
      if (!currentStockLedger) throw review("This older purchase does not record which stock it added, so its quantity cannot be changed here. Correct the stock from Inventory.", 409, "PURCHASE_STOCK_LINK_UNCLEAR");
      const product = await tx.product.findFirst({ where: { id: currentStockLedger.productId, shopId, deletedAt: null } });
      if (product) {
        const enteredUnit = pickString(payload.enteredUnit, payload.unit) ?? product.baseUnit;
        const size = product.packagingMode === "per_pack"
          ? await purchaseSizeCorrection(tx, shopId, product, currentStockLedger, payload, review)
          : null;
        const newBase = size?.newBase ?? round2(toBaseQty(newQuantity, enteredUnit, product.baseUnit));
        const oldBase = round2(Number(currentStockLedger.changeBaseQty ?? 0));
        const delta = round2(newBase - oldBase);
        if (delta !== 0) {
          const location = await resolveOperationalLocation(
            shopId,
            currentStockLedger.locationId,
            tx,
            { allowInactive: true },
          );
          if (size) {
            const move = {
              shopId,
              location,
              product,
              quantityBase: Math.abs(delta),
              packs: new Map([[size.sellingUnit.id, { sellingUnit: size.sellingUnit, qty: Math.abs(size.qtyDelta) }]]),
            };
            // Some of the delivery may be sold already. The correction still says what
            // really arrived, so a shortfall shows as one rather than refusing it.
            moveStock = () => (delta > 0
              ? incrementLocationInventory(tx, move)
              : decrementLocationInventory(tx, { ...move, allowShortfall: true }));
          } else {
            const currentLocationStock = await getLocationQuantity(tx, shopId, location, product);
            moveStock = () => setLocationInventory(tx, {
              shopId,
              location,
              product,
              newStockBaseQty: round2(currentLocationStock + delta),
            });
          }
          // A ledger row describes stock immediately before and after this historical
          // purchase. Later sales must not change that history, so preserve
          // old + corrected movement = new instead of writing today's on-hand value.
          stockLedgerData = {
            ...stockLedgerData,
            changeBaseQty: newBase,
            newStockBaseQty: round2(Number(currentStockLedger.oldStockBaseQty ?? 0) + newBase),
            ...(size ? { sellingUnitQty: size.newQty } : {}),
          };
        }
      }
    }

    const historyChanged = currentPurchaseHistory
      ? !purchaseLifecycleDataMatches(currentPurchaseHistory, purchaseHistoryData)
      : false;
    const stockLedgerChanged = currentStockLedger
      ? !purchaseLifecycleDataMatches(currentStockLedger, stockLedgerData)
      : false;
    // An event that already made its change made it, whatever has happened to the purchase since.
    if ((!historyChanged && !stockLedgerChanged) || history.some((edit) => edit.eventId === getClientEventId(event))) {
      return {
        type: event.type,
        purchaseHistoryId: currentPurchaseHistory.id,
        stockLedgerId: currentStockLedger?.id ?? null,
        localPurchaseHistoryId,
        localMovementId,
        entity: toSyncJsonSafe(currentPurchaseHistory),
        purchaseHistory: toSyncJsonSafe(currentPurchaseHistory),
        stockLedger: toSyncJsonSafe(currentStockLedger),
        deleted,
        idempotentReplay: true,
        updatedAt: new Date().toISOString(),
      };
    }

    if (refusal) throw refusal;
    if (moveStock) await moveStock();

    const updatedPurchaseHistory = historyChanged
      ? await tx.purchaseHistory.update({ where: { id: currentPurchaseHistory.id }, data: purchaseHistoryData })
      : currentPurchaseHistory;
    const updatedStockLedger = stockLedgerChanged
      ? await tx.stockLedger.update({
          where: { id: currentStockLedger.id },
          data: stockLedgerData,
        })
      : currentStockLedger;

    const audit = await createAuditLog({
      shopId,
      userId: user?.userId ?? user?.id ?? null,
      deviceId: user?.deviceId ?? null,
      action: deleted ? "PURCHASE_BILL_DELETED" : "PURCHASE_BILL_UPDATED",
      entityType: "PurchaseHistory",
      entityId: updatedPurchaseHistory.id,
      before: {
        purchaseHistory: currentPurchaseHistory ? {
          id: currentPurchaseHistory.id,
          invoiceNumber: currentPurchaseHistory.invoiceNumber,
          supplierName: currentPurchaseHistory.supplierName,
          billAmount: currentPurchaseHistory.billAmount,
          purchasePaidAmount: currentPurchaseHistory.purchasePaidAmount,
          purchaseDueAmount: currentPurchaseHistory.purchaseDueAmount,
          purchasePaymentStatus: currentPurchaseHistory.purchasePaymentStatus,
        } : null,
        stockLedger: currentStockLedger ? {
          id: currentStockLedger.id,
          changeBaseQty: currentStockLedger.changeBaseQty,
          sellingUnitQty: currentStockLedger.sellingUnitQty,
          purchaseBillAmount: currentStockLedger.purchaseBillAmount,
          purchasePaidAmount: currentStockLedger.purchasePaidAmount,
          purchaseDueAmount: currentStockLedger.purchaseDueAmount,
        } : null,
      },
      after: {
        purchaseHistory: toSyncJsonSafe(updatedPurchaseHistory),
        stockLedger: toSyncJsonSafe(updatedStockLedger),
      },
      metadata: { deleted, reason: payload.reason ?? null, offlineSyncEventId: getClientEventId(event) },
      client: tx,
    });
    if (!audit) {
      throw new AppError(
        "Purchase bill action was not saved because its audit record could not be stored",
        503,
        "PURCHASE_BILL_AUDIT_WRITE_FAILED",
      );
    }

    return {
      type: event.type,
      purchaseHistoryId: updatedPurchaseHistory.id,
      stockLedgerId: updatedStockLedger?.id ?? null,
      localPurchaseHistoryId,
      localMovementId,
      entity: toSyncJsonSafe(updatedPurchaseHistory),
      purchaseHistory: toSyncJsonSafe(updatedPurchaseHistory),
      stockLedger: toSyncJsonSafe(updatedStockLedger),
      deleted,
      updatedAt: new Date().toISOString(),
    };
  });
}

function applyUpdatePurchaseBill(shopId, event, user, context) {
  return applyPurchaseBillLifecycle(shopId, event, user, context);
}

function applyDeletePurchaseBill(shopId, event, user, context) {
  return applyPurchaseBillLifecycle(shopId, event, user, context, { deleted: true });
}

/**
 * The one purchase a supplier payment was made for, found by id and never by
 * product, supplier, invoice, amount or date: a shop can hold two purchases
 * alike in all of those, and a guess pays the wrong one.
 */
async function resolveSupplierPaymentPurchase(shopId, payload, context) {
  const { purchaseOf, unknown, waiting } = await resolvePurchaseLocatorIds(db, shopId, purchaseReferences(payload).filter((ref) => ref !== payload.paymentId), context);
  const targets = new Set(purchaseOf.values());

  const review = (message, statusCode, code) => Object.assign(
    new AppError(`${message} Check the purchase bills, then record the payment again.`, statusCode, code),
    { serverSnapshot: { paymentId: payload.paymentId, purchaseHistoryIds: [...targets], unknownReferences: unknown } },
  );
  if (targets.size > 1) throw review("This payment names more than one purchase, so it is not clear which purchase was paid.", 409, "SUPPLIER_PAYMENT_PURCHASE_UNCLEAR");
  if (unknown.length > 0) throw review("This payment names a purchase that this shop does not have.", 404, "SUPPLIER_PAYMENT_PURCHASE_NOT_FOUND");
  if (waiting) throw new AppError("This payment depends on a purchase that has not synced yet", 425, "SYNC_DEPENDENCY_PENDING");
  if (targets.size === 0) throw review("This payment does not say which purchase it was made for.", 409, "SUPPLIER_PAYMENT_PURCHASE_UNCLEAR");
  return [...targets][0];
}

async function applyRecordSupplierPayment(shopId, event, user, context) {
  const payload = supplierPaymentPayloadSchema.parse(getEventPayload(event));
  const purchaseHistoryId = await resolveSupplierPaymentPurchase(shopId, payload, context);
  const result = await recordSupplierPayment(shopId, { ...payload, purchaseHistoryId }, user);
  return { type: event.type, ...toSyncJsonSafe(result) };
}

/**
 * The posting a reversal names, and the reversal this same event has already made of it.
 *
 * A reversal belongs to the payment's ledger row, not to the event that asked for it: its
 * key is `supplier-payment-reversal-of:<ledger row id>`, so the ledger's unique
 * (shopId, idempotencyKey) refuses a second one from any event. The event is kept in the
 * evidence, which is how a redelivery is told apart from another request. Releases before
 * December 2026 wrote `supplier-payment-reversal:<eventId>`; those rows keep their key.
 */
async function findSupplierPaymentToReverse(tx, shopId, paymentId, eventId) {
  const postings = await tx.financialLedger.findMany({
    where: { shopId, sourceType: "supplier_payment", OR: [{ id: paymentId }, { sourceId: paymentId }] },
    orderBy: { createdAt: "asc" },
  });
  const reversals = await tx.financialLedger.findMany({
    where: { shopId, sourceType: "supplier_payment_reversal", sourceId: { in: postings.map((row) => row.id) } },
    orderBy: { createdAt: "asc" },
  });
  const reversal = reversals.find((row) => row.idempotencyKey === `supplier-payment-reversal:${eventId}`
    || safeJsonParse(row.evidenceJson)?.offlineSyncEventId === eventId);
  if (reversal) return { original: postings.find((row) => row.id === reversal.sourceId), reversal };

  const exact = postings.find((row) => row.id === paymentId);
  const named = exact ? [exact] : postings;
  if (named.length === 0 || named.some((row) => row.amountPaise <= 0n)) throw new AppError("Supplier payment not found", 404);
  if (named.every((row) => reversals.some((made) => made.sourceId === row.id))) {
    throw new AppError("Supplier payment is already reversed", 409, "PAYMENT_ALREADY_REVERSED");
  }
  // An older release posted this payment twice. Which row is real is a person's decision.
  if (named.length > 1) {
    throw Object.assign(
      new AppError("Not reversed: this was recorded more than once, so it is not clear which entry to undo. Check the bill before trying again.", 409, "SUPPLIER_PAYMENT_DUPLICATED"),
      { serverSnapshot: { paymentId, ledgerEntryIds: named.map((row) => row.id), purchaseHistoryIds: [...new Set(named.map((row) => row.purchaseBillId))] } },
    );
  }
  return { original: named[0], reversal: null };
}

async function applyReverseSupplierPayment(shopId, event, user) {
  const payload = reverseSupplierPaymentPayloadSchema.parse(getEventPayload(event));
  const eventId = getClientEventId(event);

  // Everything is read inside the transaction, so the one that loses a race is run again
  // on what the other one saved. The purchase is written before the ledger, as
  // recordSupplierPayment does: the other way round, the two wait for each other.
  const reverse = () => serializableTransaction(async (tx) => {
    const { original, reversal: existing } = await findSupplierPaymentToReverse(tx, shopId, payload.paymentId, eventId);
    if (existing) return { type: event.type, paymentId: original.sourceId, originalLedgerEntryId: original.id, reversalLedgerEntryId: existing.id, purchaseHistoryId: existing.purchaseBillId, idempotentReplay: true };
    const purchase = await tx.purchaseHistory.findFirst({ where: { id: original.purchaseBillId, shopId } });
    if (!purchase) throw new AppError("Purchase bill not found for supplier payment", 404);
    const amount = Number(original.amountPaise) / 100;
    const paid = round2(Math.max(0, Number(purchase.purchasePaidAmount ?? 0) - amount));
    const due = round2(Math.max(0, Number(purchase.billAmount ?? 0) - paid));
    const updated = await tx.purchaseHistory.update({
      where: { id: purchase.id },
      data: {
        purchasePaidAmount: paid,
        purchaseDueAmount: due,
        ...moneyShadows({ purchasePaidAmount: paid, purchaseDueAmount: due }),
        purchasePaymentStatus: purchase.purchasePaymentStatus === "deleted" ? "deleted" : paid > 0 ? "partial" : "due",
      },
    });
    await copyPurchaseMoneyToMovement(tx, updated);
    const [reversal] = await postFinancialLedgerRows(tx, [{
        shopId,
        supplierId: original.supplierId,
        purchaseBillId: purchase.id,
        sourceType: "supplier_payment_reversal",
        sourceId: original.id,
        entryType: "supplier_payment",
        direction: "credit",
        amountPaise: -original.amountPaise,
        paymentMode: original.paymentMode,
        businessDate: new Date(),
        idempotencyKey: `supplier-payment-reversal-of:${original.id}`,
        evidenceJson: JSON.stringify({
          version: 1,
          capturedAt: new Date().toISOString(),
          sourceType: "supplier_payment_reversal",
          sourceId: original.id,
          purchaseBillId: purchase.id,
          supplierId: original.supplierId,
          entryType: "supplier_payment",
          amountPaise: String(-original.amountPaise),
          paymentMode: original.paymentMode,
          offlineSyncEventId: eventId,
        }),
    }]);
    const audit = await createAuditLog({
      shopId,
      userId: user?.userId ?? user?.id ?? null,
      deviceId: user?.deviceId ?? null,
      action: "SUPPLIER_PAYMENT_REVERSED",
      entityType: "FinancialLedger",
      entityId: reversal.id,
      before: { paid: purchase.purchasePaidAmount, due: purchase.purchaseDueAmount },
      after: { paid, due },
      metadata: { paymentId: original.sourceId, originalLedgerEntryId: original.id, amount, reason: payload.reason },
      client: tx,
    });
    if (!audit) {
      throw new AppError(
        "Supplier payment reversal was not saved because its audit record could not be stored",
        503,
        "SUPPLIER_PAYMENT_REVERSAL_AUDIT_WRITE_FAILED",
      );
    }
    return { type: event.type, paymentId: original.sourceId, originalLedgerEntryId: original.id, reversalLedgerEntryId: reversal.id, purchaseHistoryId: purchase.id, amountPaid: -amount, purchaseHistory: toSyncJsonSafe(updated) };
  });

  try {
    return await reverse();
  } catch (error) {
    // The payment's reversal was posted by a writer this transaction could not see. It can
    // now, so running again answers with a replay or a refusal.
    if (!isUniqueConstraintError(error)) throw error;
    return reverse();
  }
}

// Same stable-identity contract as ADJUST_STOCK/STOCK_PURCHASE, for a manual STOCK_SALE
// (offline stock-out not tied to a bill). A replay must not decrement stock twice.
function getStockSaleIdentity(event, payload) {
  const eventId = getClientEventId(event);
  const idempotencyKey = pickString(
    payload?.idempotencyKey,
    payload?.idempotency_key,
    payload?.clientMovementId,
    payload?.client_movement_id,
    payload?.movementId,
    payload?.localMovementId,
    payload?.local_movement_id,
    event?.idempotencyKey,
    event?.idempotency_key
  ) ?? (eventId ? `stock-sale:${eventId}` : null);
  const clientMovementId = pickString(
    payload?.clientMovementId,
    payload?.client_movement_id,
    payload?.movementId,
    payload?.localMovementId,
    payload?.local_movement_id
  ) ?? idempotencyKey;
  const sourceDeviceId = pickString(
    payload?.sourceDeviceId,
    payload?.source_device_id,
    event?.deviceId,
    event?.device_id
  );
  return { idempotencyKey, clientMovementId, sourceDeviceId };
}

async function applyStockSale(shopId, event, user, context) {
  const rawPayload = getEventPayload(event);
  const payload = stockSalePayloadSchema.parse(rawPayload);
  payload.productId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.PRODUCT, payload.serverProductId ?? payload.productId ?? payload.localProductId, context);
  if (!payload.productId) throw new AppError("productId required for STOCK_SALE sync event", 400);
  const { idempotencyKey, clientMovementId, sourceDeviceId: payloadDeviceId } = getStockSaleIdentity(event, rawPayload);
  const sourceDeviceId = payloadDeviceId ?? user?.deviceId ?? null;

  const buildReplay = (existing) => ({
    type: event.type,
    movementId: existing.id,
    localMovementId: payload.movementId ?? payload.localMovementId ?? payload.localId ?? null,
    productId: existing.productId,
    qtyRemoved: round2(Math.abs(existing.changeBaseQty)),
    oldStock: existing.oldStockBaseQty,
    newStock: existing.newStockBaseQty,
    idempotentReplay: true,
  });

  try {
    return await db.$transaction(async (tx) => {
      if (idempotencyKey) {
        const existing = await tx.stockLedger.findFirst({ where: { shopId, idempotencyKey } });
        if (existing) return buildReplay(existing);
      }

      const product = await tx.product.findFirst({ where: { id: payload.productId, shopId, deletedAt: null } });
      if (!product) throw new AppError("Product not found", 404);
      const location = await resolveOperationalLocation(
        shopId,
        payload.locationId ?? payload.location_id ?? null,
        tx,
      );
      // A manual stock-out counted in one packaging moves that pack's own count;
      // a per_pack product cannot accept a base-unit movement it cannot attribute.
      const pack = await resolveSyncPackMovement(tx, shopId, product.id, payload);
      const qtyInBase = pack
        ? round2(pack.quantity * Number(pack.sellingUnit.conversionToBase))
        : toBaseQty(payload.quantity, payload.enteredUnit, product.baseUnit);
      const stock = await decrementLocationInventory(tx, {
        shopId,
        location,
        product,
        quantityBase: qtyInBase,
        // Offline sales must remain mergeable. A branch shortfall is recorded and
        // surfaced for reconciliation instead of silently consuming another branch.
        allowShortfall: true,
        packs: pack ? new Map([[pack.sellingUnitId, { sellingUnit: pack.sellingUnit, qty: pack.quantity }]]) : null,
      });
      const lotAllocations = await consumeInventoryLotsForMovement(tx, {
        shopId,
        locationId: location.id,
        product,
        quantityBaseQty: qtyInBase,
      });
      const ledger = await tx.stockLedger.create({
        data: {
          shopId,
          locationId: location.id,
          productId: product.id,
          productName: product.name,
          ...stockLedgerProvenance(user),
          action: "sale",
          changeBaseQty: -qtyInBase,
          oldStockBaseQty: stock.oldStock,
          newStockBaseQty: stock.newStock,
          sellingUnitId: pack?.sellingUnitId ?? null,
          sellingUnitQty: pack ? pack.quantity : null,
          idempotencyKey,
          clientMovementId,
          sourceDeviceId,
          sourceType: "manual_sale",
          sourceId: product.id,
          note: stock.shortfallBaseQty > 0
            ? `${payload.note ?? "Offline manual stock sale"} | ${location.name} stock negative by ${stock.shortfallBaseQty} ${product.baseUnit}; reconcile inventory`
            : payload.note ?? "Offline manual stock sale",
        },
      });
      const audit = await createAuditLog({
        shopId,
        userId: user?.userId ?? user?.id ?? null,
        deviceId: sourceDeviceId,
        action: "STOCK_SALE_RECORDED",
        entityType: "Product",
        entityId: product.id,
        before: { stockBaseQty: stock.oldStock },
        after: { stockBaseQty: stock.newStock },
        metadata: {
          stockLedgerId: ledger.id,
          locationId: location.id,
          productName: product.name,
          quantity: payload.quantity,
          enteredUnit: payload.enteredUnit,
          qtyRemoved: qtyInBase,
          shortfallBaseQty: stock.shortfallBaseQty,
          idempotencyKey,
          offlineSyncEventId: getClientEventId(event),
          lotAllocations,
        },
        client: tx,
      });
      if (!audit) {
        throw new AppError(
          "Stock sale was not saved because its audit record could not be stored",
          503,
          "STOCK_SALE_AUDIT_WRITE_FAILED",
        );
      }
      return {
        type: event.type,
        movementId: ledger.id,
        localMovementId: payload.movementId ?? payload.localMovementId ?? payload.localId ?? null,
        productId: product.id,
        qtyRemoved: qtyInBase,
        oldStock: stock.oldStock,
        newStock: stock.newStock,
        locationId: location.id,
      };
    });
  } catch (error) {
    if (error?.code === "P2002" && idempotencyKey) {
      const existing = await db.stockLedger.findFirst({ where: { shopId, idempotencyKey } });
      if (existing) return buildReplay(existing);
    }
    throw error;
  }
}

async function applyCreateSupplier(shopId, event, user) {
  const payload = createSupplierPayloadSchema.parse(getEventPayload(event));
  const supplierBody = payload.supplier ?? stripKnownSyncPayloadKeys(payload);
  const parsed = createSupplierSchema.parse(supplierBody);
  const supplier = await createSupplier(shopId, parsed, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    supplierId: supplier.id,
    localSupplierId: payload.localSupplierId ?? supplierBody.localId ?? null,
    updatedAt: supplier.updatedAt,
  };
}

async function applyUpdateSupplier(shopId, event, user, context) {
  const payload = updateSupplierPayloadSchema.parse(getEventPayload(event));
  const supplierId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.SUPPLIER, payload.serverSupplierId ?? payload.supplierId ?? payload.localSupplierId ?? payload.id, context);
  if (!supplierId) throw new AppError("supplierId required for UPDATE_SUPPLIER sync event", 400);
  // Client nests edited fields under `payload.supplier` (see CREATE_SUPPLIER). Reading only
  // `payload.changes`/stripped top-level meant edits parsed to {} and never persisted.
  const changes = updateSupplierSchema.parse(payload.changes ?? payload.supplier ?? stripKnownSyncPayloadKeys(payload));
  const supplier = await updateSupplier(shopId, supplierId, changes, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    supplierId: supplier.id,
    updatedAt: supplier.updatedAt,
  };
}

async function applyDeleteSupplier(shopId, event, user, context) {
  const payload = supplierLifecyclePayloadSchema.parse(getEventPayload(event));
  const supplierId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.SUPPLIER, payload.serverSupplierId ?? payload.supplierId ?? payload.localSupplierId ?? payload.id, context);
  if (!supplierId) throw new AppError("supplierId required for DELETE_SUPPLIER sync event", 400);
  const supplier = await softDeleteSupplier(shopId, supplierId, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    supplierId: supplier.id,
    deletedAt: supplier.deletedAt,
  };
}

async function applyRestoreSupplier(shopId, event, user, context) {
  const payload = supplierLifecyclePayloadSchema.parse(getEventPayload(event));
  const supplierId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.SUPPLIER, payload.serverSupplierId ?? payload.supplierId ?? payload.localSupplierId ?? payload.id, context);
  if (!supplierId) throw new AppError("supplierId required for RESTORE_SUPPLIER sync event", 400);
  const supplier = await restoreSupplier(shopId, supplierId, {
    userId: user?.userId ?? user?.id ?? null,
    deviceId: user?.deviceId ?? null,
    syncEventId: getClientEventId(event),
  });
  return {
    type: event.type,
    supplierId: supplier.id,
    updatedAt: supplier.updatedAt,
  };
}

async function validateBillProductExpectations(shopId, items) {
  const expectedItems = items.filter((item) => item.productId && item.expectedProductUpdatedAt);
  if (expectedItems.length === 0) return;

  const productIds = expectedItems.map((item) => item.productId);
  const products = await db.product.findMany({
    where: { shopId, id: { in: productIds }, deletedAt: null },
    select: { id: true, name: true, updatedAt: true },
  });
  const productMap = Object.fromEntries(products.map((product) => [product.id, product]));

  for (const item of expectedItems) {
    const product = productMap[item.productId];
    if (!product) {
      throw new AppError(`Product deleted or mismatched on server: ${item.productId}`, 409);
    }

    if (product.updatedAt.toISOString() !== item.expectedProductUpdatedAt) {
      throw new AppError(`Product changed on server before sync: ${product.name}`, 409);
    }
  }
}

/**
 * Who may end an event.
 *
 * Every claim raises `attempts`, so the row, the status it was claimed in and that number name
 * one attempt. An attempt may be slow rather than dead: after two minutes another one takes the
 * event over, and the first comes back later. `endSyncEvent` lets only the one that still holds
 * the event end it.
 *
 * Takes an event over as it was read. Null when it has changed since, so of two that try, one
 * gets it.
 */
async function takeOverSyncEvent({ id, status, attempts, updatedAt }, data = {}) {
  const held = { id, status: data.status ?? status, attempts: attempts + 1 };
  const { count } = await db.offlineSyncEvent.updateMany({
    where: { id, status, attempts, updatedAt },
    data: { ...data, attempts: held.attempts },
  });
  return count === 1 ? held : null;
}

/**
 * Ends an event, together with the writes that belong to its end: its review, or the ids it
 * mapped. All of it is saved or none. Returns what those writes saved, or null when the event is
 * no longer this attempt's.
 *
 * The condition is part of the UPDATE. When another attempt has the row locked, PostgreSQL waits
 * and then checks it again. Reading the row first would leave a gap.
 *
 * An array and not a callback, because Prisma 5.14 does not report a failed COMMIT for a callback.
 * An event whose end was not saved stays as it was, and can be taken over.
 */
async function endSyncEvent(held, data, alongside = []) {
  const end = db.offlineSyncEvent.update({ where: held, data });
  try {
    if (alongside.length === 0) {
      await end;
      return [];
    }
    const [, ...saved] = await db.$transaction([end, ...alongside]);
    return saved;
  } catch (error) {
    // No row fits: "Record to update not found".
    if (error?.code === "P2025") return null;
    throw error;
  }
}

async function claimSyncEventForProcessing(shopId, eventId, type, event, deviceId) {
  const requestJson = JSON.stringify(event);
  try {
    const { id, status, attempts } = await db.offlineSyncEvent.create({
      data: {
        shopId,
        eventId,
        type,
        status: SYNC_EVENT_STATUSES.PROCESSING,
        attempts: 1,
        requestJson,
      },
    });
    return { held: { id, status, attempts } };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
  }

  const existing = await db.offlineSyncEvent.findUnique({
    where: { shopId_eventId: { shopId, eventId } },
  });

  if (!existing) return { inProgress: true };

  // Before any answer: the id alone does not make it the same event.
  const comparison = await compareWithFirstSyncEvent(shopId, existing, event, deviceId);
  if (comparison.outcome === SYNC_EVENT_COMPARISON.CHANGED) return { changed: true, existing, comparison };

  if (existing.status === SYNC_EVENT_STATUSES.SYNCED) {
    return { duplicate: true, existing, comparison };
  }
  if (existing.status === SYNC_EVENT_STATUSES.CONFLICT) {
    return { conflict: true, existing, comparison };
  }

  const isProcessing = existing.status === SYNC_EVENT_STATUSES.PROCESSING;
  const isStaleProcessing = isProcessing && isStaleSyncProcessing(existing.updatedAt);
  const canRetry = existing.status === SYNC_EVENT_STATUSES.FAILED || isStaleProcessing;
  if (!canRetry) return { inProgress: true, existing };

  // Once a repeat has been compared with the first request, that request stays the evidence.
  // Where it was not, the row describes what is processed now.
  const keepsFirstRequest = [SYNC_EVENT_COMPARISON.SAME, SYNC_EVENT_COMPARISON.ID_NOT_KNOWN].includes(comparison.outcome);
  const held = await takeOverSyncEvent(existing, {
    status: SYNC_EVENT_STATUSES.PROCESSING,
    ...(keepsFirstRequest ? {} : { requestJson }),
    error: null,
  });

  if (!held) return { inProgress: true, existing };
  return { held, existing, comparison };
}

function isUniqueConstraintError(error) {
  return error?.code === "P2002";
}

function isStaleSyncProcessing(updatedAt) {
  const updatedMs = updatedAt instanceof Date ? updatedAt.getTime() : new Date(updatedAt).getTime();
  if (!Number.isFinite(updatedMs)) return true;
  return Date.now() - updatedMs > SYNC_PROCESSING_STALE_MS;
}

function createPushContext(shopId, user) {
  return {
    shopId,
    user,
    // The ids that are saved, for the rest of this push and for the till.
    mappings: new Map(),
    // The ids of records that this push should have saved and did not. See `holdBackIdsOf`.
    heldBack: new Set(),
    // One owner-PIN proof per distinct PIN in this push. See assertOwnerPermission.
    ownerPinProofs: new Map(),
  };
}

function mappingKey(entityType, localId) {
  return `${entityType}:${String(localId)}`;
}

function rememberMappingInContext(context, entityType, localId, serverId) {
  if (!context || !localId || !serverId) return;
  context.mappings.set(mappingKey(entityType, localId), {
    entityType,
    localId: String(localId),
    serverId: String(serverId),
  });
  context.heldBack.delete(mappingKey(entityType, localId));
}

const isHeldBack = (context, entityType, localId) => Boolean(context?.heldBack.has(mappingKey(entityType, localId)));

/** The records each of these events makes, by the field its result names them in. */
const RECORDS_MADE_BY = {
  CREATE_BILL: { billId: SYNC_ENTITY_TYPES.BILL },
  CREATE_EXCHANGE: { billId: SYNC_ENTITY_TYPES.BILL, replacement: SYNC_ENTITY_TYPES.BILL },
  SALE_RETURN: { billId: SYNC_ENTITY_TYPES.BILL },
  CREATE_PRODUCT: { productId: SYNC_ENTITY_TYPES.PRODUCT },
  CREATE_CUSTOMER: { customerId: SYNC_ENTITY_TYPES.CUSTOMER },
  CREATE_SUPPLIER: { supplierId: SYNC_ENTITY_TYPES.SUPPLIER },
  CREATE_EXPENSE: { expenseId: SYNC_ENTITY_TYPES.EXPENSE },
  UDHAR_PAYMENT: { ledgerEntryId: SYNC_ENTITY_TYPES.LEDGER_ENTRY },
  CREATE_LEDGER_ADJUSTMENT: { ledgerEntryId: SYNC_ENTITY_TYPES.LEDGER_ENTRY },
  STOCK_PURCHASE: { purchaseHistoryId: SYNC_ENTITY_TYPES.PURCHASE_HISTORY, stockLedgerId: SYNC_ENTITY_TYPES.STOCK_LEDGER },
};

/**
 * An event that was to make a record did not. Later events of this push that name the record
 * wait for it. Another till may have one under the same id, and that is not the one they mean.
 */
function holdBackIdsOf(context, event) {
  const made = RECORDS_MADE_BY[event?.type];
  if (!made) return;
  const notSaved = Object.fromEntries(Object.keys(made).map((field) => [field, field === "replacement" ? { billId: "not saved" } : "not saved"]));
  for (const { entityType, localId } of mappingsFromResult(event, notSaved)) context.heldBack.add(mappingKey(entityType, localId));
  if (event.entity_id) for (const entityType of Object.values(made)) context.heldBack.add(mappingKey(entityType, event.entity_id));
}

function exportContextMappings(context) {
  const grouped = { products: {}, customers: {}, bills: {}, suppliers: {}, expenses: {}, ledgerEntries: {} };
  grouped.purchaseHistory = {};
  grouped.stockLedger = {};
  for (const mapping of context?.mappings?.values?.() ?? []) {
    if (isHeldBack(context, mapping.entityType, mapping.localId)) continue;
    const bucket = mapping.entityType === SYNC_ENTITY_TYPES.PRODUCT
      ? grouped.products
      : mapping.entityType === SYNC_ENTITY_TYPES.CUSTOMER
        ? grouped.customers
        : mapping.entityType === SYNC_ENTITY_TYPES.BILL
          ? grouped.bills
          : mapping.entityType === SYNC_ENTITY_TYPES.SUPPLIER
            ? grouped.suppliers
            : mapping.entityType === SYNC_ENTITY_TYPES.EXPENSE
              ? grouped.expenses
            : mapping.entityType === SYNC_ENTITY_TYPES.LEDGER_ENTRY
              ? grouped.ledgerEntries
              : mapping.entityType === SYNC_ENTITY_TYPES.PURCHASE_HISTORY
                ? grouped.purchaseHistory
                : mapping.entityType === SYNC_ENTITY_TYPES.STOCK_LEDGER
                  ? grouped.stockLedger
                  : null;
    if (bucket) bucket[mapping.localId] = mapping.serverId;
  }
  return grouped;
}

function mappingsFromResult(event, result) {
  const payload = getEventPayload(event);
  const mappings = [];

  // An exchange makes two receipts: the return, below, and the sale that replaces it.
  if (event.type === SYNC_EVENT_TYPES.CREATE_EXCHANGE && result?.replacement) {
    const localId = result.replacement.localBillId ?? payload.replacement?.localBillId;
    if (localId) mappings.push({ entityType: SYNC_ENTITY_TYPES.BILL, localId, serverId: result.replacement.billId });
  }

  if (result?.productId) {
    const localProductId = result.localProductId ?? payload.localProductId ?? payload.product?.localId ?? payload.localId;
    if (localProductId) mappings.push({ entityType: SYNC_ENTITY_TYPES.PRODUCT, localId: localProductId, serverId: result.productId });
  }
  if (result?.customerId) {
    const localCustomerId = result.localCustomerId ?? payload.localCustomerId ?? payload.customer?.localId ?? payload.localId;
    if (localCustomerId) mappings.push({ entityType: SYNC_ENTITY_TYPES.CUSTOMER, localId: localCustomerId, serverId: result.customerId });
  }
  if (result?.billId) {
    const localBillId = result.localBillId ?? payload.localBillId ?? payload.bill?.localId ?? payload.localId;
    if (localBillId) mappings.push({ entityType: SYNC_ENTITY_TYPES.BILL, localId: localBillId, serverId: result.billId });
  }
  if (result?.supplierId) {
    const localSupplierId = result.localSupplierId ?? payload.localSupplierId ?? payload.supplier?.localId ?? payload.localId;
    if (localSupplierId) mappings.push({ entityType: SYNC_ENTITY_TYPES.SUPPLIER, localId: localSupplierId, serverId: result.supplierId });
  }
  if (result?.expenseId) {
    const localExpenseId = result.localExpenseId ?? payload.localExpenseId ?? payload.expense?.clientExpenseId ?? payload.localId;
    if (localExpenseId) mappings.push({ entityType: SYNC_ENTITY_TYPES.EXPENSE, localId: localExpenseId, serverId: result.expenseId });
  }
  if (result?.ledgerEntryId) {
    const payment = payload?.payment && typeof payload.payment === "object" && !Array.isArray(payload.payment)
      ? payload.payment
      : {};
    const localLedgerEntryIds = [
      result.localLedgerEntryId,
      result.local_ledger_entry_id,
      payload.localLedgerEntryId,
      payload.local_ledger_entry_id,
      payload.ledgerEntryId,
      payload.ledger_entry_id,
      payload.clientLedgerId,
      payload.client_ledger_id,
      payment.localLedgerEntryId,
      payment.local_ledger_entry_id,
      payment.ledgerEntryId,
      payment.ledger_entry_id,
      payment.clientLedgerId,
      payment.client_ledger_id,
      payload.paymentId,
      payload.payment_id,
      payload.localPaymentId,
      payload.local_payment_id,
      payload.clientPaymentId,
      payload.client_payment_id,
      payment.paymentId,
      payment.payment_id,
      payment.localPaymentId,
      payment.local_payment_id,
      payment.clientPaymentId,
      payment.client_payment_id,
      event.entity_id,
      payload.localId,
      payload.local_id,
    ].filter((value) => typeof value === "string" && value.trim().length > 0);
    for (const localLedgerEntryId of [...new Set(localLedgerEntryIds)]) {
      mappings.push({ entityType: SYNC_ENTITY_TYPES.LEDGER_ENTRY, localId: localLedgerEntryId, serverId: result.ledgerEntryId });
    }
  }
  if (result?.purchaseHistoryId) {
    const localPurchaseHistoryId = result.localPurchaseHistoryId ?? payload.localPurchaseHistoryId ?? payload.purchaseHistoryId ?? payload.purchaseBillId ?? payload.localId;
    if (localPurchaseHistoryId) mappings.push({ entityType: SYNC_ENTITY_TYPES.PURCHASE_HISTORY, localId: localPurchaseHistoryId, serverId: result.purchaseHistoryId });
  }
  if (result?.stockLedgerId) {
    const localMovementId = result.localMovementId ?? payload.localMovementId ?? payload.movementId ?? payload.inventoryMovementId ?? payload.localId;
    if (localMovementId) mappings.push({ entityType: SYNC_ENTITY_TYPES.STOCK_LEDGER, localId: localMovementId, serverId: result.stockLedgerId });
  }

  return mappings;
}

/**
 * Saves what an event's ids mean, and only then lets the rest of the push and the till have them.
 *
 * What an id means is read first. A row that says the same is left as it is, and one that says
 * something else is not simply overwritten: see `planIdName`. `save` gets the writes, not yet
 * sent, so that they go in one round-trip with the event's end and all of it is saved or none.
 * It returns what the writes saved, or null when nothing was. When another till saves the same
 * id in between, the unique key refuses this one, and it is read and saved once more.
 *
 * @param {boolean} [options.savedBefore] - the event ended earlier, so its records may be gone
 */
async function rememberMappingsFromResult(shopId, event, result, context, save, { savedBefore = false } = {}) {
  const deviceId = context?.user?.deviceId ?? null;
  for (let tries = 1; ; tries += 1) {
    const plans = await planMappings(db, shopId, event, result, deviceId, savedBefore);
    const writing = plans.filter((plan) => plan.create || plan.change);
    let saved;
    try {
      saved = await save(writing.map((plan) => writeMapping(db, shopId, event, plan, deviceId)));
    } catch (error) {
      if (isUniqueConstraintError(error) && tries < 3) continue;
      throw error;
    }
    if (!saved) return null;
    await rememberMappings(shopId, event, { plans, writing, saved }, context);
    return saved;
  }
}

/**
 * The same inside a transaction that makes the records as well, for `rememberMappings` once it
 * has committed. When another till saves the same id in between, the transaction fails as a
 * whole and the till sends the event again.
 */
async function saveMappings(tx, shopId, event, result, context) {
  const deviceId = context?.user?.deviceId ?? null;
  const plans = await planMappings(tx, shopId, event, result, deviceId);
  const writing = plans.filter((plan) => plan.create || plan.change);
  const saved = [];
  for (const plan of writing) saved.push(await writeMapping(tx, shopId, event, plan, deviceId));
  return { plans, writing, saved };
}

/** Lets the rest of the push and the till have the ids that are saved now. */
async function rememberMappings(shopId, event, { plans, writing, saved }, context) {
  for (const plan of plans) {
    // Another request changed the row after it was read. What that one wrote stands.
    const overtaken = saved[writing.indexOf(plan)]?.count === 0;
    if (plan.unclear || overtaken) context?.heldBack.add(mappingKey(plan.entityType, plan.localId));
    else if (plan.means) rememberMappingInContext(context, plan.entityType, plan.localId, plan.serverId);
    if (plan.clash && !overtaken) await auditIdClash(shopId, event, plan, context);
  }
}

/** One plan for each id of an event: what to write for it, and whether it then means its record. */
async function planMappings(client, shopId, event, result, deviceId, savedBefore = false) {
  const mappings = mappingsFromResult(event, result).map((mapping) => ({ ...mapping, localId: String(mapping.localId), serverId: String(mapping.serverId) }));
  const names = await readIdNames(client, {
    shopId,
    deviceId,
    entityTypes: [...new Set(mappings.map((mapping) => mapping.entityType))],
    localIds: mappings.map((mapping) => mapping.localId),
  });
  const plans = [];
  for (const { entityType, localId, serverId } of mappings) {
    const isThere = (id) => entityExists(shopId, entityType, id, { client });
    const plan = await planIdName(names(entityType, localId), { entityType, localId, serverId }, deviceId, isThere);
    // A restore of an older backup can take the record away and leave the event.
    const isGone = savedBefore && plan.means && plan.create && !await entityExists(shopId, entityType, serverId, { client, evenDeleted: true });
    plans.push({ entityType, localId, serverId, ...(isGone ? { means: false } : plan) });
  }
  return plans;
}

/** The write itself, not sent until it is awaited. */
function writeMapping(client, shopId, event, { create, change }, deviceId) {
  const evidence = { sourceEventId: getClientEventId(event) || null, deviceId };
  if (create) return client.syncIdMapping.create({ data: { shopId, ...create, ...evidence } });
  return client.syncIdMapping.updateMany({ where: { id: change.row.id, serverId: change.row.serverId }, data: { serverId: change.serverId, ...evidence } });
}

function auditIdClash(shopId, event, { entityType, localId, serverId, clash, first, unclear = false }, context) {
  return createAuditLog({
    shopId,
    userId: context?.user?.userId ?? null,
    deviceId: context?.user?.deviceId ?? null,
    module: AUDIT_MODULES.SYNC,
    action: clash,
    entityType: "SyncIdMapping",
    entityId: serverId,
    metadata: { eventId: getClientEventId(event), entityType, localId, firstServerId: first, unclear },
  });
}

/**
 * What ids mean to the till that sends this push. An id held back means nothing yet, unless this
 * till has saved a record under it before.
 */
async function readNamesInPush(client, shopId, context, entityTypes, localIds) {
  const names = await readIdNames(client, { shopId, deviceId: context?.user?.deviceId ?? null, entityTypes, localIds });
  return (entityType, localId) => {
    const name = names(entityType, localId);
    return isHeldBack(context, entityType, localId) && !name.isMine ? { ...name, serverId: null } : name;
  };
}

async function resolveBillBodyReferences(shopId, billBody, context) {
  const resolved = structuredCloneSafe(billBody);
  const customerRef = resolved.serverCustomerId ?? resolved.customerId ?? resolved.localCustomerId;
  if (customerRef) {
    resolved.customerId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.CUSTOMER, customerRef, context, { required: true });
  }

  resolved.items = await Promise.all((resolved.items ?? []).map(async (item) => {
    const copy = { ...item };
    const productRef = copy.serverProductId ?? copy.productId ?? copy.localProductId ?? copy.productLocalId;
    if (productRef) {
      copy.productId = await resolveEntityReference(shopId, SYNC_ENTITY_TYPES.PRODUCT, productRef, context, { required: true });
    }
    delete copy.serverProductId;
    delete copy.localProductId;
    delete copy.productLocalId;
    return copy;
  }));

  delete resolved.serverCustomerId;
  delete resolved.localCustomerId;
  return resolved;
}

async function resolveEntityReference(shopId, entityType, rawId, context, { required = false } = {}) {
  if (!rawId) return rawId;
  const id = String(rawId);

  const isWaitedFor = isHeldBack(context, entityType, id);
  const cached = context?.mappings?.get(mappingKey(entityType, id));
  if (cached?.serverId && !isWaitedFor) return cached.serverId;

  const exists = await entityExists(shopId, entityType, id);
  if (exists) return id;

  const name = (await readNamesInPush(db, shopId, context, [entityType], [id]))(entityType, id);
  if (name.serverId) {
    rememberMappingInContext(context, entityType, id, name.serverId);
    return name.serverId;
  }

  if (isWaitedFor || name.unclear || looksLikeClientLocalId(id)) {
    const err = new AppError(`Server id not available yet for local ${entityType} id: ${id}`, 425);
    err.code = "SYNC_DEPENDENCY_PENDING";
    throw err;
  }

  return id;
}

async function entityExists(shopId, entityType, id, { client = db, evenDeleted = false } = {}) {
  const notDeleted = evenDeleted ? {} : { deletedAt: null };
  if (entityType === SYNC_ENTITY_TYPES.PRODUCT) {
    return Boolean(await client.product.findFirst({ where: { shopId, id, ...notDeleted }, select: { id: true } }));
  }
  if (entityType === SYNC_ENTITY_TYPES.CUSTOMER) {
    return Boolean(await client.customer.findFirst({ where: { shopId, id, ...notDeleted }, select: { id: true } }));
  }
  if (entityType === SYNC_ENTITY_TYPES.BILL) {
    return Boolean(await client.bill.findFirst({ where: { shopId, id }, select: { id: true } }));
  }
  if (entityType === SYNC_ENTITY_TYPES.SUPPLIER) {
    return Boolean(await client.supplier.findFirst({ where: { shopId, id, ...notDeleted }, select: { id: true } }));
  }
  if (entityType === SYNC_ENTITY_TYPES.EXPENSE) {
    return Boolean(await client.expense.findFirst({ where: { shopId, id, ...notDeleted }, select: { id: true } }));
  }
  if (entityType === SYNC_ENTITY_TYPES.LEDGER_ENTRY) {
    return Boolean(await client.udharLedger.findFirst({ where: { shopId, id }, select: { id: true } }));
  }
  if (entityType === SYNC_ENTITY_TYPES.PURCHASE_HISTORY) {
    return Boolean(await client.purchaseHistory.findFirst({ where: { shopId, id }, select: { id: true } }));
  }
  if (entityType === SYNC_ENTITY_TYPES.STOCK_LEDGER) {
    return Boolean(await client.stockLedger.findFirst({ where: { shopId, id }, select: { id: true } }));
  }
  return false;
}

export function looksLikeClientLocalId(id) {
  const normalized = String(id).toLowerCase();
  return normalized.startsWith("local")
    || normalized.startsWith("tmp")
    || normalized.startsWith("temp")
    || normalized.startsWith("offline")
    || normalized.startsWith("client")
    || normalized.startsWith("customer_")
    || normalized.startsWith("product_")
    || normalized.startsWith("bill_")
    || normalized.startsWith("payment_")
    || normalized.startsWith("ledger_")
    || normalized.startsWith("stock_")
    || normalized.startsWith("supplier_")
    || normalized.startsWith("device_")
    || normalized.startsWith("audit_")
    || normalized.includes("indexeddb")
    || normalized.includes("pending");
}

function getCreateBillIdentity(event, payload, billBody) {
  const clientBillId = pickString(
    payload?.clientBillId,
    payload?.client_bill_id,
    billBody?.clientBillId,
    billBody?.client_bill_id,
    payload?.localBillId,
    payload?.local_bill_id,
    billBody?.localBillId,
    billBody?.local_bill_id,
    payload?.localId,
    payload?.local_id,
    billBody?.localId,
    billBody?.local_id,
    event?.entity_id
  );
  const idempotencyKey = pickString(
    payload?.idempotencyKey,
    payload?.idempotency_key,
    billBody?.idempotencyKey,
    billBody?.idempotency_key,
    event?.idempotencyKey,
    event?.idempotency_key
  );
  const sourceDeviceId = pickString(
    payload?.sourceDeviceId,
    payload?.source_device_id,
    billBody?.sourceDeviceId,
    billBody?.source_device_id,
    event?.deviceId,
    event?.device_id
  );

  return {
    clientBillId,
    idempotencyKey,
    sourceDeviceId,
    billBodyFields: {
      ...(clientBillId ? { clientBillId, localBillId: clientBillId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
    },
  };
}

async function findExistingBillByCreateIdentity(shopId, identity) {
  if (!identity?.idempotencyKey && !(identity?.sourceDeviceId && identity?.clientBillId)) return null;
  // Deliberately NOT PULL_BILL_CHILDREN, though this row is fed to the same
  // buildCreateBillSyncPayload and reaches the same client.
  //
  // This is the answer to a REPLAYED create — a device pushing a sale the server
  // already has. The first attempt was answered from confirmBill's own return,
  // which includes whole BillItem and Payment rows, so narrowing only this one
  // would make a retry reply in a different shape from the original. An idempotent
  // operation answering two different ways is a worse bug than the bytes are a
  // win: this path fires only on a duplicate, so there is no traffic in it.
  //
  // (The two already disagree about `addons`, which confirmBill includes and this
  // does not. That is a latent inconsistency, not something to widen the gap on.)
  const include = { items: true, payments: true };
  if (identity.idempotencyKey) {
    const byKey = await db.bill.findFirst({
      where: { shopId, idempotencyKey: identity.idempotencyKey },
      include,
    });
    if (byKey) return byKey;
  }
  if (identity.sourceDeviceId && identity.clientBillId) {
    return db.bill.findFirst({
      where: {
        shopId,
        OR: [
          { sourceDeviceId: identity.sourceDeviceId, clientBillId: identity.clientBillId },
          // The till swaps a client id for the server's own id once it has pulled the bill.
          { id: identity.clientBillId },
        ],
      },
      include,
    });
  }
  return null;
}

function getUdharPaymentIdentity(event, payload, payment) {
  const eventId = getClientEventId(event);
  const clientLedgerId = pickString(
    payment?.clientLedgerId,
    payment?.client_ledger_id,
    payload?.clientLedgerId,
    payload?.client_ledger_id,
    payload?.localLedgerEntryId,
    payload?.local_ledger_entry_id,
    payload?.ledgerEntryId,
    payload?.ledger_entry_id,
    payment?.clientPaymentId,
    payment?.client_payment_id,
    payload?.clientPaymentId,
    payload?.client_payment_id,
    payment?.localPaymentId,
    payment?.local_payment_id,
    payload?.localPaymentId,
    payload?.local_payment_id,
    payment?.paymentId,
    payment?.payment_id,
    payload?.paymentId,
    payload?.payment_id,
    payload?.localId,
    payload?.local_id,
    event?.entity_id
  );
  const idempotencyKey = pickString(
    payment?.idempotencyKey,
    payment?.idempotency_key,
    payload?.idempotencyKey,
    payload?.idempotency_key,
    event?.idempotencyKey,
    event?.idempotency_key
  ) ?? (clientLedgerId ? `udhar-payment:${clientLedgerId}` : eventId ? `udhar-payment:${eventId}` : null);
  const sourceDeviceId = pickString(
    payment?.sourceDeviceId,
    payment?.source_device_id,
    payload?.sourceDeviceId,
    payload?.source_device_id,
    event?.deviceId,
    event?.device_id
  );
  return {
    clientLedgerId,
    idempotencyKey,
    sourceDeviceId,
    paymentFields: {
      ...(clientLedgerId ? { clientLedgerId, localLedgerEntryId: clientLedgerId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
    },
  };
}

function pickString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function toSyncJsonSafe(value) {
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toSyncJsonSafe);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, toSyncJsonSafe(child)])
  );
}

function structuredCloneSafe(value) {
  if (typeof structuredClone === "function") return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

/**
 * Prove the owner's intent once per push, not once per operation in it.
 *
 * The owner types the PIN once and approves one batch, and every event in that
 * batch carries the same value. Verifying each one separately means a bcrypt
 * compare per event — 63ms here — plus four audit reads and an audit write. The
 * starter catalog is 560 products approved by a single PIN entry, so that was
 * 35 seconds of re-hashing the same four digits and 560 identical
 * OWNER_PIN_VERIFIED rows, and it was ~84% of the time the whole push took.
 *
 * The cache lives on the push context, so it cannot outlive the request that
 * built it or reach another shop, user or device. It is keyed by the PIN value,
 * so a batch that somehow mixes two PINs still proves each one.
 *
 * A rejection is cached too, and deliberately: a batch carrying one wrong PIN is
 * one wrong answer from one person. Counting it once is both the honest reading
 * and the safe one — a 200-event batch would otherwise burn through the lockout
 * threshold on a single mistyped digit and lock the owner out of their own till.
 */
async function assertOwnerPermission(shopId, user, ownerPin, context = null) {
  const verify = () => verifyOwnerPinProof({
    shopId,
    user,
    ownerPin,
    route: "/api/sync/push",
    method: "POST",
    metadata: { channel: "offline_sync" },
  });

  const proofs = context?.ownerPinProofs;
  if (!proofs) return verify();

  const key = typeof ownerPin === "string" ? ownerPin : "";
  const cached = proofs.get(key);
  if (cached) return cached;

  const proof = verify();
  proofs.set(key, proof);
  // Every later event in the batch awaits this same promise. Mark it handled so
  // a batch that fails before reaching them is not an unhandled rejection.
  proof.catch(() => {});
  return proof;
}

function assertProductManagementPermission(user) {
  if (roleHasPermission(user?.role, "manage_products")) return;
  throw new AppError("Product management requires an owner or manager account", 403, "PRODUCT_MANAGEMENT_PERMISSION_DENIED");
}

// Every sync event is a write, so a read-only role is refused before any of
// them is looked at. The till never pushes from such a session; this is the
// server holding the line if one does. The 403 classifies as PERMISSION_DENIED
// and not retryable, so the row is parked rather than retried twelve times.
function assertSyncWriteAllowed(user) {
  if (!isReadOnlyRole(user?.role)) return;
  throw new AppError("This is a view-only account. Ask the owner to make this change.", 403, "ROLE_READ_ONLY");
}

function stripKnownSyncPayloadKeys(payload) {
  const {
    eventId,
    clientEventId,
    type,
    payload: _payload,
    status,
    attempts,
    createdAt,
    updatedAt,
    ownerPin,
    localId,
    localCustomerId,
    localProductId,
    localBillId,
    localSupplierId,
    id,
    productId,
    supplierId,
    changes,
    customer,
    supplier,
    payment,
    ...rest
  } = payload ?? {};
  return rest;
}

function safeJsonParse(value) {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}


function getServerId(result) {
  if (!result || typeof result !== "object") return null;
  // Collections are identified by their unique ledger row. A customer's id is
  // shared by all their collections and would overwrite earlier device payments.
  if (result.type === SYNC_EVENT_TYPES.UDHAR_PAYMENT) return result.ledgerEntryId ?? null;
  if (result.type === SYNC_EVENT_TYPES.REVERSE_UDHAR_PAYMENT) return result.reversalLedgerEntryId ?? result.ledgerEntryId ?? null;
  return result.billId ?? result.productId ?? result.customerId ?? result.supplierId ?? result.ledgerEntryId ?? result.reversalLedgerEntryId ?? result.purchaseHistoryId ?? result.stockLedgerId ?? null;
}
