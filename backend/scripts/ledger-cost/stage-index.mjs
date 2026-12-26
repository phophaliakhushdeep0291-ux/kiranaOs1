// What the candidate index costs: node stage-index.mjs <database>
//
// Size, extra work per ledger row, building it with and without CONCURRENTLY while another
// connection keeps writing, and taking it away again.
import fs from "node:fs";
import { load, openApp, summary, timed } from "./app.mjs";
import { INDEXES } from "./indexes.mjs";
import { openAdmin } from "./server.mjs";

const [name] = process.argv.slice(2);
const { db, close } = await openApp(name);
const writer = openAdmin(name); const watcher = openAdmin(name);
const [{ shopId }] = await db.$queryRawUnsafe(`SELECT "shopId" FROM lc_shop WHERE n = 0`);
const out = { load: [], size: {}, insert: {}, build: {}, drop: {} };
const one = async (sql) => Number((await db.$queryRawUnsafe(sql))[0].n);
const dropAll = async () => { for (const index of Object.values(INDEXES)) await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "${index.name}"`); };
const BATCH = 2000;

// The same mix the shop writes: copies of real-shaped rows with fresh ids, added and then taken back.
let serial = 0;
const columns = (await db.$queryRawUnsafe(`SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'FinancialLedger' ORDER BY ordinal_position`)).map((row) => row.name);
const insert = () => {
  serial += 1;
  const fresh = {
    id: `lc_id(now()::timestamp, row_number() OVER (), 'i${serial}')`, idempotencyKey: `'cost:${serial}:' || l."id"`,
    purchaseBillId: `CASE WHEN l."purchaseBillId" IS NOT NULL THEN lc_id(now()::timestamp, row_number() OVER (), 'p${serial}') END`,
  };
  return `INSERT INTO "FinancialLedger" (${columns.map((column) => `"${column}"`)}) SELECT ${columns.map((column) => fresh[column] ?? `l."${column}"`)}
    FROM (SELECT * FROM "FinancialLedger" WHERE "shopId" = '${shopId}' AND "idempotencyKey" NOT LIKE 'cost:%' ORDER BY "businessDate" DESC LIMIT ${BATCH}) l`;
};

out.tableRows = await one(`SELECT count(*) AS n FROM "FinancialLedger"`);
out.ledgerTableMB = Number((await one(`SELECT pg_relation_size('"FinancialLedger"') AS n`) / 1048576).toFixed(1));
out.existingIndexesMB = Number((await one(`SELECT pg_indexes_size('"FinancialLedger"') AS n`) / 1048576).toFixed(1));

// Each round reads the whole table several times, so a table of millions of rows gets fewer rounds.
const large = out.tableRows > 1_000_000;
await dropAll();
const kinds = ["none", "full", "partial"];
const work = Object.fromEntries(kinds.map((kind) => [kind, { ms: [], walBytes: [], walRecords: [], fullPages: [], pagesTouched: [] }]));
for (let round = 0; round < (large ? 3 : 6); round += 1) {
  out.load.push(load()[0]);
  for (const kind of round % 2 ? kinds.toReversed() : kinds) {
    if (kind !== "none") await db.$executeRawUnsafe(INDEXES[kind].create);
    if (kind !== "none") out.size[kind] = { MB: Number((await one(`SELECT pg_relation_size('"${INDEXES[kind].name}"') AS n`) / 1048576).toFixed(2)) };
    const [row] = await db.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) ${insert()}`);
    const { Plan, ...times } = row["QUERY PLAN"][0];
    work[kind].ms.push(times["Execution Time"]);
    work[kind].walBytes.push(Plan["WAL Bytes"]); work[kind].walRecords.push(Plan["WAL Records"]); work[kind].fullPages.push(Plan["WAL FPI"]);
    work[kind].pagesTouched.push(Plan["Shared Hit Blocks"] + Plan["Shared Read Blocks"]);
    await db.$executeRawUnsafe(`DELETE FROM "FinancialLedger" WHERE "idempotencyKey" LIKE 'cost:%' AND "shopId" = '${shopId}'`);
    await db.$executeRawUnsafe(`VACUUM "FinancialLedger"`);
    await dropAll();
  }
}
const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
for (const kind of kinds) out.insert[kind] = { batch: BATCH, rounds: work[kind].ms.length, medianMsPerRow: Number((middle(work[kind].ms) / BATCH).toFixed(4)), walBytesPerRow: Math.round(middle(work[kind].walBytes) / BATCH), fullPageImages: middle(work[kind].fullPages), walRecordsPerRow: Number((middle(work[kind].walRecords) / BATCH).toFixed(2)), pagesTouchedPerRow: Number((middle(work[kind].pagesTouched) / BATCH).toFixed(1)) };

