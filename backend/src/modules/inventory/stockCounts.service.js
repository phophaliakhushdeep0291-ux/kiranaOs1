import db from "../../db.js";
import { AppError } from "../../middleware/error.js";
import { round2 } from "../../utils/money.js";
import {
  decrementLocationInventory,
  getLocationQuantitiesByProduct,
  getVariantLocationQuantities,
  incrementLocationInventory,
  resolveOperationalLocation,
  setLocationInventory,
} from "../stores/location-context.service.js";
import { createAuditLog } from "../audit/audit.service.js";
import { stockLedgerProvenance } from "./stock-ledger-provenance.js";
import { reconcileInventoryLotsForCorrection } from "../inventory-lots/inventoryLots.service.js";

const includeDetail = { location: true, lines: { orderBy: [{ productName: "asc" }, { id: "asc" }] } };

const lineKey = (productId, sellingUnitCode) => `${productId}\u0000${sellingUnitCode || ""}`;
const isSizeLine = (line) => Boolean(line.sellingUnitCode);
const sizeName = (line) => `${line.productName} · ${line.sellingUnitName || line.sellingUnitCode}`;

async function writeRequiredStockCountAudit(entry, client) {
  const audit = await createAuditLog({ ...entry, client });
  if (!audit) {
    throw new AppError(
      "Stock count action was not saved because its audit record could not be stored",
      503,
      "STOCK_COUNT_AUDIT_WRITE_FAILED",
    );
  }
  return audit;
}

function auditActor(actor) {
  return {
    userId: actor.userId ?? null,
    deviceId: actor.deviceId ?? undefined,
    req: actor.req ?? null,
  };
}

function shape(session) {
  const lines = session.lines ?? [];
  const hideExpected = session.blindCount && session.status === "counting";
  const countedLines = lines.filter((line) => line.countedBaseQty !== null).length;
  const varianceLines = lines.filter((line) => Number(line.varianceBaseQty || 0) !== 0).length;
  return {
    ...session,
    lines: lines.map((line) => hideExpected ? { ...line, expectedBaseQty: null, expectedUnitQty: null, varianceBaseQty: null } : line),
    summary: {
      totalLines: lines.length,
      countedLines,
      remainingLines: lines.length - countedLines,
      varianceLines,
      netVarianceBaseQty: hideExpected ? null : round2(lines.reduce((sum, line) => sum + Number(line.varianceBaseQty || 0), 0)),
    },
  };
}

export async function listStockCounts(shopId, locationId, { status, limit }) {
  const location = await resolveOperationalLocation(shopId, locationId);
  const sessions = await db.stockCountSession.findMany({
    where: { shopId, locationId: location.id, ...(status !== "all" && { status }) },
    include: includeDetail,
    orderBy: { createdAt: "desc" },
    take: limit,
  });
  return sessions.map(shape);
}

export async function getStockCount(shopId, locationId, sessionId) {
  const location = await resolveOperationalLocation(shopId, locationId);
  const session = await db.stockCountSession.findFirst({ where: { id: sessionId, shopId, locationId: location.id }, include: includeDetail });
  if (!session) throw new AppError("Stock count not found", 404, "STOCK_COUNT_NOT_FOUND");
  return shape(session);
}

