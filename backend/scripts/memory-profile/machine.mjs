// The parts that touch this machine: scratch databases, the container's start line, and memory readings.
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const backend = fileURLToPath(new URL("../../", import.meta.url));
const here = fileURLToPath(new URL("./", import.meta.url));
export const work = mkdtempSync(path.join(os.tmpdir(), "memory-profile-"));
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const MiB = (bytes) => Math.round((bytes / 1048576) * 10) / 10;
const secrets = { JWT_SECRET: randomBytes(32).toString("hex"), LICENSE_SIGNING_SECRET: randomBytes(32).toString("hex"), METRICS_TOKEN: randomBytes(24).toString("hex"), INTEGRATION_SIGNING_SECRET: randomBytes(32).toString("hex") };

export function summary(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const round = (v) => Math.round(v * 10) / 10;
  return { median: round(middle), low: round(sorted[0]), high: round(sorted.at(-1)), n: sorted.length };
}
export const percentile = (values, p) => { const s = [...values].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)] * 10) / 10 : null; };

// ── Scratch databases ────────────────────────────────────────────────────────
const PREFIX = "artha_test_22_";
const made = new Set();
function testServer() {
  if (!process.env.POSTGRES_TEST_DATABASE_URL) throw new Error("POSTGRES_TEST_DATABASE_URL is not set");
  const url = new URL(process.env.POSTGRES_TEST_DATABASE_URL);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Refusing to run: the test database is not on this machine");
  return url;
}
export function databaseUrl(name, port) {
  const url = testServer();
  url.pathname = `/${name}`;
  if (port) { url.hostname = "127.0.0.1"; url.port = String(port); }
  return url.toString();
}
export const serverAddress = () => { const url = testServer(); return { host: url.hostname.replace(/[[\]]/g, ""), port: Number(url.port || 5432) }; };
export function openDatabase(name) {
  const { PrismaClient } = createRequire(import.meta.url)("../../generated/postgres-prisma-client");
  return new PrismaClient({ datasources: { db: { url: name ? databaseUrl(name) : testServer().toString() } }, log: [] });
}
async function admin(statement) {
  const db = openDatabase();
  try { return await db.$executeRawUnsafe(statement); } finally { await db.$disconnect(); }
}
export async function createDatabase(suffix, template) {
  const name = `${PREFIX}${suffix}_${process.pid}`;
  await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin(`CREATE DATABASE "${name}"${template ? ` TEMPLATE "${template}"` : ""}`);
  made.add(name);
  return name;
}
export async function dropDatabase(name) {
  if (!name.startsWith(PREFIX) || !made.has(name)) throw new Error(`Refusing to drop ${name}`);
  await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  made.delete(name);
}
export const dropEveryDatabase = async () => { for (const name of [...made]) await dropDatabase(name); };
export function migrate(name) {
  const url = databaseUrl(name);
  const result = spawnSync(process.execPath, ["scripts/deploy-postgres-migrations.js"], { cwd: backend, env: { ...plainEnvironment(), DATABASE_URL: url, DIRECT_DATABASE_URL: url }, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Migrations failed: ${String(result.stderr).slice(-600)}`);
}

// ── The backend, started as the container starts it ──────────────────────────
function plainEnvironment() {
  const { PATH, HOME, TMPDIR, LANG } = process.env;
  return { PATH, HOME, TMPDIR, LANG: LANG ?? "en_US.UTF-8", npm_config_update_notifier: "false" };
}
export function productionEnvironment(database, { port = 0, databasePort, redisUrl, extra = {} } = {}) {
  return {
    ...plainEnvironment(), ...secrets, NODE_ENV: "production", PORT: String(port),
    DATABASE_URL: databaseUrl(database, databasePort), ALLOWED_ORIGINS: "https://till.example.com",
    METRICS_REQUIRE_TOKEN: "true", JWT_EXPIRES_IN: "12h", API_RATE_LIMIT_MAX: "1000000", AUTH_RATE_LIMIT_MAX: "100000",
    LOG_LEVEL: "info", STORAGE_PROVIDER: "local", ...(redisUrl ? { QUEUES_ENABLED: "true", REDIS_URL: redisUrl } : { QUEUES_ENABLED: "false" }), ...extra,
  };
}
// The Dockerfile's last line, without its migration step (that step has ended before the server starts).
const LEAD = 'export DIRECT_DATABASE_URL="${DIRECT_DATABASE_URL:-$DATABASE_URL}" && true && ';
export const START = {
  today: `${LEAD}npm run start:runtime`,
  withoutNpm: `${LEAD}exec node scripts/start-production-runtime.js`,
};
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const running = new Set();

export async function launch(database, { start = START.today, probe = true, timers = false, lazy = [], nodeOptions = "", ...options } = {}) {
  const port = await freePort();
  const env = productionEnvironment(database, { ...options, port });
  const preload = [...(probe ? [`--require=${here}probe.cjs`] : []), ...(lazy.length ? [`--require=${here}lazy-packages.cjs`] : [])].map((o) => (o.includes(" ") ? `"${o}"` : o));
  Object.assign(env, { NODE_OPTIONS: [...preload, nodeOptions].filter(Boolean).join(" ") }, probe ? { MEMORY_PROFILE_DIR: work } : {}, timers ? { MEMORY_PROFILE_TIMERS: "1" } : {}, lazy.length ? { MEMORY_PROFILE_LAZY: lazy.join(",") } : {});
  // Debian's /bin/sh is dash. It hands its process to the last command, so no shell stays behind.
  const startedAt = Date.now();
  const child = spawn(existsSync("/bin/dash") ? "/bin/dash" : "/bin/sh", ["-c", start], { cwd: backend, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const log = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => { log.push(String(d)); if (log.length > 400) log.shift(); });
  const run = { root: child.pid, port, baseUrl: `http://127.0.0.1:${port}`, log, exit: null, startedAt };
  run.gone = new Promise((resolve) => child.once("exit", (code, signal) => { run.exit = { code, signal, at: Date.now() }; running.delete(run); resolve(run.exit); }));
  running.add(run);
  const health = options.redisUrl ? "/health/ready" : "/api/health";
  for (;;) {
    if (run.exit) throw new Error(`The backend stopped while starting: ${log.join("").slice(-1500)}`);
    const ok = await fetch(run.baseUrl + health).then((r) => r.ok, () => false);
    if (ok) break;
    if (Date.now() - startedAt > 120_000) { await stop(run); throw new Error(`The backend was not ready in two minutes: ${log.join("").slice(-1500)}`); }
    await sleep(100);
  }
  run.readyMs = Date.now() - startedAt;
  return run;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Asks everything this launch started to stop, and makes sure of it. Nothing else is touched. */
export async function stop(run) {
  const pids = processesOf(run).map((p) => p.pid);
  try { process.kill(-run.root, "SIGTERM"); } catch { /* already gone */ }
  for (let i = 0; i < 120 && pids.some(alive); i += 1) await sleep(100);
  if (pids.some(alive)) try { process.kill(-run.root, "SIGKILL"); } catch { /* already gone */ }
  await run.gone;
}
export const stopEverything = async () => { for (const run of [...running]) await stop(run); };

// ── Readings ─────────────────────────────────────────────────────────────────
export function processesOf(run) {
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,rss=,command="], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n")
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(([, pid, ppid, group, rss, command]) => ({ pid: Number(pid), ppid: Number(ppid), group: Number(group), rss: Number(rss) * 1024, command }));
  const name = (command) => (/workers\/index\.js/.test(command) ? "worker" : /src\/server\.js/.test(command) ? "api" : /start-production-runtime/.test(command) && !/dash|\bsh -c/.test(command) ? "parent" : /^npm|npm-cli|bin\/npm/.test(command) ? "npm" : "shell");
  return rows.filter((r) => r.group === run.root).map((r) => ({ ...r, name: name(r.command) }));
}
async function ask(pid, gc) {
  const file = (suffix) => path.join(work, `${pid}.${suffix}`);
  if (!existsSync(file("ready"))) return null;
  const id = randomBytes(4).toString("hex");
  writeFileSync(file("ask"), JSON.stringify({ id, gc }));
  process.kill(pid, "SIGUSR2");
  for (let i = 0; i < 400; i += 1) {
    await sleep(25);
    if (existsSync(file("answer"))) { const answer = JSON.parse(readFileSync(file("answer"), "utf8")); if (answer.id === id) return answer; }
  }
  return null;
}
/** Physical footprint (what macOS charges the process, compressed pages included), by kind of memory. */
export function footprints(pids) {
  const out = path.join(work, "footprint.json");
  rmSync(out, { force: true });
  execFileSync("/usr/bin/footprint", ["-j", out, ...pids.flatMap((pid) => ["-p", String(pid)])], { stdio: "ignore" });
  return new Map(JSON.parse(readFileSync(out, "utf8")).processes.map((p) => {
    const sum = (test) => Object.entries(p.categories).filter(([k]) => test(k)).reduce((n, [, c]) => n + c.dirty, 0);
    const dirty = sum(() => true);
    const v8 = sum((k) => k === "app-specific tag 16" || /javascript/i.test(k));
    const malloc = sum((k) => k.startsWith("MALLOC"));
    return [p.pid, { footprint: p.auxiliary.phys_footprint, peak: p.auxiliary.phys_footprint_peak, v8, malloc, rest: dirty - v8 - malloc, swapped: Object.values(p.categories).reduce((n, c) => n + c.swapped, 0) }];
  }));
}
const tool = (file, args) => execFileSync(file, args, { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "ignore"] });
/** Native memory the process asked for and still holds, against what the allocator keeps for it. */
export function nativeZone(pid) {
  const row = tool("/usr/bin/vmmap", ["-summary", String(pid)]).split("\n").find((l) => /^DefaultMallocZone/.test(l)).trim().split(/\s+/);
  const size = (text) => parseFloat(text) * ({ K: 1 / 1024, M: 1, G: 1024 }[text.at(-1)] ?? 1 / 1048576);
  const round = (n) => Math.round(n * 10) / 10;
  return { kept: round(size(row[3]) + size(row[4])), inUse: round(size(row[6])) };
}
/** Who asked for it, from the recorded call stacks. The process must have started with MallocStackLogging. */
export function nativeOwners(pid) {
  const owners = {};
  for (const line of tool("/usr/bin/malloc_history", [String(pid), "-allBySize"]).split("\n")) {
    const [, bytes, stack] = line.match(/^\d+ calls? for (\d+) bytes: (.*)$/) ?? [];
    if (!stack || /mmap|vm_allocate|vm_map|_pthread_create/.test(stack.slice(stack.lastIndexOf("|")))) continue; // address space and thread stacks, not malloc
    const owner = stack.includes("query_engine") ? "Prisma query engine" : /v8::internal::.*(Compile|Parse|Zone)/.test(stack) ? "V8, compiling" : /CRYPTO_|libcrypto|SSL_/.test(stack) ? "cryptography in Node" : "the rest of Node and V8";
    owners[owner] = (owners[owner] ?? 0) + Number(bytes);
  }
  return Object.fromEntries(Object.entries(owners).map(([k, n]) => [k, MiB(n)]));
}
/** One row for each process. `gc` first asks each process to collect its garbage. */
export async function read(run, { gc = false } = {}) {
  const processes = processesOf(run);
  const inside = new Map();
  if (gc) { for (const p of processes) inside.set(p.pid, await ask(p.pid, true)); await sleep(1500); }
  const outside = footprints(processes.map((p) => p.pid));
  if (!gc) for (const p of processes) inside.set(p.pid, await ask(p.pid, false));
  const rows = {};
  for (const p of processes) {
    const o = outside.get(p.pid);
    const m = inside.get(p.pid);
    rows[p.name] = {
      footprint: MiB(o.footprint), rss: MiB(p.rss), v8Pages: MiB(o.v8), malloc: MiB(o.malloc), rest: MiB(o.rest), peak: MiB(o.peak), swapped: MiB(o.swapped),
      ...(m ? { heapUsed: MiB(m.memory.heapUsed), heapTotal: MiB(m.memory.heapTotal), external: MiB(m.memory.external), arrayBuffers: MiB(m.memory.arrayBuffers), newSpace: MiB(m.spaces.find((s) => s.name === "new_space").size),
        source: MiB(m.code.external_script_source_size), bytecode: MiB(m.code.bytecode_and_metadata_size), code: MiB(m.code.code_and_metadata_size), cpuMs: Math.round((m.cpu.user + m.cpu.system) / 1000), timers: m.timers } : {}),
    };
  }
  return rows;
}
export const together = (rows, key = "footprint") => Math.round(Object.values(rows).reduce((n, r) => n + r[key], 0) * 10) / 10;
export const killProcess = (run, name) => { const p = processesOf(run).find((row) => row.name === name); process.kill(p.pid, "SIGKILL"); return Date.now(); };
export const signalRoot = (run, signal) => process.kill(run.root, signal);
export const load = () => os.loadavg().map((n) => Math.round(n * 10) / 10);
export function machineFacts() {
  const text = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8" }).trim(); } catch { return null; } };
  return { node: process.version, v8: process.versions.v8, npm: text("npm", ["-v"]), platform: `${os.platform()} ${os.release()} ${os.arch()}`, cpus: os.cpus().length, memoryGiB: os.totalmem() / 2 ** 30, swap: text("/usr/sbin/sysctl", ["-n", "vm.swapusage"]), load: load() };
}
export async function cleanUp() { await stopEverything(); await dropEveryDatabase(); rmSync(work, { recursive: true, force: true }); }