// Another till keeps selling during the build. How long is its longest wait?
let writing = true; let slowest = 0; let writes = 0;
async function keepWriting() {
  while (writing) {
    writes += 1;
    const took = await timed(() => writer.$executeRawUnsafe(`INSERT INTO "FinancialLedger" ("id","shopId","sourceType","sourceId","entryType","direction","amountPaise","businessDate","idempotencyKey") VALUES ('cost-w-${writes}-${serial}', '${shopId}', 'cost', 'cost', 'sale', 'credit', 1, now(), 'cost:w:${serial}:${writes}')`));
    slowest = Math.max(slowest, took);
  }
}
const during = async (statement) => {
  writing = true; slowest = 0; serial += 1; const before = writes;
  const busy = keepWriting();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const buildMs = await timed(() => db.$executeRawUnsafe(statement));
  writing = false; await busy;
  return { ms: buildMs, longestWaitMs: slowest, writes: writes - before };
};
const builds = {};
for (let round = 0; round < (large ? 3 : 5); round += 1) for (const kind of ["full", "partial"]) {
  const plain = INDEXES[kind].create;
  const modes = [["plain", plain, `DROP INDEX "${INDEXES[kind].name}"`], ["concurrently", plain.replace("CREATE INDEX", "CREATE INDEX CONCURRENTLY"), `DROP INDEX CONCURRENTLY "${INDEXES[kind].name}"`]];
  for (const [mode, create, drop] of round % 2 ? modes.toReversed() : modes) {
    out.load.push(load()[0]);
    ((builds[kind] ??= {})[mode] ??= []).push({ create: await during(create), drop: await during(drop) });
  }
}
for (const [kind, modes] of Object.entries(builds)) for (const [mode, runs] of Object.entries(modes)) {
  const of = (part) => ({ ...summary(runs.map((run) => run[part].ms)), longestWaitForAWriterMs: Number(Math.max(...runs.map((run) => run[part].longestWaitMs)).toFixed(1)) });
  (out.build[kind] ??= {})[mode] = of("create"); (out.drop[kind] ??= {})[mode] = of("drop");
}

// A build that is stopped half-way: what does it leave, and does "IF NOT EXISTS" repair it?
const conc = INDEXES.full.create.replace("CREATE INDEX", "CREATE INDEX CONCURRENTLY IF NOT EXISTS");
await db.$executeRawUnsafe(`SET statement_timeout = '30ms'`);
const stopped = await db.$executeRawUnsafe(conc).then(() => "finished before it was stopped", (error) => (/statement timeout/.test(error.message) ? "stopped" : error.message));
await db.$executeRawUnsafe(`SET statement_timeout = 0`);
const valid = async () => (await watcher.$queryRawUnsafe(`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('"${INDEXES.full.name}"')`))[0]?.valid ?? "no index";
out.interruptedBuild = { build: stopped, leavesValidIndex: await valid() };
await db.$executeRawUnsafe(conc);
out.interruptedBuild.validAfterIfNotExistsAgain = await valid();
await dropAll();

await db.$executeRawUnsafe(`DELETE FROM "FinancialLedger" WHERE "idempotencyKey" LIKE 'cost:%' AND "shopId" = '${shopId}'`);
await db.$executeRawUnsafe(`VACUUM "FinancialLedger"`);
out.load = { min: Math.min(...out.load), max: Math.max(...out.load) };
fs.writeFileSync(process.env.LEDGER_COST_OUT, JSON.stringify(out, null, 2));
await writer.$disconnect(); await watcher.$disconnect(); await close();
