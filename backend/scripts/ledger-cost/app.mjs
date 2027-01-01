// Starts the application's own database layer and services against one test database, either
// directly (timed runs) or through the counting proxy (counted runs).
import os from "node:os";
import { databaseUrl } from "./server.mjs";
import { startWireCounter } from "./wire-counter.mjs";

export async function openApp(name, { counted = false, connections = 1 } = {}) {
  let wire = null;
  const url = databaseUrl(name, { connection_limit: connections, ...(counted ? { statement_cache_size: 0 } : {}) });
  if (counted) {
    wire = await startWireCounter({ host: url.hostname, port: Number(url.port || 5432) });
    url.hostname = "127.0.0.1"; url.port = String(wire.port);
  }
  for (const key of ["DATABASE_URL", "DIRECT_DATABASE_URL", "TEST_DATABASE_URL", "POSTGRES_TEST_DATABASE_URL"]) process.env[key] = String(url);
  Object.assign(process.env, { NODE_ENV: "test", ALLOW_POSTGRES_TEST_DB: "true", REQUIRE_POSTGRES_TEST_DB: "true", FORCE_DB_TESTS: "true", DOTENV_CONFIG_PATH: "/dev/null" });
  const { buildTestEnv } = await import("../test-db-utils.js");
  Object.assign(process.env, buildTestEnv());
  const { default: db } = await import("../../src/db.js");
  await db.$connect();
  return { db, wire, close: async () => { await db.$disconnect(); wire?.close(); } };
}

export const flags = globalThis.__ledgerCost ??= {};

/** Switches candidates on for one call. */
export async function withFlags(on, work) {
  Object.assign(flags, on);
  try { return await work(); } finally { for (const key of Object.keys(on)) delete flags[key]; }
}

export const load = () => os.loadavg().map((value) => Number(value.toFixed(1)));

export function summary(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (share) => Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))].toFixed(2));
  return { runs: sorted.length, medianMs: at(0.5), p95Ms: at(0.95) };
}

export async function timed(work) {
  const start = performance.now();
  await work();
  return performance.now() - start;
}

/** What a counted run sent: statements by kind, round trips, rows and bytes sent back. */
export function tally(statements) {
  const byKind = {};
  for (const { kind } of statements) byKind[kind] = (byKind[kind] ?? 0) + 1;
  return { statements: statements.length, rows: statements.reduce((sum, row) => sum + row.rows, 0), bytes: statements.reduce((sum, row) => sum + row.bytes, 0), byKind };
}

const ID = /'?\b(c[0-9a-z]{24}|supplier_payment_[0-9a-f]+|purchase-\d+)\b'?(::text)?/g;

/** A plan without ids and with the long lists cut short: node, index, conditions, rows, buffers. */
export function anonymousPlan({ Plan, "Planning Time": planning, "Execution Time": execution, JIT }) {
  const clean = (value) => value?.replace(ID, "<id>").replace(/<id>(,\s*<id>)+/g, (list) => `<${list.split(",").length} ids>`);
  const node = (plan) => Object.fromEntries(Object.entries({
    node: plan["Node Type"], index: plan["Index Name"], table: plan["Relation Name"], indexCond: clean(plan["Index Cond"]), filter: clean(plan.Filter),
    rows: plan["Actual Rows"], loops: plan["Actual Loops"] > 1 ? plan["Actual Loops"] : undefined, estimatedRows: plan["Plan Rows"], rowsRemovedByFilter: plan["Rows Removed by Filter"], heapBlocks: plan["Exact Heap Blocks"],
    buffersHit: plan["Shared Hit Blocks"], buffersRead: plan["Shared Read Blocks"], children: plan.Plans?.map(node),
  }).filter(([, value]) => value !== undefined));
  return { executionMs: execution, planningMs: planning, ...(JIT ? { jit: true } : {}), plan: node(Plan) };
}

/** Pages a plan touched, whether they were already in memory or not. */
export const pages = ({ Plan }) => ({ hit: Plan["Shared Hit Blocks"], read: Plan["Shared Read Blocks"], total: Plan["Shared Hit Blocks"] + Plan["Shared Read Blocks"] });
