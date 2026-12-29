import { Router } from "express";
import { z } from "zod";
import db from "../../db.js";
import { serializableTransaction } from "../../lib/transactions.js";
import { AppError } from "../../middleware/error.js";
import { validate } from "../../middleware/validate.js";
import { toPaise } from "../../utils/money.js";
import { requireLocationAccess } from "../stores/location-access.service.js";

const paise = z.number().int().min(0).max(2_000_000_000);
const opening = z.object({ requestId: z.string().trim().min(8).max(128), openingPaise: paise }).strict();
const closing = z.object({
  countedPaise: paise, otherInPaise: paise, otherOutPaise: paise,
  salesPaise: z.number().int().min(-2_000_000_000).max(2_000_000_000),
  note: z.string().trim().max(300).default(""),
}).strict();

function conflict() {
  return new AppError("This drawer changed. Refresh and review the latest figures.", 409, "DRAWER_SESSION_CHANGED");
}

// Use the business timestamp, so a delayed offline bill remains with the
// original cashier. The next session owns its exact opening instant.
async function cashSales(client, row, until) {
  const payments = await client.payment.findMany({
    where: {
      status: "confirmed", mode: "cash",
      bill: {
        shopId: row.shopId, locationId: row.locationId, createdByUserId: row.openedBy,
        deviceId: row.deviceId, status: "active", deletedAt: null,
        businessDate: { gte: row.openedAt, lt: until },
      },
    },
    select: { amount: true, amountPaise: true },
  });
  return payments.reduce((total, p) => total + Number(p.amountPaise ?? toPaise(p.amount)), 0);
}

async function open(scope, user, input) {
  try {
    return await serializableTransaction(async tx => {
      const prior = await tx.drawerSession.findUnique({
        where: { shopId_requestId: { shopId: scope.shopId, requestId: input.requestId } },
      });
      if (prior) {
        if (prior.locationId !== scope.locationId || prior.deviceId !== scope.deviceId ||
            prior.openedBy !== user.userId || prior.openingPaise !== input.openingPaise) throw conflict();
        return { id: prior.id };
      }
      const row = await tx.drawerSession.create({
        data: { ...scope, ...input, openDeviceId: scope.deviceId, openedBy: user.userId,
          cashierName: user.userName || user.userId, openedAt: new Date() },
      });
      return { id: row.id };
    });
  } catch (error) {
    if (error.code === "P2002") throw conflict();
    throw error;
  }
}

async function close(scope, user, id, input) {
  return serializableTransaction(async tx => {
    const row = await tx.drawerSession.findFirst({ where: { ...scope, id } });
    if (!row) throw new AppError("Drawer session not found", 404, "DRAWER_SESSION_NOT_FOUND");
    if (row.openedBy !== user.userId && !["owner", "admin"].includes(user.role)) {
      throw new AppError("Only the opening cashier or manager can close this drawer.", 403);
    }
    if (row.closedAt) {
      if (row.closedBy !== user.userId || Object.keys(input).some(key => input[key] !== row[key])) throw conflict();
      return { id };
    }
    const closedAt = new Date();
    if (closedAt <= row.openedAt || await cashSales(tx, row, closedAt) !== input.salesPaise) throw conflict();
    const result = await tx.drawerSession.updateMany({
      where: { ...scope, id, closedAt: null },
      data: { ...input, openDeviceId: null, closedAt, closedBy: user.userId },
    });
    if (result.count !== 1) throw conflict();
    return { id };
  });
}

async function list(scope, user) {
  const manager = ["owner", "admin"].includes(user.role);
  const active = await db.drawerSession.findFirst({ where: { ...scope, closedAt: null } });
  const history = await db.drawerSession.findMany({
    where: { shopId: scope.shopId, locationId: scope.locationId, closedAt: { not: null },
      ...(!manager && { deviceId: scope.deviceId, openedBy: user.userId }) },
    orderBy: { closedAt: "desc" }, take: 10,
  });
  const current = active && (active.openedBy === user.userId || manager) ? {
    id: active.id, openedAt: active.openedAt, cashierName: active.cashierName,
    openingPaise: active.openingPaise, salesPaise: await cashSales(db, active, new Date()),
  } : null;
  // Keep the signed-off values immutable even if other bills arrive after closing.
  return { current, occupied: Boolean(active && !current), history: await Promise.all(history.map(async row => {
    const expected = row.openingPaise + row.salesPaise + row.otherInPaise - row.otherOutPaise;
    return {
      id: row.id, cashierName: row.cashierName, openedAt: row.openedAt, closedAt: row.closedAt,
      deviceId: row.deviceId, countedPaise: row.countedPaise, expectedPaise: expected,
      variancePaise: row.countedPaise - expected, note: row.note,
      lateDeltaPaise: await cashSales(db, row, row.closedAt) - row.salesPaise,
    };
  })) };
}

function handler(action) {
  return async (req, res, next) => {
    try {
      if (!req.operationalLocation?.id || req.locationScopeAll || !req.device?.deviceId) {
        throw new AppError("Choose one location and an active device.", 400);
      }
      const scope = { shopId: req.shopId, locationId: req.operationalLocation.id, deviceId: req.device.deviceId };
      const data = await action(scope, req.user, req);
      res.json({ success: true, data });
    } catch (error) { next(error); }
  };
}

export const drawerSessions = Router();
drawerSessions.get("/", handler(list));
drawerSessions.post("/", requireLocationAccess("sell"), validate(opening), handler((s, u, r) => open(s, u, r.body)));
drawerSessions.post("/:id/close", requireLocationAccess("sell"), validate(closing), handler((s, u, r) => close(s, u, r.params.id, r.body)));