export async function createStockCount(shopId, locationId, data, actor = {}) {
  const location = await resolveOperationalLocation(shopId, locationId);
  try {
    return shape(await db.$transaction(async (tx) => {
      const products = await tx.product.findMany({
        where: { shopId, deletedAt: null, ...(data.productIds?.length ? { id: { in: [...new Set(data.productIds)] } } : {}) },
        orderBy: { name: "asc" },
      });
      if (!products.length) throw new AppError("No active products were selected", 422, "STOCK_COUNT_EMPTY");
      if (data.productIds?.length && products.length !== new Set(data.productIds).size) throw new AppError("One or more selected products are unavailable", 422, "STOCK_COUNT_PRODUCT_INVALID");
      /**
       * A product with its own stock per size is counted a size at a time.
       *
       * One total cannot be applied to it: "11 shirts" says nothing about how many
       * are M and how many are L, and setLocationInventory rightly refuses to
       * guess. So each size is its own line, counted in pieces of that size.
       *
       * A size that has been switched off is included only while the books still
       * think some are left, because that is stock nobody can otherwise clear. A
       * product that has no size at all to count is left out and named, so the shop
       * is not left looking for a row that will never appear.
       */
      const pooled = products.filter((product) => product.packagingMode !== "per_pack");
      const sized = products.filter((product) => product.packagingMode === "per_pack");
      const sizes = [];
      for (let at = 0; at < sized.length; at += 1000) {
        sizes.push(...await tx.productSellingUnit.findMany({
          where: {
            shopId,
            productId: { in: sized.slice(at, at + 1000).map((product) => product.id) },
            OR: [{ isActive: true }, { onHandQty: { not: 0 } }],
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        }));
      }
      const sizesByProduct = new Map();
      for (const unit of sizes) {
        if (!sizesByProduct.has(unit.productId)) sizesByProduct.set(unit.productId, []);
        sizesByProduct.get(unit.productId).push(unit);
      }
      const excluded = sized.filter((product) => !sizesByProduct.has(product.id));
      if (excluded.length === products.length) {
        throw new AppError(
          `${excluded.length === 1 ? `"${excluded[0].name}" has` : `The ${excluded.length} selected products have`} no size to count. Add a size on the product first.`,
          422,
          "STOCK_COUNT_PER_PACK_ONLY",
        );
      }
      // One lookup for the whole count, on the transaction client so it reads the
      // same snapshot the session is built from.
      //
      // This mattered more here than at the other call sites. A count with no
      // productIds selects the ENTIRE catalogue — that is the ordinary "count
      // everything" stock take — and the per-product form ran one query per
      // product INSIDE the open write transaction. Promise.all did not help:
      // Prisma puts a transaction's queries on one connection, so they queued
      // rather than overlapping, and a 2,000-item shop held a write transaction
      // open across 2,000 sequential round trips.
      const expectedByProduct = await getLocationQuantitiesByProduct(tx, shopId, location, pooled);
      const expectedBySize = await getVariantLocationQuantities(tx, shopId, location, sizes);
      const snapshots = pooled.map((product) => ({
        productId: product.id,
        productName: product.name,
        baseUnit: product.baseUnit,
        expectedBaseQty: expectedByProduct.get(product.id) ?? 0,
      }));
      for (const product of sized) {
        for (const unit of sizesByProduct.get(product.id) ?? []) {
          const expectedUnitQty = expectedBySize.get(unit.id) ?? 0;
          const conversion = Number(unit.conversionToBase) || 1;
          snapshots.push({
            productId: product.id,
            productName: product.name,
            baseUnit: product.baseUnit,
            sellingUnitCode: unit.unitCode,
            sellingUnitId: unit.id,
            sellingUnitName: unit.name,
            sellingUnitConversion: conversion,
            expectedUnitQty,
            expectedBaseQty: round2(expectedUnitQty * conversion),
          });
        }
      }
      const created = await tx.stockCountSession.create({
        data: {
          shopId,
          locationId: location.id,
          activeKey: location.id,
          name: data.name,
          blindCount: data.blindCount,
          createdByUserId: actor.userId ?? null,
          lines: { create: snapshots },
        },
        include: includeDetail,
      });
      await writeRequiredStockCountAudit({
        shopId,
        ...auditActor(actor),
        action: "STOCK_COUNT_STARTED",
        entityType: "StockCountSession",
        entityId: created.id,
        after: { status: created.status, name: created.name, blindCount: created.blindCount },
        metadata: {
          locationId: location.id,
          totalLines: created.lines.length,
          excludedPerPackProductIds: excluded.map((product) => product.id),
        },
      }, tx);
      // Carried on the create response only: it describes this selection, not the
      // stored session, and the shop needs it while it still has time to plan the
      // per-pack recount — not on every later read of the count.
      return { ...created, excludedPerPackProducts: excluded.map(({ id, name }) => ({ id, name })) };
    }));
  } catch (error) {
    if (error?.code === "P2002") throw new AppError("Finish or cancel the active stock count for this branch first", 409, "STOCK_COUNT_ALREADY_ACTIVE");
    throw error;
  }
}

export async function updateStockCountLines(shopId, locationId, sessionId, data, actor = {}) {
  const location = await resolveOperationalLocation(shopId, locationId);
  const uniqueLines = new Map(data.lines.map((line) => [lineKey(line.productId, line.sellingUnitCode), line]));
  return shape(await db.$transaction(async (tx) => {
    const session = await tx.stockCountSession.findFirst({ where: { id: sessionId, shopId, locationId: location.id }, include: { lines: true } });
    if (!session) throw new AppError("Stock count not found", 404, "STOCK_COUNT_NOT_FOUND");
    if (session.status !== "counting") throw new AppError("Only an active count can be edited", 409, "STOCK_COUNT_NOT_EDITABLE");
    const existing = new Map(session.lines.map((line) => [lineKey(line.productId, line.sellingUnitCode), line]));
    const countedBySize = new Set(session.lines.filter(isSizeLine).map((line) => line.productId));
    const productIds = [...new Set(data.lines.map((line) => line.productId))];
    const products = await tx.product.findMany({
      where: { shopId, id: { in: productIds }, deletedAt: null },
      select: { id: true, name: true, batchTrackingEnabled: true },
    });
    const productById = new Map(products.map((product) => [product.id, product]));
    for (const [key, input] of uniqueLines) {
      const { productId } = input;
      const line = existing.get(key);
      if (!line && !input.sellingUnitCode && countedBySize.has(productId)) {
        throw new AppError("This product is counted by size. Refresh the app, then enter each size separately.", 422, "STOCK_COUNT_SIZE_REQUIRED");
      }
      if (!line) throw new AppError("A submitted product is not part of this count", 422, "STOCK_COUNT_LINE_INVALID");
      const countedUnitQty = isSizeLine(line) ? round2(input.countedUnitQty) : null;
      const counted = isSizeLine(line) ? round2(countedUnitQty * line.sellingUnitConversion) : round2(input.countedBaseQty);
      const product = productById.get(productId);
      if (!product) throw new AppError("A submitted product is no longer available", 409, "STOCK_COUNT_PRODUCT_UNAVAILABLE");
      if (product.batchTrackingEnabled && counted > Number(line.expectedBaseQty) + 0.000001) {
        throw new AppError(
          `${product.name} is batch tracked. Receive the ${round2(counted - Number(line.expectedBaseQty))} extra units through Stock In with their batch number and expiry, then restart this count.`,
          422,
          "BATCH_STOCK_COUNT_INCREASE_REQUIRES_RECEIPT",
        );
      }
      await tx.stockCountLine.update({
        where: { id: line.id },
        data: {
          countedBaseQty: counted,
          countedUnitQty,
          varianceBaseQty: round2(counted - line.expectedBaseQty),
          reason: input.reason ?? null,
          countedByUserId: actor.userId ?? null,
          countedAt: new Date(),
        },
      });
    }
    const updated = await tx.stockCountSession.findUnique({ where: { id: sessionId }, include: includeDetail });
    await writeRequiredStockCountAudit({
      shopId,
      ...auditActor(actor),
      action: "STOCK_COUNT_LINES_UPDATED",
      entityType: "StockCountSession",
      entityId: sessionId,
      metadata: { locationId: location.id, productIds, updatedLines: uniqueLines.size },
    }, tx);
    return updated;
  }));
}

export async function submitStockCount(shopId, locationId, sessionId, actor = {}) {
  const location = await resolveOperationalLocation(shopId, locationId);
  return shape(await db.$transaction(async (tx) => {
    const session = await tx.stockCountSession.findFirst({ where: { id: sessionId, shopId, locationId: location.id }, include: { lines: true } });
    if (!session) throw new AppError("Stock count not found", 404, "STOCK_COUNT_NOT_FOUND");
    if (session.status !== "counting") throw new AppError("Stock count is not active", 409, "STOCK_COUNT_NOT_ACTIVE");
    const remaining = session.lines.filter((line) => line.countedBaseQty === null).length;
    if (remaining) throw new AppError(`${remaining} ${remaining === 1 ? "line still needs" : "lines still need"} a count`, 422, "STOCK_COUNT_INCOMPLETE");
    await tx.stockCountSession.update({ where: { id: sessionId }, data: { status: "review", submittedAt: new Date() } });
    const updated = await tx.stockCountSession.findUnique({ where: { id: sessionId }, include: includeDetail });
    const summary = shape(updated).summary;
    await writeRequiredStockCountAudit({
      shopId,
      ...auditActor(actor),
      action: "STOCK_COUNT_SUBMITTED",
      entityType: "StockCountSession",
      entityId: sessionId,
      before: { status: "counting" },
      after: { status: "review" },
      metadata: { ...summary, locationId: location.id },
    }, tx);
    return updated;
  }));
}

/**
 * Bring one size to what was counted, moving the product's total by the same goods.
 *
 * The difference goes through the ordinary in/out path, so the size, its branch
 * share and the base total move together exactly as a sale or purchase moves them.
 */
async function applySizeLine(tx, { shopId, location, product, line, onHand }) {
  if (onHand === undefined) {
    throw new AppError(`${sizeName(line)} is no longer available. Cancel this count and start a fresh one.`, 409, "STOCK_COUNT_PRODUCT_UNAVAILABLE");
  }
  const unitDifference = round2(Number(line.countedUnitQty) - onHand);
  if (unitDifference === 0) return { difference: 0, unitDifference };

  const pieces = Math.abs(unitDifference);
  const quantityBase = round2(pieces * line.sellingUnitConversion);
  const packs = new Map([[line.sellingUnitId, { sellingUnit: { id: line.sellingUnitId }, qty: pieces }]]);
  // A shortfall is allowed because this is the correction: the total may already
  // be lower than its sizes add up to, and the count is what puts that right.
  const moved = unitDifference > 0
    ? await incrementLocationInventory(tx, { shopId, location, product, quantityBase, packs })
    : await decrementLocationInventory(tx, { shopId, location, product, quantityBase, packs, allowShortfall: true });
  const difference = unitDifference > 0 ? quantityBase : -quantityBase;
  // The next size of this product reads its starting total from the same object.
  product.stockBaseQty = round2(Number(product.stockBaseQty || 0) + difference);
  return { oldStock: moved.oldStock, newStock: moved.newStock, difference, unitDifference };
}

export async function applyStockCount(shopId, locationId, sessionId, actor = {}) {
  const location = await resolveOperationalLocation(shopId, locationId);
  return shape(await db.$transaction(async (tx) => {
    const session = await tx.stockCountSession.findFirst({ where: { id: sessionId, shopId, locationId: location.id }, include: { lines: true } });
    if (!session) throw new AppError("Stock count not found", 404, "STOCK_COUNT_NOT_FOUND");
    if (session.status !== "review") throw new AppError("Submit the count for review before applying it", 409, "STOCK_COUNT_NOT_REVIEWED");
    const productIds = [...new Set(session.lines.map((line) => line.productId))];
    const movements = await tx.stockLedger.count({ where: { shopId, locationId: location.id, productId: { in: productIds }, createdAt: { gt: session.createdAt } } });
    if (movements > 0) throw new AppError("Stock moved after this count started. Cancel it and start a fresh count to avoid erasing real sales or receipts.", 409, "STOCK_COUNT_STALE");
    const claimed = await tx.stockCountSession.updateMany({ where: { id: sessionId, shopId, status: "review" }, data: { status: "applied", activeKey: null, appliedAt: new Date(), approvedByUserId: actor.userId ?? null } });
    if (claimed.count !== 1) throw new AppError("Stock count was already processed", 409, "STOCK_COUNT_ALREADY_PROCESSED");
    // Read up front rather than a query per line — a full-shop count is hundreds
    // of lines, and this runs inside the transaction. An ordinary product has one
    // line, so nothing it reads is moved by another. A sized product has several;
    // applySizeLine keeps the shared row current as each one moves it.
    const products = await tx.product.findMany({ where: { shopId, id: { in: productIds }, deletedAt: null } });
    const productById = new Map(products.map((product) => [product.id, product]));
    const sizeIds = session.lines.filter(isSizeLine).map((line) => line.sellingUnitId);
    const sizes = [];
    for (let at = 0; at < sizeIds.length; at += 1000) {
      sizes.push(...await tx.productSellingUnit.findMany({ where: { shopId, id: { in: sizeIds.slice(at, at + 1000) } } }));
    }
    const onHandBySize = await getVariantLocationQuantities(tx, shopId, location, sizes);
    let movementCount = 0;
    const batchReconciliations = [];
    for (const line of session.lines) {
      const product = productById.get(line.productId);
      if (!product) throw new AppError(`Product ${line.productName} is no longer available`, 409, "STOCK_COUNT_PRODUCT_UNAVAILABLE");
      const bySize = isSizeLine(line);
      if (bySize !== (product.packagingMode === "per_pack")) {
        throw new AppError(`"${product.name}" changed how its stock is kept after this count started. Cancel it and start a fresh count.`, 409, "STOCK_COUNT_STALE");
      }
      const result = bySize
        ? await applySizeLine(tx, { shopId, location, product, line, onHand: onHandBySize.get(line.sellingUnitId) })
        : await setLocationInventory(tx, { shopId, location, product, newStockBaseQty: line.countedBaseQty });
      const lotAllocations = await reconcileInventoryLotsForCorrection(tx, {
        shopId,
        locationId: location.id,
        product,
        differenceBaseQty: result.difference,
      });
      if (lotAllocations.length) batchReconciliations.push({ productId: product.id, lotAllocations });
      if (result.difference !== 0) {
        await tx.stockLedger.create({ data: {
          shopId,
          locationId: location.id,
          productId: product.id,
          productName: product.name,
          ...(bySize && { sellingUnitId: line.sellingUnitId, sellingUnitQty: result.unitDifference }),
          ...stockLedgerProvenance(actor),
          action: "stock_count",
          changeBaseQty: result.difference,
          oldStockBaseQty: result.oldStock,
          newStockBaseQty: result.newStock,
          sourceType: "stock_count",
          sourceId: session.id,
          note: line.reason || actor.note || `Applied stock count ${session.name}`,
        } });
        movementCount += 1;
      }
    }
    const updated = await tx.stockCountSession.findUnique({ where: { id: sessionId }, include: includeDetail });
    const summary = shape(updated).summary;
    await writeRequiredStockCountAudit({
      shopId,
      ...auditActor(actor),
      action: "STOCK_COUNT_APPLIED",
      entityType: "StockCountSession",
      entityId: sessionId,
      before: { status: "review" },
      after: { status: "applied" },
      metadata: { ...summary, locationId: location.id, movementCount, batchReconciliations, note: actor.note ?? null },
    }, tx);
    return updated;
  }));
}

export async function cancelStockCount(shopId, locationId, sessionId, actor = {}) {
  const location = await resolveOperationalLocation(shopId, locationId);
  return shape(await db.$transaction(async (tx) => {
    const session = await tx.stockCountSession.findFirst({
      where: { id: sessionId, shopId, locationId: location.id },
      include: includeDetail,
    });
    if (!session || !["counting", "review"].includes(session.status)) {
      throw new AppError("Stock count is already processed or unavailable", 409, "STOCK_COUNT_ALREADY_PROCESSED");
    }
    const changed = await tx.stockCountSession.updateMany({
      where: { id: sessionId, shopId, locationId: location.id, status: session.status },
      data: { status: "cancelled", activeKey: null, cancelledAt: new Date() },
    });
    if (changed.count !== 1) throw new AppError("Stock count is already processed or unavailable", 409, "STOCK_COUNT_ALREADY_PROCESSED");
    const updated = await tx.stockCountSession.findUnique({ where: { id: sessionId }, include: includeDetail });
    await writeRequiredStockCountAudit({
      shopId,
      ...auditActor(actor),
      action: "STOCK_COUNT_CANCELLED",
      entityType: "StockCountSession",
      entityId: sessionId,
      before: { status: session.status },
      after: { status: "cancelled" },
      metadata: { note: actor.note ?? null, locationId: location.id },
    }, tx);
    return updated;
  }));
}
