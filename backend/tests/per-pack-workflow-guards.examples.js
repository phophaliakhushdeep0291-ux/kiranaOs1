import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import db from "../src/db.js";
import {
  applyStockCount,
  cancelStockCount,
  createStockCount,
  submitStockCount,
  updateStockCountLines,
} from "../src/modules/inventory/stockCounts.service.js";

/**
 * How a product with its own stock per size takes part in shop-wide workflows.
 *
 * A stock count gives each size its own line. One total per product says nothing
 * about how many 1 kg packets and how many 5 kg bags are on the shelf, and the
 * movement choke point refuses one: such products were first refused at APPLY,
 * after the counting was done, and then left out of the count altogether — which
 * for a clothing shop is nearly everything it sells.
 *
 * A purchase order still cannot express a size, so it refuses at the moment of
 * choosing and names the path that does work.
 *
 * Runs against the real database: a size, its branch share, the product's total
 * and the ledger have to land in one transaction, and the active-count key is a
 * DB constraint rather than anything the service can assert on its own.
 */

const suffix = `stock-count-per-pack-${Date.now()}`;
let shop;
let location;
let counter;

async function makeProduct(name, packagingMode, stockBaseQty) {
  const product = await db.product.create({
    data: {
      shopId: shop.id, name, category: "staples", baseUnit: "g", rateUnit: "packet",
      displayUnit: "packet 1 kg", stockBaseQty, packagingMode,
      defaultPricePerRateUnit: 280, costPerRateUnit: 240,
    },
  });
  if (packagingMode === "per_pack") {
    await db.productSellingUnit.createMany({
      data: [
        { shopId: shop.id, productId: product.id, name: "packet 1 kg", unitType: "packet",
          unitCode: "packet-1-kg", conversionToBase: 1000, defaultPrice: 280, onHandQty: 20, isDefault: true },
        { shopId: shop.id, productId: product.id, name: "packet 5 kg", unitType: "packet",
          unitCode: "packet-5-kg", conversionToBase: 5000, defaultPrice: 1350, onHandQty: 10, isDefault: false },
      ],
    });
  }
  return product;
}

