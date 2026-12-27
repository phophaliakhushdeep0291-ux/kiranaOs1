// Where does the backend's memory go? Measures it on this Mac, with a made-up shop, and changes nothing.
//
//   POSTGRES_TEST_DATABASE_URL=... node scripts/memory-profile/run.mjs [part ...] [--out file] [--idle-minutes 4] [--rounds 20] [--repeats 4]
//
// Parts: modules (what loading the code costs), idle (start, idle minutes, repeated work), load (rounds
// of sales, pulls and reports, then quiet again), native (whose native memory it is), candidates
// (memory with each possible change), experiment (the proposed one, timed), safety (same answers,
// statements, recovery after a killed process). Without a part, all of them run, which takes about
// 40 minutes on a quiet Mac.
// Run it alone: a backend with a worker opens up to 34 database connections, and the test server allows 100.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as m from "./machine.mjs";
import { startRedisStandIn } from "./redis-stand-in.mjs";
import { answers, createShop, fillHistory, playRound, reports, ROUND, SHOP, slowHour, Till, totals } from "./tills.mjs";
import { startWireCounter } from "./wire-counter.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => { const at = args.indexOf(`--${name}`); return at < 0 ? fallback : args.splice(at, 2)[1]; };
const out = option("out", null);
const idleMinutes = Number(option("idle-minutes", 4));
const roundCount = Number(option("rounds", 20));
const repeats = Number(option("repeats", 4));
const PARTS = { modules, idle, load, native, candidates, experiment, safety };
const chosen = args.length ? args : Object.keys(PARTS);
for (const name of chosen) if (!PARTS[name]) { console.error(`Unknown part ${name}. Parts: ${Object.keys(PARTS).join(", ")}`); process.exit(2); }

const KEEP_OUT = ["twilio", "openai", "@sentry/node"];
/** Possible changes. Everything else stays as the container does it today. */
const VARIANTS = {
  "as today": {},
  "new space of Node 22": { nodeOptions: "--max-semi-space-size=16" }, // what Node 22 picks when it sees more than 2 GiB
  "small new space": { nodeOptions: "--max-semi-space-size=4" },
  "without npm": { start: m.START.withoutNpm },
  "three packages at first use": { lazy: KEEP_OUT },
};
const PROPOSED = "without npm";

const result = { machine: m.machineFacts(), shop: SHOP, round: ROUND, taken: {} };
let base;
let shop;

async function prepare() {
  base = await m.createDatabase("base");
  m.migrate(base);
  const db = m.openDatabase(base);
  let run;
  try {
    shop = await createShop(db);
    run = await m.launch(base, { probe: false });
    await fillHistory(db, await new Till(run.baseUrl, shop, "till-history").signIn());
  } finally { if (run) await m.stop(run); await db.$disconnect(); }
}
/** A backend on its own copy of the shop. `work` gets it running, and it is always stopped and dropped again. */
async function withBackend(label, options, work) {
  const { queues = true, counted = false, ...rest } = options;
  const database = await m.createDatabase(label, base);
  const redis = queues ? await startRedisStandIn() : null;
  const wire = counted ? await startWireCounter(m.serverAddress()) : null;
  const settings = { ...rest, redisUrl: redis?.url, databasePort: wire?.port };
  let run;
  try {
    run = await m.launch(database, settings);
    return await work({ run, redis, wire, database, settings });
  } finally {
    if (run) await m.stop(run);
    await wire?.close();
    await redis?.close();
    await m.dropDatabase(database);
  }
}
const twoTills = async (run) => [await new Till(run.baseUrl, shop, "till-one").signIn(), await new Till(run.baseUrl, shop, "till-two").signIn()];
const today = () => new Date().toISOString().slice(0, 10);
/**
 * What the worker really does: the nightly sweep over recent records, and a day's closing. The sweep has
 * more sales to go over in every round. Past the application's limit of 2,000 records, from about round
 * 18, it reports itself incomplete, which lands in failedJobs.
 */
