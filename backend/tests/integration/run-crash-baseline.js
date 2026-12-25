/**
 * Runs the server-crash baseline and prints one table row per boundary.
 *
 *   node --env-file="$HOME/.artha-test-postgres/test.env" \
 *     tests/integration/run-crash-baseline.js --repeat 3
 *
 * Only the server and login in POSTGRES_TEST_DATABASE_URL are used. The run makes a
 * database of its own on that server, refuses to touch one that already exists, and
 * drops it at the end. It accepts a server on this machine only.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DATABASE = "artha_test_26";
const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FILES = ["cash-sale", "credit-sale", "linked-return", "queued-return"]
  .map((name) => `tests/integration/sync-crash-${name}.integration.test.js`);
const RESULT_MARK = { passed: "passed", diverged: "DIVERGED", "not tested": "not tested" };

function readRepeat() {
  const index = process.argv.indexOf("--repeat");
  const repeat = index === -1 ? 1 : Number(process.argv[index + 1]);
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("--repeat needs a whole number, 1 or more");
  return repeat;
}

function databaseUrls() {
  const configured = process.env.POSTGRES_TEST_DATABASE_URL;
  if (!configured) throw new Error("Set POSTGRES_TEST_DATABASE_URL to the test-only PostgreSQL server");
  const url = new URL(configured);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Refusing a PostgreSQL server that is not on this machine");
  url.search = "";
  url.pathname = "/postgres";
  const admin = url.toString();
  url.pathname = `/${DATABASE}`;
  url.search = "?schema=public";
  return { admin, test: url.toString() };
}

/** Starts from nothing, so no other DATABASE_URL, queue or provider can leak in. */
function cleanEnv(url, extra) {
  const inherited = Object.fromEntries(["HOME", "PATH", "TMPDIR", "LANG", "CI"].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  return {
    ...inherited,
    NODE_ENV: "test",
    DOTENV_CONFIG_PATH: os.devNull,
    DATABASE_URL: url, DIRECT_DATABASE_URL: url, TEST_DATABASE_URL: url, POSTGRES_TEST_DATABASE_URL: url,
    ALLOW_POSTGRES_TEST_DB: "true", REQUIRE_POSTGRES_TEST_DB: "true", FORCE_DB_TESTS: "true",
    ...extra,
  };
}

let running = null;
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    interrupted = true;
    running?.kill("SIGTERM");
  });
}

function run(args, env, { quiet = false } = {}) {
  if (interrupted) throw new Error("Interrupted");
  return new Promise((resolve, reject) => {
    let output = "";
    running = spawn(process.execPath, args, { cwd: BACKEND_ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [running.stdout, running.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    running.once("error", reject);
    running.once("close", (code) => {
      running = null;
      if (interrupted) reject(new Error("Interrupted"));
      else if (code !== 0 && !quiet) reject(new Error(`${args.join(" ")} failed:\n${output}`));
      else resolve({ code, output });
    });
  });
}

function counts(output) {
  const count = (name) => Number(output.match(new RegExp(`^(?:ℹ|#) ${name} (\\d+)$`, "m"))?.[1] ?? NaN);
  return { tests: count("tests"), pass: count("pass"), fail: count("fail"), cancelled: count("cancelled"), skipped: count("skipped"), todo: count("todo") };
}

function printTable(runs) {
  const [first] = runs;
  const key = (row) => `${row.scenario}/${row.step}/${row.resend}`;
  const outcome = (row) => `${row.result}: ${row.detail ?? ""}`;
  const notes = [];
  const note = (text) => {
    if (!notes.includes(text)) notes.push(text);
    return notes.indexOf(text) + 1;
  };
  const cell = (row) => {
    if (!row) return "missing";
    const seen = new Set(runs.map((rows) => outcome(rows.find((other) => key(other) === key(row)) ?? { result: "missing" })));
    if (seen.size > 1) return `DIFFERS BETWEEN RUNS [${note([...seen].join(" / "))}]`;
    return row.detail ? `${RESULT_MARK[row.result]} [${note(row.detail)}]` : RESULT_MARK[row.result];
  };
  for (const scenario of new Set(first.map((row) => row.scenario))) {
    const rows = first.filter((row) => row.scenario === scenario);
    console.log(`\n### ${rows[0].title}\n\n| Server stopped | Where (at f013499b) | Same event ids | New event ids |\n|---|---|---|---|`);
    for (const step of new Set(rows.map((row) => row.step))) {
      const same = rows.find((row) => row.step === step && row.resend === "same");
      const fresh = rows.find((row) => row.step === step && row.resend === "new");
      console.log(`| ${step} | ${(same ?? fresh).at} | ${cell(same)} | ${cell(fresh)} |`);
    }
  }
  if (notes.length) console.log(`\n${notes.map((text, index) => `[${index + 1}] ${text}`).join("\n")}`);
  const healed = first.filter((row) => row.known && row.result === "passed");
  if (healed.length) {
    console.log(`\n${healed.length} case(s) listed in KNOWN_DIVERGENCES no longer diverge. Remove the entry so the strict test covers them again.`);
  }
}

async function main() {
  const repeat = readRepeat();
  const urls = databaseUrls();
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "crash-baseline-"));
  let admin = null;
  let created = false;
  try {
    await run(["node_modules/prisma/build/index.js", "generate", "--schema", "prisma-postgres/schema.prisma"], cleanEnv(urls.test));
    const { PrismaClient } = await import("../../generated/postgres-prisma-client/index.js").then((module) => module.default ?? module);
    admin = new PrismaClient({ datasources: { db: { url: urls.admin } } });
    const existing = await admin.$queryRaw`SELECT 1 FROM pg_database WHERE datname = ${DATABASE}`;
    if (existing.length) throw new Error(`Database ${DATABASE} already exists. Another run may be using it; drop it first if it is yours.`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${DATABASE}"`);
    created = true;
    await run(["scripts/setup-test-db.js"], cleanEnv(urls.test, { SKIP_PRISMA_GENERATE: "true" }));

    const runs = [];
    let failed = false;
    for (let round = 1; round <= repeat; round += 1) {
      const report = path.join(reportDir, `run-${round}.jsonl`);
      const total = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
      for (const file of FILES) {
        const startedAt = Date.now();
        const result = await run(
          ["--test", "--test-concurrency=1", "--test-timeout=120000", "--test-force-exit", "--test-reporter=spec", file],
          cleanEnv(urls.test, { CRASH_BASELINE_REPORT: report }),
          { quiet: true },
        );
        const count = counts(result.output);
        for (const name of Object.keys(total)) total[name] += count[name];
        console.log(`run ${round}/${repeat} ${path.basename(file)}: ${JSON.stringify(count)} in ${Math.round((Date.now() - startedAt) / 1000)} s, exit ${result.code}`);
        if (result.code !== 0) {
          failed = true;
          console.log(result.output);
        }
      }
      console.log(`run ${round}/${repeat} total: ${JSON.stringify(total)}`);
      runs.push(fs.readFileSync(report, "utf8").trim().split("\n").map((line) => JSON.parse(line)));
    }
    printTable(runs);
    if (failed) process.exitCode = 1;
  } finally {
    if (created) await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${DATABASE}" WITH (FORCE)`);
    await admin?.$disconnect();
    fs.rmSync(reportDir, { recursive: true, force: true });
    if (created) console.log(`\nDropped ${DATABASE}.`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
