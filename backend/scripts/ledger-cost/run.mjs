// Measures what supplier history and journal posting cost PostgreSQL, and what the candidate
// changes would save or cost. See docs/LEDGER_COST_2026-12-27.md.
//
//   cd backend
//   POSTGRES_TEST_DATABASE_URL=postgresql://… node scripts/ledger-cost/run.mjs [small] [busy] [four] [sweep]
//
// Without a name it runs all four parts, one after the other: about 25 minutes and 2 GB of disk.
// `small` alone takes about 2 minutes, more on a busy machine. The role needs CREATEDB and nothing
// more. Each part makes its own database (named artha_test_20_*), writes its numbers into the
// evidence file and drops the database, also when it fails. LEDGER_COST_KEEP=1 keeps it and reuses it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PREFIX, databaseUrl, openAdmin } from "./server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const backend = path.resolve(here, "../..");
const evidence = process.env.LEDGER_COST_EVIDENCE || path.resolve(backend, "../docs/evidence/ledger-cost-2026-12-27.json");
const keep = process.env.LEDGER_COST_KEEP === "1";
const PARTS = {
  small: { fill: ["small", "1"], stages: ["reads counted", "reads timed", "reads first", "posting counted", "posting timed", "index", "behaviour"] },
  busy: { fill: ["busy", "1"], stages: ["reads counted", "reads timed", "reads first", "posting counted", "posting timed", "index", "behaviour"] },
  four: { fill: ["busy", "4"], stages: ["reads counted", "reads timed", "reads first", "posting timed", "index"] },
  sweep: { stages: ["sweep"] },
};
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(PARTS);
for (const part of wanted) if (!PARTS[part]) throw new Error(`Unknown part "${part}". Choose from ${Object.keys(PARTS).join(", ")}.`);

const hide = (text) => String(text ?? "").replace(/postgres(ql)?:\/\/[^\s"']+/g, "<url>");
function node(args, env) {
  const result = spawnSync(process.execPath, args, { cwd: backend, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { HOME: process.env.HOME, PATH: process.env.PATH, ...env } });
  if (result.status !== 0) throw new Error(`${args.slice(0, 5).join(" ")} failed\n${hide(result.stdout).slice(-2000)}\n${hide(result.stderr).slice(-4000)}`);
}

const admin = openAdmin("postgres");
const exists = async (name) => (await admin.$queryRawUnsafe("SELECT 1 FROM pg_database WHERE datname = $1", name)).length > 0;
const drop = (name) => admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}"`);
const base = `${PREFIX}_base`;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-cost-"));
const saved = fs.existsSync(evidence) ? JSON.parse(fs.readFileSync(evidence, "utf8")) : {};

try {
  if (!(await exists(base))) {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${base}"`);
    const url = String(databaseUrl(base));
    node(["scripts/setup-test-db.js"], { NODE_ENV: "test", DOTENV_CONFIG_PATH: "/dev/null", ALLOW_POSTGRES_TEST_DB: "true", REQUIRE_POSTGRES_TEST_DB: "true", DATABASE_URL: url, DIRECT_DATABASE_URL: url, TEST_DATABASE_URL: url, POSTGRES_TEST_DATABASE_URL: url });
  }
  const settings = await admin.$queryRawUnsafe(`SELECT name, current_setting(name) AS value FROM pg_settings WHERE name IN ('server_version', 'shared_buffers', 'work_mem', 'random_page_cost', 'synchronous_commit', 'fsync', 'jit', 'max_pred_locks_per_relation')`);
  saved.machine = { cpu: os.cpus()[0].model, memoryGB: Math.round(os.totalmem() / 2 ** 30), node: process.version, postgres: Object.fromEntries(settings.map((row) => [row.name, row.value])), connection: "loopback, no network" };

  for (const part of wanted) {
    const name = `${PREFIX}_${part}`;
    const stage = (file, ...args) => {
      const out = path.join(scratch, `${part}.json`);
      const began = Date.now();
      node(["--import", "./scripts/ledger-cost/candidates.mjs", `scripts/ledger-cost/stage-${file}.mjs`, name, ...args], { LEDGER_COST_SERVER_URL: String(databaseUrl("postgres")), LEDGER_COST_OUT: out });
      console.log(`${part}: ${[file, ...args].join(" ")} (${Math.round((Date.now() - began) / 1000)} s, load ${os.loadavg()[0].toFixed(1)})`);
      return JSON.parse(fs.readFileSync(out, "utf8"));
    };
    const { fill, stages } = PARTS[part];
    const result = { measuredAt: new Date().toISOString() };
    if (!(keep && await exists(name))) {
      await drop(name);
      await admin.$executeRawUnsafe(`CREATE DATABASE "${name}" TEMPLATE "${base}"`);
      if (fill) result.fixture = stage("fill", ...fill);
    } else result.fixture = saved[part]?.fixture;
    for (const line of stages) {
      const [file, mode] = line.split(" ");
      const value = stage(file, ...(mode ? [mode] : []));
      if (mode) (result[file] ??= {})[mode] = value; else result[file] = value;
    }
    saved[part] = result;
    // One line per innermost object, so that the file can be read and compared.
    fs.writeFileSync(evidence, `${JSON.stringify(saved, null, 1).replace(/\{[^{}[\]]*\}|\[[^{}[\]]*\]/g, (leaf) => leaf.replace(/\s*\n\s*/g, " "))}\n`);
    if (!keep) await drop(name); // before the next part needs the disk
  }
} finally {
  if (!keep) for (const name of [...wanted.map((part) => `${PREFIX}_${part}`), base]) await drop(name);
  await admin.$disconnect();
  fs.rmSync(scratch, { recursive: true, force: true });
}