const sizesOf = (product) => db.productSellingUnit.findMany({ where: { productId: product.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });

before(async () => {
  shop = await db.shop.create({ data: { name: `SCPP ${suffix}`, ownerName: "o", city: "c", address: "a" } });
  location = await db.storeLocation.create({
    data: { shopId: shop.id, code: "MAIN", name: "Main Counter", isPrimary: true },
  });
  counter = await db.user.create({
    data: { shopId: shop.id, name: "Counter", passwordHash: "test", role: "staff" },
  });
});

after(async () => {
  await db.auditLog.deleteMany({ where: { shopId: shop.id } });
  await db.stockCountSession.deleteMany({ where: { shopId: shop.id } });
  await db.stockLedger.deleteMany({ where: { shopId: shop.id } });
  // The ordinary-product control creates a draft PO whose item restricts
  // product deletion. Delete the parent first (items cascade) so teardown
  // proves it left the isolated database clean instead of logging and hiding a
  // foreign-key failure after all assertions passed.
  await db.purchaseOrder.deleteMany({ where: { shopId: shop.id } });
  await db.productSellingUnit.deleteMany({ where: { shopId: shop.id } });
  await db.product.deleteMany({ where: { shopId: shop.id } });
  await db.storeLocation.deleteMany({ where: { shopId: shop.id } });
  await db.user.deleteMany({ where: { shopId: shop.id } });
  await db.shop.delete({ where: { id: shop.id } });
  await db.$disconnect();
});

test("a product sold by size is counted a size at a time, and only the counted size moves", async () => {
  const perPack = await makeProduct(`Atta per pack ${suffix}`, "per_pack", 70_000);
  const pooled = await makeProduct(`Rice pooled ${suffix}`, "pooled", 70_000);
  const units = await sizesOf(perPack);

  const session = await createStockCount(shop.id, location.id, {
    name: `Monthly ${suffix}`, blindCount: false, productIds: [perPack.id, pooled.id],
  }, { userId: counter.id });

  assert.deepEqual(session.excludedPerPackProducts, [], "nothing has to be left out any more");
  assert.equal(session.lines.length, 1 + units.length, "one line for the pooled product, one per size for the other");
  const sizeLines = session.lines.filter((line) => line.productId === perPack.id);
  assert.deepEqual(sizeLines.map((line) => line.sellingUnitCode).sort(), units.map((unit) => unit.unitCode).sort());
  for (const line of sizeLines) {
    const unit = units.find((row) => row.unitCode === line.sellingUnitCode);
    assert.equal(line.expectedUnitQty, unit.onHandQty, "expected in the pieces a person counts");
    assert.equal(line.expectedBaseQty, unit.onHandQty * unit.conversionToBase, "and in base units, like every other line");
  }

  // An app from before sizes existed sends one total. Saving it against a guessed
  // size would be worse than refusing it.
  await assert.rejects(
    updateStockCountLines(shop.id, location.id, session.id, { lines: [{ productId: perPack.id, countedBaseQty: 60_000 }] }, { userId: counter.id }),
    (error) => error.code === "STOCK_COUNT_SIZE_REQUIRED",
  );

  const [short, same] = units;
  await updateStockCountLines(shop.id, location.id, session.id, {
    lines: [
      { productId: pooled.id, countedBaseQty: 65_000, reason: "counted" },
      { productId: perPack.id, sellingUnitCode: short.unitCode, countedUnitQty: short.onHandQty - 3 },
      ...units.slice(1).map((unit) => ({ productId: perPack.id, sellingUnitCode: unit.unitCode, countedUnitQty: unit.onHandQty })),
    ],
  }, { userId: counter.id });
  await submitStockCount(shop.id, location.id, session.id, { userId: counter.id });
  const applied = await applyStockCount(shop.id, location.id, session.id, { note: "approved" }, { userId: counter.id });
  assert.equal(applied.status, "applied");

  assert.equal((await db.product.findUnique({ where: { id: pooled.id } })).stockBaseQty, 65_000, "the pooled product's counted figure lands");
  const after = await sizesOf(perPack);
  assert.equal(after.find((unit) => unit.id === short.id).onHandQty, short.onHandQty - 3, "the short size is corrected");
  assert.equal(after.find((unit) => unit.id === same.id).onHandQty, same.onHandQty, "the other size is not touched");
  assert.equal(
    (await db.product.findUnique({ where: { id: perPack.id } })).stockBaseQty,
    70_000 - 3 * short.conversionToBase,
    "the product's total moves by the same goods",
  );
  const ledger = await db.stockLedger.findMany({ where: { productId: perPack.id, action: "stock_count" } });
  assert.equal(ledger.length, 1, "a size that agreed writes no movement");
  assert.equal(ledger[0].sellingUnitId, short.id);
  assert.equal(ledger[0].sellingUnitQty, -3);
  assert.equal(ledger[0].changeBaseQty, -3 * short.conversionToBase);
  assert.equal(ledger[0].oldStockBaseQty + ledger[0].changeBaseQty, ledger[0].newStockBaseQty);
});

test("two sizes of one product corrected together leave a ledger that adds up", async () => {
  const shirt = await makeProduct(`Shirt ${suffix}`, "per_pack", 70_000);
  const [first, second] = await sizesOf(shirt);
  const session = await createStockCount(shop.id, location.id, { name: `Sizes ${suffix}`, blindCount: true, productIds: [shirt.id] }, { userId: counter.id });
  assert.ok(session.lines.length >= 2);
  const { getStockCount } = await import("../src/modules/inventory/stockCounts.service.js");
  const blind = await getStockCount(shop.id, location.id, session.id);
  assert.ok(blind.lines.every((line) => line.expectedUnitQty === null && line.expectedBaseQty === null), "a blind count hides the size's figure too");

  await updateStockCountLines(shop.id, location.id, session.id, {
    lines: session.lines.map((line) => ({
      productId: shirt.id,
      sellingUnitCode: line.sellingUnitCode,
      countedUnitQty: line.sellingUnitCode === first.unitCode ? first.onHandQty + 4 : line.sellingUnitCode === second.unitCode ? 0 : line.expectedUnitQty,
    })),
  }, { userId: counter.id });
  await submitStockCount(shop.id, location.id, session.id, { userId: counter.id });
  await applyStockCount(shop.id, location.id, session.id, { note: "approved" }, { userId: counter.id });

  const product = await db.product.findUnique({ where: { id: shirt.id } });
  assert.equal(product.stockBaseQty, 70_000 + 4 * first.conversionToBase - second.onHandQty * second.conversionToBase);
  const ledger = await db.stockLedger.findMany({ where: { productId: shirt.id, action: "stock_count" }, orderBy: { id: "asc" } });
  assert.equal(ledger.length, 2);
  let running = 70_000;
  for (const row of ledger) {
    assert.equal(row.oldStockBaseQty, running, "each movement starts where the last one ended");
    running = row.newStockBaseQty;
  }
  assert.equal(running, product.stockBaseQty);
});

test("a branch counts only the sizes it holds, and the main shop's share stays put", async () => {
  const branch = await db.storeLocation.create({ data: { shopId: shop.id, code: "BR2", name: "Second Counter", isPrimary: false } });
  const jeans = await makeProduct(`Jeans ${suffix}`, "per_pack", 70_000);
  const [unit] = await sizesOf(jeans);
  // Four of this size, and their base units, physically at the branch.
  await db.locationStock.create({ data: { shopId: shop.id, locationId: branch.id, productId: jeans.id, sellingUnitId: unit.id, stockBaseQty: 4 } });
  await db.locationStock.create({ data: { shopId: shop.id, locationId: branch.id, productId: jeans.id, stockBaseQty: 4 * unit.conversionToBase } });

  const session = await createStockCount(shop.id, branch.id, { name: `Branch ${suffix}`, blindCount: false, productIds: [jeans.id] }, { userId: counter.id });
  assert.equal(session.lines.find((line) => line.sellingUnitCode === unit.unitCode).expectedUnitQty, 4);
  await updateStockCountLines(shop.id, branch.id, session.id, {
    lines: session.lines.map((line) => ({ productId: jeans.id, sellingUnitCode: line.sellingUnitCode, countedUnitQty: line.sellingUnitCode === unit.unitCode ? 3 : line.expectedUnitQty })),
  }, { userId: counter.id });
  await submitStockCount(shop.id, branch.id, session.id, { userId: counter.id });
  await applyStockCount(shop.id, branch.id, session.id, { note: "approved" }, { userId: counter.id });

  const atBranch = await db.locationStock.findFirst({ where: { locationId: branch.id, sellingUnitId: unit.id } });
  assert.equal(atBranch.stockBaseQty, 3);
  const [fresh] = (await sizesOf(jeans)).filter((row) => row.id === unit.id);
  assert.equal(fresh.onHandQty - atBranch.stockBaseQty, unit.onHandQty - 4, "the main shop still holds what it held");
});

test("the branch is not left jammed behind a count that can never apply", async () => {
  // The previous count applied, so the branch's active key is free. Before the
  // exclusion existed this is exactly where a shop got stuck: a session frozen in
  // review, and no way to start next month's count without finding and cancelling it.
  const pooled = await makeProduct(`Sugar pooled ${suffix}`, "pooled", 40_000);
  const next = await createStockCount(shop.id, location.id, {
    name: `Next month ${suffix}`, blindCount: false, productIds: [pooled.id],
  }, { userId: counter.id });
  assert.equal(next.status, "counting");
  // One open count per branch is the whole point of the key being unique, so put
  // it back before the next case asks for one.
  await cancelStockCount(shop.id, location.id, next.id, { note: "test cleanup" }, { userId: counter.id });
});

test("a product with no size to count is an error, not an empty count", async () => {
  const onlyPerPack = await makeProduct(`Dal per pack ${suffix}`, "per_pack", 10_000);
  await db.productSellingUnit.deleteMany({ where: { productId: onlyPerPack.id } });
  await assert.rejects(
    createStockCount(shop.id, location.id, {
      name: `Per pack only ${suffix}`, blindCount: false, productIds: [onlyPerPack.id],
    }, { userId: counter.id }),
    (error) => {
      assert.equal(error.code, "STOCK_COUNT_PER_PACK_ONLY");
      assert.equal(error.statusCode, 422);
      assert.match(error.message, /Add a size/i, "the message says what to do instead");
      return true;
    },
    "counting nothing is not what the shopkeeper asked for",
  );
});

test("a shop with no per-pack products is completely unaffected", async () => {
  const a = await makeProduct(`Poha ${suffix}`, "pooled", 5_000);
  const b = await makeProduct(`Besan ${suffix}`, "pooled", 6_000);
  const session = await createStockCount(shop.id, location.id, {
    name: `Ordinary ${suffix}`, blindCount: false, productIds: [a.id, b.id],
  }, { userId: counter.id });

  assert.equal(session.lines.length, 2);
  assert.deepEqual(session.excludedPerPackProducts, [], "nothing to report when nothing was skipped");
});

/**
 * A purchase order has the same shape of problem, at the other end of the shop.
 *
 * Its line carries `orderedBaseQty` and nothing else, so there is no way to say
 * how many 1 kg packets and how many 5 kg bags were ordered — and receiving one
 * cannot attribute the goods to a pack. The refusal used to arrive at the
 * RECEIVING DESK, with the order already sent to the supplier and the stock
 * physically standing there unbookable. Stock In takes a pack and works for these
 * products today, so the order is refused up front and points there instead.
 */
test("a per-pack product cannot be put on a purchase order at all", async () => {
  const { createPurchaseOrder } = await import("../src/modules/purchase-orders/purchaseOrders.service.js");
  const perPack = await makeProduct(`Maida per pack ${suffix}`, "per_pack", 30_000);

  await assert.rejects(
    createPurchaseOrder(shop.id, {
      supplierName: "Local mill",
      expectedOn: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
      items: [{ productId: perPack.id, orderedBaseQty: 3_000, expectedRate: 240 }],
    }, { userId: counter.id }),
    (error) => {
      assert.equal(error.code, "PURCHASE_ORDER_PER_PACK_UNSUPPORTED");
      assert.equal(error.statusCode, 422);
      assert.match(error.message, /Stock In/, "the message names the path that does work");
      return true;
    },
    "ordering it would only fail once the goods had arrived",
  );
});

test("an ordinary product still orders normally", async () => {
  const { createPurchaseOrder } = await import("../src/modules/purchase-orders/purchaseOrders.service.js");
  const pooled = await makeProduct(`Suji pooled ${suffix}`, "pooled", 30_000);
  const order = await createPurchaseOrder(shop.id, {
    supplierName: "Local mill",
    expectedOn: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
    items: [{ productId: pooled.id, orderedBaseQty: 3_000, expectedRate: 240 }],
  }, { userId: counter.id });

  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].orderedBaseQty, 3_000);
});