async function workerJobs(redis) {
  const before = redis.finished().length;
  redis.addJob("kiranaos-assurance", "RUN_SCHEDULED_ASSURANCE", { lookbackHours: 26 });
  redis.addJob("kiranaos-reports", "GENERATE_DAILY_CLOSING", { shopId: shop.shopId, date: today() });
  for (let i = 0; i < 900 && redis.finished().length < before + 2; i += 1) await m.sleep(200);
  const done = redis.finished().slice(before);
  if (done.length < 2) throw new Error(`The worker did not finish its jobs in three minutes: ${redis.pending().join(", ")}`);
  for (const job of done) if (job.target !== "completed") (result.failedJobs ??= []).push({ ...job, at: new Date().toISOString() });
  return done;
}
const say = (text) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${text}`);
const line = (rows) => `${Object.entries(rows).map(([name, r]) => `${name} ${r.footprint}`).join("  ")}  = ${m.together(rows)} MiB`;

// ── modules ──────────────────────────────────────────────────────────────────
function child(mode, lazy = []) {
  return new Promise((resolve, reject) => {
    const hooks = lazy.length ? ["--require", "./scripts/memory-profile/lazy-packages.cjs"] : [];
    const p = spawn(process.execPath, ["--expose-gc", ...hooks, "scripts/memory-profile/modules.mjs", mode], { cwd: m.backend, env: { ...m.productionEnvironment(base), MEMORY_PROFILE_LAZY: lazy.join(",") }, stdio: ["ignore", "pipe", "inherit"] });
    let text = "";
    p.stdout.on("data", (d) => { text += d; });
    p.once("exit", (code) => { const at = text.lastIndexOf("@@"); if (code !== 0 || at < 0) reject(new Error(`modules.mjs ${mode} ended with ${code}`)); else resolve(JSON.parse(text.slice(at + 2))); });
  });
}
async function modules() {
  const times = 3;
  const jobs = [];
  const steps = [];
  const whole = {};
  let files;
  jobs.push(async () => { files = await child("files"); });
  for (let i = 0; i < times; i += 1) {
    jobs.push(async () => { steps.push(await child("steps")); });
    for (const role of ["api", "worker"]) for (const lazy of [[], ...KEEP_OUT.map((n) => [n]), KEEP_OUT]) {
      jobs.push(async () => { ((whole[role] ??= {})[lazy.join(" + ") || "everything, as today"] ??= []).push(await child(role, lazy)); });
    }
  }
  const worker = async () => { for (let job = jobs.shift(); job; job = jobs.shift()) await job(); };
  await Promise.all([worker(), worker()]); // memory does not depend on speed, so two at a time
  const of = (rows, key) => m.summary(rows.map((r) => r[key] / 1048576));
  result.modules = {
    steps: steps[0].map((_, i) => ({ step: steps[0][i].name, addsFootprint: m.summary(steps.map((s) => (s[i].footprint - (s[i - 1]?.footprint ?? 0)) / 1048576)), addsHeap: m.summary(steps.map((s) => (s[i].heapUsed - (s[i - 1]?.heapUsed ?? 0)) / 1048576)), addsMalloc: m.summary(steps.map((s) => (s[i].malloc - (s[i - 1]?.malloc ?? 0)) / 1048576)) })),
    files: files.map((f) => ({ ...f, characters: undefined, textMiB: m.MiB(f.characters), heldMiB: m.MiB(f.bytesHeld), bytesHeld: undefined })),
    withoutPackage: Object.fromEntries(Object.entries(whole).map(([role, cases]) => [role, Object.fromEntries(Object.entries(cases).map(([name, rows]) => [name, { footprint: of(rows, "footprint"), heapUsed: of(rows, "heapUsed"), malloc: of(rows, "malloc") }]))])),
  };
  for (const s of result.modules.steps) say(`${s.step.padEnd(42)} +${s.addsFootprint.median} MiB (${s.addsFootprint.low} to ${s.addsFootprint.high}), JavaScript heap +${s.addsHeap.median}`);
  for (const [role, cases] of Object.entries(result.modules.withoutPackage)) for (const [name, r] of Object.entries(cases)) say(`${role}: ${name.padEnd(34)} ${r.footprint.median} MiB`);
}

// ── idle ─────────────────────────────────────────────────────────────────────
async function idle() {
  const one = (queues) => withBackend(queues ? "idle_q" : "idle", { queues, counted: true, timers: true }, async ({ run, redis, wire }) => {
    await m.sleep(5000);
    const readings = [{ at: "5 seconds after start", rows: await m.read(run) }];
    wire.reset();
    redis?.reset();
    const from = Date.now();
    for (let minute = 1; minute <= idleMinutes; minute += 1) {
      await m.sleep(Math.max(0, from + minute * 60_000 - Date.now()));
      if (minute === 1 || minute === idleMinutes) readings.push({ at: `${minute} idle minute${minute > 1 ? "s" : ""}`, rows: await m.read(run) });
    }
    const minutes = (Date.now() - from) / 60_000;
    const aMinute = (counts) => Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, Math.round((n / minutes) * 10) / 10]));
    const work = { statementsAMinute: Math.round((wire.total() / minutes) * 10) / 10, statements: aMinute(wire.byStatement()), redisCommandsAMinute: redis ? aMinute(redis.commands()) : null, redisConnections: redis?.connections() ?? 0, unknownToStandIn: redis?.unknown() ?? [] };
    work.timers = Object.fromEntries(Object.entries(readings.at(-1).rows).map(([name, r]) => [name, (r.timers ?? []).filter((t) => t.fired > 0 || t.kind === "setInterval").map((t) => ({ ...t, firedAMinute: Math.round((t.fired / minutes) * 10) / 10 })).sort((a, b) => b.fired - a.fired).slice(0, 12)]));
    for (const r of readings) for (const row of Object.values(r.rows)) delete row.timers;
    // What each call of an idle till costs. How often the till makes it is in the report, from its code.
    const till = await new Till(run.baseUrl, shop, "till-idle").signIn();
    const calls = {};
    const price = async (name, work_) => { await work_(); wire.reset(); await work_(); calls[name] = wire.total(); };
    await price("GET /api/health", () => till.call("h", "GET", "/api/health"));
    await price("GET /api/sync/status", () => till.call("s", "GET", "/api/sync/status"));
    await price("GET /api/sync/pull and POST /api/sync/ack, nothing new", () => till.pull());
    await price("GET /api/sync/conflicts", () => till.call("c", "GET", "/api/sync/conflicts?status=open&limit=100"));
    await price("GET /api/support/commands", () => till.call("r", "GET", "/api/support/commands"));
    await price("POST /api/devices/heartbeat", () => till.call("b", "POST", "/api/devices/heartbeat", { deviceId: till.deviceId }));
    await price("GET /health/ready", () => till.call("y", "GET", "/health/ready"));
    return { readyMs: run.readyMs, readings, work, statementsPerCall: calls, tillErrors: till.errors };
  });
  const [without, withQueues] = await Promise.all([one(false), one(true)]);
  result.idle = { queuesOff: without, queuesOn: withQueues };
  for (const [name, r] of Object.entries(result.idle)) { for (const x of r.readings) say(`${name}, ${x.at}: ${line(x.rows)}`); say(`${name}: ${r.work.statementsAMinute} database statements a minute, Redis ${JSON.stringify(r.work.redisCommandsAMinute)}`); }
  say(`statements per call: ${JSON.stringify(without.statementsPerCall)} ${without.tillErrors.join(" | ")}`);
}

// ── load ─────────────────────────────────────────────────────────────────────
async function load() {
  const one = (queues) => withBackend(queues ? "load_q" : "load", { queues }, async ({ run, redis }) => {
    await m.sleep(4000);
    const start = await m.read(run);
    const tills = await twoTills(run);
    const next = { n: 0 };
    const rounds = [];
    for (let n = 1; n <= roundCount; n += 1) {
      let busy = true;
      const during = [];
      const watch = (async () => { while (busy) { await m.sleep(1500); if (busy) during.push(m.footprints(m.processesOf(run).map((p) => p.pid))); } })().catch(() => undefined);
      const [, jobs] = await Promise.all([playRound(tills, next), queues ? workerJobs(redis) : null]).finally(() => { busy = false; });
      await watch;
      const names = Object.fromEntries(m.processesOf(run).map((p) => [p.pid, p.name]));
      const highest = {};
      for (const sample of during) for (const [pid, f] of sample) highest[names[pid]] = Math.max(highest[names[pid]] ?? 0, m.MiB(f.footprint));
      const settled = n < roundCount ? await m.read(run, { gc: true }) : null; // the last round is left alone, to see what an idle server gives back by itself
      rounds.push({ round: n, highest, settled, jobSeconds: jobs?.map((job) => ({ job: job.name, seconds: job.seconds, ended: job.target })) });
      if (n % 5 === 0) say(`${queues ? "queuesOn" : "queuesOff"}: round ${n} of ${roundCount} done`);
    }
    const after = [{ at: "just after the last round", rows: await m.read(run) }];
    await m.sleep(60_000);
    after.push({ at: "one quiet minute later", rows: await m.read(run) });
    const last = await m.read(run, { gc: true });
    rounds.at(-1).settled = last;
    after.push({ at: "after a garbage collection", rows: last });
    return { start, rounds, after, errors: tills.flatMap((t) => t.errors), sales: next.n };
  });
  const [without, withQueues] = await Promise.all([one(false), one(true)]);
  result.load = { queuesOff: without, queuesOn: withQueues };
  for (const [name, r] of Object.entries(result.load)) {
    say(`${name}, start: ${line(r.start)}`);
    for (const x of r.rounds) say(`${name}, round ${x.round}: highest ${JSON.stringify(x.highest)}, settled ${line(x.settled)}, API heap in use ${x.settled.api.heapUsed}${x.settled.worker ? `, worker ${x.settled.worker.heapUsed}` : ""}`);
    for (const x of r.after) say(`${name}, ${x.at}: ${line(x.rows)}`);
    say(`${name}: ${r.sales} sales, ${r.errors.length} errors ${r.errors[0] ?? ""}`);
  }
}

// ── native ───────────────────────────────────────────────────────────────────
async function native() {
  const one = (stacks) => withBackend(stacks ? "native_s" : "native", { queues: false, extra: stacks ? { MallocStackLogging: "lite" } : {} }, async ({ run }) => {
    await m.sleep(3000);
    const api = m.processesOf(run).find((p) => p.name === "api").pid;
    const look = () => (stacks ? m.nativeOwners(api) : m.nativeZone(api));
    const start = look();
    const tills = await twoTills(run);
    const next = { n: 0 };
    for (let n = 0; n < 3; n += 1) await playRound(tills, next);
    return { start, afterThreeRounds: look(), errors: tills.flatMap((t) => t.errors) };
  });
  const [zone, owners] = await Promise.all([one(false), one(true)]); // recording stacks changes the allocator, so the totals come from a second backend
  result.native = { api: zone, apiOwners: owners };
  say(`API native memory: start ${JSON.stringify(zone.start)}, after three rounds ${JSON.stringify(zone.afterThreeRounds)}`);
  say(`in use by owner: start ${JSON.stringify(owners.start)}, after three rounds ${JSON.stringify(owners.afterThreeRounds)}`);
}

// ── candidates ───────────────────────────────────────────────────────────────
async function candidates() {
  const jobs = [1, 2].flatMap((time) => Object.keys(VARIANTS).map((name) => ({ time, name })));
  const seen = Object.fromEntries(Object.keys(VARIANTS).map((name) => [name, []]));
  const worker = async (lane) => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { name } = job;
      seen[name].push(await withBackend(`variant_${lane}`, VARIANTS[name], async ({ run, redis }) => {
        await m.sleep(3000);
        const start = await m.read(run);
        const tills = await twoTills(run);
        const next = { n: 0 };
        await Promise.all([playRound(tills, next), workerJobs(redis)]);
        await playRound(tills, next);
        const busy = await m.read(run);
        await slowHour(tills, next, 60_000);
        const slow1 = await m.read(run);
        await slowHour(tills, next, 90_000);
        const slow = await m.read(run);
        return { start, busy, slow1, slow, settled: await m.read(run, { gc: true }), errors: tills.flatMap((t) => t.errors) };
      }));
      const r = seen[name].at(-1);
      say(`${name.padEnd(28)} start ${line(r.start)} | busy ${line(r.busy)} | slow, 1 minute ${m.together(r.slow1)} | slow, 2.5 minutes ${line(r.slow)} | settled ${m.together(r.settled)} | errors ${r.errors.length}`);
    }
  };
  await Promise.all([worker("a"), worker("b")]); // memory only, so two at a time
  result.candidates = Object.fromEntries(Object.entries(seen).map(([name, list]) => [name, {
    ...Object.fromEntries(["start", "busy", "slow1", "slow", "settled"].map((when) => [when, { all: m.summary(list.map((r) => m.together(r[when]))), ...Object.fromEntries(["npm", "parent", "api", "worker"].filter((p) => list[0][when][p]).map((p) => [p, m.summary(list.map((r) => r[when][p].footprint))])) }])),
    newSpace: Object.fromEntries(["start", "busy", "slow1", "slow"].map((when) => [when, { api: m.summary(list.map((r) => r[when].api.newSpace)), worker: m.summary(list.map((r) => r[when].worker.newSpace)) }])), errors: list.flatMap((r) => r.errors),
  }]));
}

// ── experiment ───────────────────────────────────────────────────────────────
async function experiment() {
  const arms = ["as today", PROPOSED];
  const rows = Object.fromEntries(arms.map((name) => [name, []]));
  for (let turn = 0; turn < repeats; turn += 1) for (let i = 0; i < arms.length; i += 1) {
    const name = arms[(turn + i) % arms.length]; // they take turns at going first
    const loadBefore = m.load()[0];
    rows[name].push(await withBackend("trial", VARIANTS[name], async ({ run, redis }) => {
      await m.sleep(3000);
      const start = await m.read(run);
      const [till, other] = await twoTills(run);
      for (let n = 1; n <= 10; n += 1) await till.checkout(n); // warm-up, not counted
      till.timings = {};
      for (let n = 11; n <= 130; n += 1) await till.checkout(n);
      for (let n = 0; n < 24; n += 1) await other.reconnect(Array.from({ length: 10 }, (_, k) => 1000 + n * 10 + k));
      for (const [report, url] of reports()) await till.report(report, url);
      await workerJobs(redis);
      const loaded = await m.read(run);
      const settled = await m.read(run, { gc: true });
      return { loadBefore, loadAfter: m.load()[0], readyMs: run.readyMs, start, loaded, settled, checkout: till.timings.checkout, reconnect: other.timings.reconnect, errors: [...till.errors, ...other.errors] };
    }));
    const r = rows[name].at(-1);
    say(`${name.padEnd(21)} start ${line(r.start)} | loaded ${m.together(r.loaded)} | settled ${m.together(r.settled)} | checkout p95 ${m.percentile(r.checkout, 0.95)} ms | reconnect p95 ${m.percentile(r.reconnect, 0.95)} ms | API processor ${r.loaded.api.cpuMs} ms | errors ${r.errors.length} | load ${loadBefore}`);
  }
  const short = (list) => {
    const memory = (when) => ({ all: m.summary(list.map((r) => m.together(r[when]))), rssAll: m.summary(list.map((r) => m.together(r[when], "rss"))), ...Object.fromEntries(Object.keys(list[0][when]).map((p) => [p, m.summary(list.map((r) => r[when][p].footprint))])) });
    const time = (kind, q) => ({ ofEachRun: list.map((r) => m.percentile(r[kind], q)), ofAll: m.percentile(list.flatMap((r) => r[kind]), q) });
    const times = (kind) => ({ count: list.flatMap((r) => r[kind]).length, p50: time(kind, 0.5), p95: time(kind, 0.95) });
    return { runs: list.length, start: memory("start"), loaded: memory("loaded"), settled: memory("settled"), readyMs: m.summary(list.map((r) => r.readyMs)), checkoutMs: times("checkout"), reconnectMs: times("reconnect"),
      apiProcessorMs: m.summary(list.map((r) => r.loaded.api.cpuMs)), errors: list.flatMap((r) => r.errors), load: list.map((r) => [r.loadBefore, r.loadAfter]) };
  };
  result.experiment = { proposed: PROPOSED, change: { before: m.START.today, after: m.START.withoutNpm }, arms: Object.fromEntries(arms.map((name) => [name, short(rows[name])])) };
  for (const [name, r] of Object.entries(result.experiment.arms)) say(`${name.padEnd(21)} start ${r.start.all.median} (${r.start.all.low} to ${r.start.all.high}), loaded ${r.loaded.all.median}, settled ${r.settled.all.median} MiB; checkout p95 ${r.checkoutMs.p95.ofAll} ms, reconnect p95 ${r.reconnectMs.p95.ofAll} ms, ${r.errors.length} errors`);
}

// ── safety ───────────────────────────────────────────────────────────────────
async function safety() {
  const one = (which) => withBackend(`safe_${which}`, { ...VARIANTS[which === "before" ? "as today" : PROPOSED], counted: true }, async ({ run, redis, wire, database, settings }) => {
    const till = await new Till(run.baseUrl, shop, "till-one").signIn();
    const statements = {};
    const seen = await answers(till, { count: async (name, work) => { wire.reset(); const r = await work(); statements[name] = wire.total(); return r; } });
    await workerJobs(redis);
    const db = m.openDatabase(database);
    const books = await totals(db, shop.shopId);

    // A sale queue is on its way when the API is killed. Railway would start the container again.
    const numbers = Array.from({ length: 25 }, (_, i) => 910_000 + i);
    const sales = () => db.bill.count({ where: { shopId: shop.shopId, clientBillId: { in: numbers.map((n) => till.sale(n).clientBillId) } } });
    const lost = till.push("push of queued sales", numbers);
    while ((await sales()) < 5) await m.sleep(20);
    const killedAt = m.killProcess(run, "api");
    await lost;
    const exit = await run.gone;
    await m.sleep(300);
    const recovery = { savedBeforeTheKill: await sales(), containerEndedAfterMs: exit.at - killedAt, exitCode: exit.code, exitSignal: exit.signal, processesLeftBehind: m.processesOf(run).length };
    await m.stop(run);
    const again = await m.launch(database, settings);
    try {
      till.baseUrl = again.baseUrl;
      till.errors = [];
      const resent = await till.push("push of queued sales", numbers);
      Object.assign(recovery, { readyAgainMs: again.readyMs, firstAnswer: resent?.summary, refusedAtFirst: [...till.errors] });
      // The sale that was half done stays reserved for two minutes. The till keeps asking, and so does this.
      for (let i = 0; i < 16 && till.errors.length; i += 1) { await m.sleep(10_000); till.errors = []; await till.push("push of queued sales", numbers); }
      Object.assign(recovery, { salesInTheEnd: await sales(), allSavedAfterSeconds: Math.round((Date.now() - killedAt) / 1000), errorsInTheEnd: till.errors, books: await totals(db, shop.shopId) });
      // What the platform's stop signal does when only the first process gets it, as in a container.
      const signalAt = Date.now();
      m.signalRoot(again, "SIGTERM");
      const end = await again.gone;
      await m.sleep(300);
      recovery.stopSignal = { endedAfterMs: end.at - signalAt, exitCode: end.code, exitSignal: end.signal, processesLeftBehind: m.processesOf(again).length, closedCleanly: /"type":"shutdown","signal":"SIGTERM"/.test(again.log.join("")) };
    } finally { await m.stop(again); await db.$disconnect(); }
    return { answers: seen, statements, books, recovery };
  });
  const [before, after] = await Promise.all([one("before"), one("after")]); // nothing here is timed closely
  const around = (text, other) => { let at = 0; while (at < text.length && text[at] === other[at]) at += 1; return text.slice(Math.max(0, at - 80), at + 80); };
  const differ = before.answers.map((a, i) => ({ name: a.name, before: a.text, after: after.answers[i].text })).filter((a) => a.before !== a.after).map((a) => ({ name: a.name, before: around(a.before, a.after), after: around(a.after, a.before) }));
  const linesInAnotherOrder = before.answers.filter((a, i) => a.text === after.answers[i].text && a.asSent !== after.answers[i].asSent).map((a) => a.name);
  result.safety = { answersCompared: before.answers.length, answersThatDiffer: differ, linesInAnotherOrder, sameBooks: JSON.stringify([before.books, before.recovery.books]) === JSON.stringify([after.books, after.recovery.books]), books: { before: before.books, after: after.books }, statements: { before: before.statements, after: after.statements }, recovery: { before: before.recovery, after: after.recovery } };
  say(`${before.answers.length} answers compared, ${differ.length} differ ${differ.length ? JSON.stringify(differ) : ""}; bill lines in another order in ${linesInAnotherOrder.length}; same books: ${result.safety.sameBooks}`);
  say(`statements before ${JSON.stringify(before.statements)}`);
  say(`statements after  ${JSON.stringify(after.statements)}`);
  say(`recovery before ${JSON.stringify(before.recovery)}`);
  say(`recovery after  ${JSON.stringify(after.recovery)}`);
}

/** Parts already in the file stay, so that they can be taken one at a time. */
function save(file) {
  const earlier = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...earlier, ...result, taken: { ...earlier.taken, ...result.taken } }, null, 1)}\n`);
  say(`Numbers written to ${path.relative(process.cwd(), file)}`);
}
let failed = false;
const stopped = () => { say("Stopped. Cleaning up."); void m.cleanUp().finally(() => process.exit(130)); };
process.once("SIGINT", stopped);
process.once("SIGTERM", stopped);
try {
  say(`Preparing a made-up shop. Load ${m.load().join(" ")}`);
  await prepare();
  for (const name of chosen) {
    say(`── ${name}`);
    result.taken[name] = { at: new Date().toISOString(), loadBefore: m.load() };
    await PARTS[name]();
    result.taken[name].loadAfter = m.load();
    if (out) save(path.resolve(out));
  }
} catch (error) { failed = true; console.error(error.stack); } finally { await m.cleanUp(); }
process.exit(failed ? 1 : 0);
