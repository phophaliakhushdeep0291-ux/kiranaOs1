import { AppError } from "../../middleware/error.js";
import { round2, toPaise } from "../../utils/money.js";
import { accountingMarketSnapshot, assertAccountingMarketClaim } from "../shops/market-policy.js";

export function differentReturnError() {
  return new AppError(
    "This receipt ID already belongs to a different transaction. Check the original sale, refund and returned items.",
    409, "IDEMPOTENCY_KEY_REUSED",
  );
}

// Older tills can send a device-local line ID. Both posting and replay must
// resolve it against the original sale, never today's catalogue or just the
// subset of lines that happened to come back.
function lineKey(line) {
  return JSON.stringify([
    line.productId ?? null, line.productId ? null : String(line.name ?? "").trim().toLowerCase(),
    round2(Math.abs(Number(line.ratePerRateUnit ?? 0))),
  ]);
}

export function indexOriginalReturnLines(lines) {
  const byId = new Map();
  const unique = new Map();
  for (const line of lines) {
    byId.set(line.id, line);
    const key = lineKey(line);
    unique.set(key, unique.has(key) ? null : line);
  }
  return item => byId.get(item.originalBillItemId) ?? unique.get(lineKey(item)) ?? null;
}

// Old credit notes stored damage only in stock movements. A mixed disposition
// for one SKU cannot be assigned to specific lines reliably. Require review.
async function legacyDamage(client, shopId, saved) {
  const damage = new Map();
  const rows = await client.stockLedger.findMany({
    where: { shopId, billId: saved.id, action: { in: ["return", "damage"] } },
    select: { productId: true, action: true },
  });
  for (const row of rows) {
    const damaged = row.action === "damage";
    if (damage.has(row.productId) && damage.get(row.productId) !== damaged) throw differentReturnError();
    damage.set(row.productId, damaged);
  }
  return damage;
}

function sameLine(item, line, original, damage) {
  if (Number(item.quantity) !== -line.quantity
      || (item.damaged === true) !== (line.returnDamaged ?? damage?.get(line.productId) ?? false)
      || (item.sellingUnitCode ? item.sellingUnitCode !== line.sellingUnitCode
        : item.sellingUnitId && item.sellingUnitId !== line.sellingUnitId)) return false;
  // Linked returns take prices, tax and discounts from the original invoice.
  if (original) return original.id === line.originalBillItemId
    && (item.productId == null || item.productId === line.productId);
  if ((item.productId ?? null) !== line.productId || (!line.productId && (item.name ?? "Item") !== line.name)
      || (item.enteredUnit && item.enteredUnit !== line.enteredUnit)
      || (item.gstRate != null && Number(item.gstRate) !== line.gstRate)
      || toPaise(Number(item.ratePerRateUnit)) !== toPaise(line.ratePerRateUnit)) return false;
  const gross = -toPaise(line.lineTotal) - toPaise(line.lineDiscount);
  return Math.min(toPaise(Number(item.lineDiscount ?? 0)), gross) === -toPaise(line.lineDiscount);
}

export async function assertReturnReplay(client, shopId, saved, body) {
  const locationId = body.locationId ?? body.location_id;
  const clientId = body.clientBillId ?? body.client_bill_id;
  const key = body.idempotencyKey ?? body.idempotency_key;
  if (saved?.billType !== "sales_return" || !Array.isArray(saved.items) || !Array.isArray(body.items)
      || saved.items.length !== body.items.length || !body.items.length
      || (body.returnOfBillId ?? null) !== saved.returnOfBillId
      || (body.refundMode ?? "cash") !== saved.refundMode
      || (locationId && locationId !== saved.locationId)
      // A till that pulled this note before its reply arrived names it by our id.
      || (clientId && saved.clientBillId && ![saved.clientBillId, saved.id].includes(String(clientId).trim()))
      || (key && saved.idempotencyKey && String(key).trim() !== saved.idempotencyKey)
      || (!saved.returnOfBillId && (body.gstMode ?? "inclusive") !== saved.gstMode)) throw differentReturnError();
  for (const item of body.items) {
    if (!item || !(Number(item.quantity) > 0)
        || (item.damaged != null && typeof item.damaged !== "boolean")
        || (!Number.isFinite(Number(item.ratePerRateUnit)) && !(saved.returnOfBillId && item.originalBillItemId))
        || !Number.isFinite(Number(item.lineDiscount ?? 0))) throw differentReturnError();
  }
  assertAccountingMarketClaim(body, accountingMarketSnapshot(saved));
  const original = saved.returnOfBillId ? await client.bill.findFirst({
    where: { shopId, id: saved.returnOfBillId },
    select: { customerId: true, items: { select: { id: true, productId: true, name: true, ratePerRateUnit: true } } },
  }) : null;
  if ((saved.returnOfBillId && !original)
      || (body.customerId ?? original?.customerId ?? null) !== saved.customerId) throw differentReturnError();

  const resolve = indexOriginalReturnLines(original?.items ?? []);
  const damage = saved.items.some(line => line.returnDamaged == null)
    ? await legacyDamage(client, shopId, saved) : null;
  // Consume each match once. Explicit packs take precedence over default packs.
  const remaining = [...saved.items];
  const explicit = item => Number(Boolean(item.sellingUnitCode || item.sellingUnitId));
  for (const item of [...body.items].sort((a, b) => explicit(b) - explicit(a))) {
    const source = original && resolve(item);
    if (original && !source) throw differentReturnError();
    const index = remaining.findIndex(line => sameLine(item, line, source, damage));
    if (index < 0) throw differentReturnError();
    remaining.splice(index, 1);
  }
}
