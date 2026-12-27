import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createIntegrationContext, resetDatabase } from "./setup.js";
import { createTenant, createProduct } from "./factories.js";
import { evaluateEntity, createRun, executeRun, collectEntitiesForPeriod } from "../../src/modules/assurance/evaluation.service.js";
import { RULES_BY_CODE } from "../../src/modules/assurance/rules/index.js";
import { runTransactionTriggeredAssurance, runScheduledAssurance, recomputeBaselinesForShops, handleAssuranceJob, collectSweepEntities } from "../../src/workers/assurance.worker.js";
import { buildAssuranceReport } from "../../src/modules/assurance/report.service.js";
import { moneyShadows } from "../../src/utils/money.js";

const ctx = await createIntegrationContext();
if (ctx.skip) {
  test("assurance reliability unavailable", { skip: ctx.reason }, () => {});
} else {
  after(() => ctx.close());
  const rule = RULES_BY_CODE.BILL_MARKED_PAID_WITHOUT_PAYMENTS;
  async function fixture() {
    await resetDatabase(ctx.db);
    const { shop } = await createTenant(ctx.db);
    const bill = await ctx.db.bill.create({ data: { shopId: shop.id, billNo: "RELIABILITY-1",
      subtotal: 100, grandTotal: 100, paidAmount: 100, ...moneyShadows({ subtotal: 100, grandTotal: 100, paidAmount: 100 }) } });
    return { shop, bill, entity: { entityType: "BILL", entityId: bill.id } };
  }
  async function finding(shopId) {
    return ctx.db.auditFinding.findFirst({ where: { shopId }, include: {
      rules: { orderBy: { ruleCode: "asc" } }, statusHistory: { orderBy: { createdAt: "asc" } },
    } });
  }
  async function runWith(shopId, entity, rules = [rule]) {
    const run = await createRun(shopId, { runType: "MANUAL" }, ctx.db);
    return executeRun(shopId, run, [entity], { client: ctx.db, rules });
  }

  test("incomplete checks preserve findings; completed rechecks resolve and reopen recurring problems", async () => {
    const { shop, bill, entity } = await fixture();
    await runWith(shop.id, entity);
    const before = await finding(shop.id);
    assert.equal(before.status, "OPEN");
    const broken = { ...rule, evaluate() { throw Error("Injected rule failure"); } };
    const partial = await runWith(shop.id, entity, [broken]);
    assert.equal(partial.status, "PARTIAL");
    assert.equal(partial.complete, false);
    const stored = await ctx.db.auditRun.findUnique({ where: { id: partial.runId } });
    assert.equal(JSON.parse(stored.summaryJson).ruleFailureCount, 1);
    assert.deepEqual(await finding(shop.id), before);
    const evaluation = await ctx.db.auditEvaluation.findFirst({ where: { auditRunId: partial.runId } });
    assert.equal(JSON.parse(evaluation.resultJson).complete, false);
    // Disabling a rule cannot certify that the financial condition was fixed.
    await ctx.db.auditRule.create({ data: { shopId: shop.id, ruleCode: rule.ruleCode, enabled: false } });
    await runWith(shop.id, entity);
    assert.deepEqual(await finding(shop.id), before);
    await ctx.db.auditRule.deleteMany({ where: { shopId: shop.id } });
    const payment = await ctx.db.payment.create({ data: { shopId: shop.id, billId: bill.id,
      mode: "cash", amount: 100, ...moneyShadows({ amount: 100 }) } });
    assert.equal((await runWith(shop.id, entity)).status, "COMPLETED");
    assert.equal((await finding(shop.id)).status, "CORRECTED");
    // Simulate a later canonical-data regression.
    await ctx.db.payment.delete({ where: { id: payment.id } });
    await runWith(shop.id, entity);
    await runWith(shop.id, entity);
    const reopened = await finding(shop.id);
    assert.equal(reopened.id, before.id);
    assert.equal(reopened.status, "OPEN");
    assert.equal(reopened.reopenCount, 1);
    assert.match(reopened.statusHistory.at(-1).comment, /detected again/);
  });

  test("failed history persistence rolls back the evaluation, finding and evidence together", async () => {
    const { shop, bill } = await fixture();
    const run = await createRun(shop.id, { runType: "MANUAL" }, ctx.db);
    const failingClient = new Proxy(ctx.db, { get(target, property) {
      if (property === "$transaction") return (work, options) => target.$transaction(tx => work(new Proxy(tx, {
        get(transaction, key) {
          if (key === "auditFindingStatusHistory") return { create() { throw Error("History unavailable"); } };
          return transaction[key];
        },
      })), options);
      return target[property];
    } });
    await assert.rejects(evaluateEntity(shop.id, "BILL", bill.id, {
      runId: run.id, client: failingClient, rules: [rule],
    }), /History unavailable/);
    for (const model of ["auditEvaluation", "auditFinding", "auditFindingRule", "auditEvidenceRequirement", "auditFindingStatusHistory"]) {
      assert.equal(await ctx.db[model].count({ where: { shopId: shop.id } }), 0, model);
    }
    await evaluateEntity(shop.id, "BILL", bill.id, { runId: run.id, client: ctx.db, rules: [rule] });
    assert.equal(await ctx.db.auditFinding.count({ where: { shopId: shop.id } }), 1);
  });

  test("coverage distinguishes exactly 2,000 records from an actually truncated period", async () => {
    const { shop } = await fixture();
    const range = { from: new Date(0), to: new Date(), entityTypes: ["BILL"] };
    const clientFor = count => ({ bill: { async findMany(query) {
      assert.equal(query.where.shopId, shop.id);
      return Array.from({ length: Math.min(count, query.take) }, (_, i) => ({ id: `bill-${i}` }));
    } } });
    const exact = await collectEntitiesForPeriod(shop.id, { ...range, client: clientFor(2000) });
    assert.equal(exact.entities.length, 2000);
    assert.deepEqual(exact.truncated, []);
    const capped = await collectEntitiesForPeriod(shop.id, { ...range, client: clientFor(2001) });
    assert.equal(capped.entities.length, 2000);
    assert.deepEqual(capped.truncated, [{ entityType: "BILL", cap: 2000 }]);
    const run = await createRun(shop.id, { runType: "MANUAL", scope: { truncated: capped.truncated } }, ctx.db);
    const result = await executeRun(shop.id, run, [], { client: ctx.db });
    assert.equal(result.status, "PARTIAL");
    assert.equal(result.complete, false);
    assert.deepEqual(JSON.parse((await ctx.db.auditRun.findUnique({ where: { id: run.id } })).summaryJson).truncated, capped.truncated);
  });

  test("a failed durable evaluation rejects the job so BullMQ can retry", async () => {
    const { shop } = await fixture();
    await assert.rejects(runTransactionTriggeredAssurance({ shopId: shop.id, entityType: "BILL", entityId: "missing-bill" }),
      error => error.code === "ASSURANCE_EVALUATION_INCOMPLETE" && Boolean(error.runId));
    const run = await ctx.db.auditRun.findFirst({ where: { shopId: shop.id } });
    assert.equal(run.status, "FAILED");
    assert.ok(run.completedAt);
  });

  test("reports count distinct evaluated records, including healthy records, and expose incomplete runs", async () => {
    const { shop, entity } = await fixture();
    await runWith(shop.id, entity);
    await runWith(shop.id, entity);
    const healthyBill = await ctx.db.bill.create({ data: { shopId: shop.id, billNo: "HEALTHY-2",
      subtotal: 100, grandTotal: 100, paidAmount: 100, ...moneyShadows({ subtotal: 100, grandTotal: 100, paidAmount: 100 }) } });
    await ctx.db.payment.create({ data: { shopId: shop.id, billId: healthyBill.id,
      mode: "cash", amount: 100, ...moneyShadows({ amount: 100 }) } });
    await runWith(shop.id, { entityType: "BILL", entityId: healthyBill.id });
    await runWith(shop.id, entity, [{ ...rule, evaluate() { throw Error("Unavailable check"); } }]);
    const report = await buildAssuranceReport(shop.id, { from: new Date(0), to: new Date() });
    assert.equal(report.coverage.auditRuns, 4);
    assert.equal(report.coverage.evaluationAttempts, 4);
    assert.equal(report.coverage.transactionsReviewed, 2);
    assert.deepEqual(report.coverage.entitiesByType, { BILL: 2 });
    assert.equal(report.coverage.incompleteRuns, 1);
    assert.deepEqual(report.coverage.runsByStatus, { COMPLETED: 3, PARTIAL: 1 });
    const foreign = await createTenant(ctx.db);
    const empty = await buildAssuranceReport(foreign.shop.id, { from: new Date(0), to: new Date() });
    assert.equal(empty.coverage.transactionsReviewed, 0);
  });

  test("scheduled runs page every active tenant and catch late expenses and sync-only activity", async () => {
    await resetDatabase(ctx.db);
    const first = await createTenant(ctx.db);
    const second = await createTenant(ctx.db);
    const third = await createTenant(ctx.db);
    const idle = await createTenant(ctx.db);
    const old = new Date(Date.now() - 10 * 86400000);
    const expense = await ctx.db.expense.create({ data: { shopId: first.shop.id,
      title: "Late receipt", category: "transport", amount: 120, spentAt: old } });
    const sync = await ctx.db.offlineSyncEvent.create({ data: { shopId: second.shop.id,
      eventId: "sync-only", type: "PRODUCT_CREATE", status: "failed", error: "Retry required" } });
    const product = await createProduct(ctx.db, third.shop.id, { createdAt: old, updatedAt: old });
    const purchase = await ctx.db.purchaseHistory.create({ data: { shopId: third.shop.id,
      productId: product.id, supplierName: "QA supplier", qtyBase: 1, pricePerRateUnit: 100,
      totalCost: 100, billAmount: 100 } });
    const result = await runScheduledAssurance({ shopLimit: 1, lookbackHours: 24 });
    assert.equal(result.shopsConsidered, 3);
    assert.equal(result.shopsEvaluated, 3);
    assert.equal(result.complete, true);
    const rows = await ctx.db.auditEvaluation.findMany({ select: { sourceEntityId: true, sourceEntityType: true } });
    for (const id of [expense.id, sync.id, purchase.id]) assert.ok(rows.some(row => row.sourceEntityId === id), id);
    assert.equal(await ctx.db.auditRun.count({ where: { shopId: idle.shop.id } }), 0);
    const refresh = await recomputeBaselinesForShops({ shopLimit: 1 });
    assert.equal(refresh.shopsProcessed, 3);
    const scoped = await runScheduledAssurance({ shopLimit: 1, shopIds: [second.shop.id, first.shop.id, first.shop.id] });
    assert.equal(scoped.shopsConsidered, 2);
    assert.equal(new Set(scoped.results.map(row => row.shopId)).size, 2);
  });

  test("scheduled coverage includes a new payment on an old bill while manual date scope stays unchanged", async () => {
    const { shop, bill } = await fixture();
    const old = new Date(Date.now() - 10 * 86400000);
    await ctx.db.bill.update({ where: { id: bill.id }, data: { createdAt: old, updatedAt: old } });
    await ctx.db.payment.create({ data: { shopId: shop.id, billId: bill.id, mode: "cash", amount: 100 } });
    const scope = { from: new Date(Date.now() - 86400000), to: new Date(), entityTypes: ["BILL"] };
    assert.equal((await collectEntitiesForPeriod(shop.id, scope)).entities.length, 0);
    assert.deepEqual((await collectEntitiesForPeriod(shop.id, { ...scope, includeRecentChanges: true })).entities,
      [{ entityType: "BILL", entityId: bill.id }]);
  });

  test("a scheduled tenant failure does not prevent another tenant's check and rejects the queue job", async () => {
    const { shop: broken } = await fixture();
    const healthy = await createTenant(ctx.db);
    await ctx.db.expense.create({ data: { shopId: healthy.shop.id, title: "Transport", category: "transport", amount: 100 } });
    const delegate = ctx.db.auditRule;
    const original = delegate.findMany;
    delegate.findMany = query => {
      if (query.where.shopId === broken.id) throw Error("Tenant configuration unavailable");
      return original(query);
    };
    try {
      await assert.rejects(handleAssuranceJob({ name: "RUN_SCHEDULED_ASSURANCE", timestamp: Date.now(),
        data: { shopLimit: 1, shopIds: [broken.id, healthy.shop.id] } }),
        error => error.code === "ASSURANCE_SWEEP_INCOMPLETE");
      assert.equal((await ctx.db.auditRun.findFirst({ where: { shopId: broken.id } })).status, "FAILED");
      assert.equal((await ctx.db.auditRun.findFirst({ where: { shopId: healthy.shop.id } })).status, "COMPLETED");
    } finally { delegate.findMany = original; }
  });

  // The scheduled job exactly as src/workers/index.js hands it to the handler.
  const HOUR = 3600000;
  const hoursAgo = hours => new Date(Date.now() - hours * HOUR);
  const sweep = (extra = {}) => handleAssuranceJob({ name: "RUN_SCHEDULED_ASSURANCE", id: "sweep-1",
    attemptsMade: 0, data: { lookbackHours: 26 }, ...extra });
  const expenseAt = (shopId, title, hours) => ctx.db.expense.create({ data: { shopId, title, category: "transport",
    amount: 100, spentAt: hoursAgo(hours), createdAt: hoursAgo(hours), updatedAt: hoursAgo(hours) } });
  async function checkedIn(run) {
    const rows = await ctx.db.auditEvaluation.findMany({ where: { auditRunId: run.runId, sourceEntityType: "EXPENSE" } });
    const expenses = await ctx.db.expense.findMany({ where: { id: { in: rows.map(row => row.sourceEntityId) } } });
    return expenses.map(row => row.title).sort();
  }
  async function sweptShop(sweptHoursAgo) {
    await resetDatabase(ctx.db);
    const { shop } = await createTenant(ctx.db);
    await expenseAt(shop.id, "already checked", sweptHoursAgo + 5);
    const previous = await runScheduledAssurance({ to: hoursAgo(sweptHoursAgo), lookbackHours: 26 });
    assert.deepEqual(await checkedIn(previous.results[0]), ["already checked"]);
    return shop;
  }

  test("a sweep that starts late checks everything recorded since the shop's last sweep", async () => {
    const shop = await sweptShop(40);
    await expenseAt(shop.id, "in the gap", 35);
    await expenseAt(shop.id, "recent", 1);
    const late = await sweep();
    assert.deepEqual(await checkedIn(late.results[0]), ["in the gap", "recent"]);
    const run = await ctx.db.auditRun.findUnique({ where: { id: late.results[0].runId } });
    assert.ok(run.periodFrom < hoursAgo(40), "the window overlaps the previous one");
  });

  test("a sweep that starts on time keeps its usual window", async () => {
    const shop = await sweptShop(24);
    await expenseAt(shop.id, "inside the overlap", 25);
    await expenseAt(shop.id, "recent", 1);
    const normal = await sweep();
    assert.deepEqual(await checkedIn(normal.results[0]), ["inside the overlap", "recent"]);
    const run = await ctx.db.auditRun.findUnique({ where: { id: normal.results[0].runId } });
    assert.ok(Math.abs(run.periodTo - run.periodFrom - 26 * HOUR) < 60000, "still a 26-hour window");
  });

  test("the window ends when the sweep starts, not when BullMQ made the job a day earlier", async () => {
    const shop = await sweptShop(24);
    await expenseAt(shop.id, "recent", 1);
    const result = await sweep({ timestamp: hoursAgo(24).getTime() });
    assert.deepEqual(await checkedIn(result.results[0]), ["recent"]);
  });

  test("a shop that opened while the worker was down is swept from its first record", async () => {
    await resetDatabase(ctx.db);
    const { shop } = await createTenant(ctx.db);
    await expenseAt(shop.id, "first day", 60);
    const late = await sweep();
    assert.deepEqual(await checkedIn(late.results[0]), ["first day"]);
  });

  test("a late sweep's retry covers the whole gap again, and the next sweep moves on", async () => {
    const shop = await sweptShop(40);
    const gap = await expenseAt(shop.id, "in the gap", 35);
    await expenseAt(shop.id, "recent", 1);
    const delegate = ctx.db.expense;
    const original = delegate.findFirst;
    const failOnGap = () => { delegate.findFirst = query => {
      if (query.where.id === gap.id) throw Error("Injected read failure");
      return original(query);
    }; };
    const latest = async () => {
      const run = await ctx.db.auditRun.findFirst({ where: { shopId: shop.id }, orderBy: { createdAt: "desc" } });
      return { runId: run.id, status: run.status };
    };
    try {
      failOnGap();
      await assert.rejects(sweep(), error => error.code === "ASSURANCE_SWEEP_INCOMPLETE");
      assert.equal((await latest()).status, "PARTIAL");
      delegate.findFirst = original;
      const retry = await sweep({ attemptsMade: 1 });
      assert.deepEqual(await checkedIn(retry.results[0]), ["in the gap", "recent"]);
      // One record that can never be checked is reported each time it is met, but
      // must not drag a growing window behind it night after night.
      failOnGap();
      await ctx.db.auditRun.deleteMany({ where: { id: retry.results[0].runId } });
      const nextNight = await sweep({ id: "sweep-2" });
      assert.deepEqual(await checkedIn(nextNight.results[0]), ["recent"]);
    } finally { delegate.findFirst = original; }
  });

  test("catching up on several busy days does not hit the 2,000-record limit", async () => {
    // 1,500 bills a day for three days: 4,500 in the window, never 2,000 in one step.
    const from = hoursAgo(72);
    const bills = Array.from({ length: 4500 }, (_, i) => ({ id: `bill-${i}`, at: from.getTime() + (i / 4500) * 72 * HOUR }));
    const none = { async findMany() { return []; } };
    const client = { expense: none, purchaseReceipt: none, purchaseHistory: none, dailyClosingSnapshot: none,
      offlineSyncEvent: none, customer: none, product: none,
      bill: { async findMany({ where, take }) {
        const { gte, lte } = where.OR[0].createdAt;
        return bills.filter(row => row.at >= gte.getTime() && row.at <= lte.getTime()).slice(0, take);
      } } };
    let passes = 0;
    client.expense = { async findMany() { passes += 1; return []; } };
    const window = { from, to: new Date(), stepMs: 26 * HOUR, client };
    const { entities, truncated } = await collectSweepEntities("shop", window);
    assert.equal(entities.length, 4500);
    assert.deepEqual(truncated, []);
    assert.equal(passes, 4, "the whole window once, then three steps");
    passes = 0;
    await collectSweepEntities("shop", { ...window, client: { ...client, bill: none } });
    assert.equal(passes, 1, "a window under the limit is read once");
    // One step over the limit is still reported, never hidden.
    assert.deepEqual((await collectSweepEntities("shop", { ...window, stepMs: 72 * HOUR + 60000 })).truncated, [{ entityType: "BILL", cap: 2000 }]);
  });

  test("configuration failures finish the run instead of leaving it running forever", async () => {
    const { shop } = await fixture();
    const run = await createRun(shop.id, { runType: "MANUAL" }, ctx.db);
    const client = new Proxy(ctx.db, { get(target, key) {
      return key === "auditRule" ? { findMany() { throw Error("Configuration unavailable"); } } : target[key];
    } });
    await assert.rejects(executeRun(shop.id, run, [], { client }), /Configuration unavailable/);
    const stored = await ctx.db.auditRun.findUnique({ where: { id: run.id } });
    assert.equal(stored.status, "FAILED");
    assert.ok(stored.completedAt);
  });
}
