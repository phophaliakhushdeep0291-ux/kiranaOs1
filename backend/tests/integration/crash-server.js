/**
 * A real API process that a test can stop at an exact database step.
 *
 * The server under test is the unmodified `src/server.js`, started the way
 * `npm start` starts it, in its own process. Nothing is patched inside it. The
 * stop points live in PostgreSQL instead: a short-lived trigger makes one chosen
 * statement (or one chosen COMMIT) wait for an advisory lock this test holds.
 * PostgreSQL reports the wait in `pg_locks`, so the test knows the server has
 * arrived before it kills it. No step depends on a sleep.
 *
 * Two ways to stop:
 * - "blocked": the server is killed while the statement waits. Its connections
 *   are closed before the lock is released, so the statement never happens.
 * - "landed": the server is frozen (SIGSTOP) while its COMMIT waits. The lock is
 *   released, PostgreSQL finishes the commit, and only then is the frozen
 *   process killed. The write is durable and the server never learned of it.
 */
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import db, { PrismaClient, databaseEngine } from "../../src/db.js";

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const STARTED_MESSAGE = "KiranaOS backend started";
const STEP_TIMEOUT_MS = 20_000;
const POLL_MS = 10;
const BARRIER_FUNCTION = "crash_test_barrier";
const BARRIER_TRIGGER = "crash_test_barrier";
// Advisory locks are per database, so only a second run on the same database could
// meet this one. The process id keeps even those apart.
const BARRIER_KEY = 2_600_000_000 + process.pid;

export const barriersSupported = databaseEngine === "postgres";

const runningServers = new Set();
// A test process that dies early must not leave a server behind. "exit" does not
// fire for a signal, so an interrupted run has to be turned into an exit.
process.once("exit", () => {
  for (const server of runningServers) server.child.kill("SIGKILL");
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit(1));

/** Polls an observable condition. The interval only sets how often we look. */
export async function until(description, check, timeoutMs = STEP_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await delay(POLL_MS);
  }
}

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

let serverSequence = 0;

function serverDatabaseUrl(applicationName) {
  if (!barriersSupported) return process.env.DATABASE_URL;
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("application_name", applicationName);
  url.searchParams.set("connection_limit", "5");
  return url.toString();
}

export async function startServer(extraEnv = {}) {
  serverSequence += 1;
  const applicationName = `crash_api_${process.pid}_${serverSequence}`;
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "./src/instrumentation.js", "src/server.js"], {
    cwd: BACKEND_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      DATABASE_URL: serverDatabaseUrl(applicationName),
      LOG_LEVEL: "silent",
      // A developer's backend/.env can name real Redis, buckets or providers.
      DOTENV_CONFIG_PATH: os.devNull,
      QUEUES_ENABLED: "false",
      REDIS_URL: "",
      EVENT_BUS_PROVIDER: "none",
      STORAGE_PROVIDER: "local",
      EMAIL_PROVIDER: "disabled",
      ERROR_TRACKING_ENABLED: "false",
      ...extraEnv,
    },
  });
  const server = { child, pid: child.pid, applicationName, baseUrl: `http://127.0.0.1:${port}`, output: "" };
  runningServers.add(server);
  server.exited = new Promise((resolve) => child.once("exit", (code, signal) => {
    runningServers.delete(server);
    resolve({ code, signal });
  }));
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { server.output = `${server.output}${chunk}`.slice(-20_000); });
  }
  let stopped = null;
  server.exited.then((exit) => { stopped = exit; });
  await until("the API to start", () => {
    if (stopped) throw new Error(`API exited during startup (${JSON.stringify(stopped)}):\n${server.output}`);
    return server.output.includes(STARTED_MESSAGE);
  }, 60_000);
  return server;
}

/** SIGKILL: no shutdown handler runs, exactly as when a machine or container dies. */
export async function killServer(server) {
  if (!runningServers.has(server)) return;
  server.child.kill("SIGKILL");
  await server.exited;
  if (!barriersSupported) return;
  // PostgreSQL does not notice a dead client while its statement waits for a lock:
  // it would run the statement once the lock is free. Close those connections
  // first, so "died before this step" really means the step did not happen. Only
  // this server's own connections match its application name.
  await db.$queryRaw`
    SELECT pg_terminate_backend(pid)
    FROM pg_stat_activity
    WHERE datname = current_database() AND application_name = ${server.applicationName}`;
  await until("the dead server's connections to close", async () => {
    const [row] = await db.$queryRaw`
      SELECT count(*)::int AS open FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ${server.applicationName}`;
    return row.open === 0;
  });
}

export async function stopAllServers() {
  for (const server of [...runningServers]) await killServer(server);
}

async function freezeServer(server) {
  process.kill(server.pid, "SIGSTOP");
  await until("the server to freeze", () => {
    const state = spawnSync("ps", ["-o", "state=", "-p", String(server.pid)], { encoding: "utf8" });
    return state.stdout.trim().startsWith("T");
  });
}

// ── Barrier ──────────────────────────────────────────────────────────────────

let lockHolder = null;

function lockConnection() {
  if (lockHolder) return lockHolder;
  // One connection, because a session-level advisory lock belongs to it.
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("connection_limit", "1");
  url.searchParams.set("application_name", `crash_barrier_${process.pid}`);
  lockHolder = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  return lockHolder;
}

/** Quotes a value for a trigger's WHEN clause, which cannot take parameters. */
export function sqlText(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function armBarrier({ table, operation, when, atCommit }) {
  await lockConnection().$queryRawUnsafe(`SELECT pg_advisory_lock(${BARRIER_KEY})::text AS held`);
  await db.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION "${BARRIER_FUNCTION}"() RETURNS trigger AS $barrier$
    BEGIN
      PERFORM pg_advisory_xact_lock(TG_ARGV[0]::bigint);
      RETURN NEW;
    END;
    $barrier$ LANGUAGE plpgsql`);
  // A deferred constraint trigger runs inside COMMIT, after every statement of the
  // transaction and before any of it is durable.
  await db.$executeRawUnsafe(atCommit
    ? `CREATE CONSTRAINT TRIGGER "${BARRIER_TRIGGER}" AFTER ${operation} ON "${table}"
       DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (${when})
       EXECUTE FUNCTION "${BARRIER_FUNCTION}"('${BARRIER_KEY}')`
    : `CREATE TRIGGER "${BARRIER_TRIGGER}" BEFORE ${operation} ON "${table}"
       FOR EACH ROW WHEN (${when})
       EXECUTE FUNCTION "${BARRIER_FUNCTION}"('${BARRIER_KEY}')`);
}

async function releaseBarrier() {
  await lockConnection().$queryRawUnsafe(`SELECT pg_advisory_unlock(${BARRIER_KEY})::text AS released`);
}

async function serverIsWaiting(server) {
  const [row] = await db.$queryRaw`
    SELECT count(*)::int AS waiting
    FROM pg_locks l JOIN pg_stat_activity a USING (pid)
    WHERE l.locktype = 'advisory' AND NOT l.granted
      AND a.datname = current_database() AND a.application_name = ${server.applicationName}`;
  return row.waiting === 1;
}

/**
 * Sends a request and kills the server at the barrier. Resolves once the server is
 * dead; rejects if the request was answered, because then the barrier was missed.
 */
export async function crashAtBarrier(server, barrier, sendRequest) {
  let released = false;
  await armBarrier(barrier);
  try {
    let answered = null;
    const request = sendRequest().then(
      (response) => { answered = response; },
      () => { /* the connection died with the server, which is the point */ },
    );
    await until(`the server to reach ${barrier.table} ${barrier.operation}`, () => {
      if (answered) throw new Error(`The push was answered without reaching the barrier: ${JSON.stringify(answered)}`);
      return serverIsWaiting(server);
    });
    if (barrier.landed) {
      await freezeServer(server);
      await releaseBarrier();
      released = true;
      await until(`${barrier.table} ${barrier.operation} to become durable`, barrier.landed);
    }
    await killServer(server);
    await request;
    if (answered) throw new Error("The till received an answer from a server that was killed before answering");
  } finally {
    if (!released) await releaseBarrier();
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${BARRIER_TRIGGER}" ON "${barrier.table}"`);
  }
}

/** Kills the server as its answer arrives, and throws the answer away unread. */
export async function crashWhileAnswering(server, { method, urlPath, headers, body }) {
  await new Promise((resolve, reject) => {
    const request = http.request(`${server.baseUrl}${urlPath}`, { method, headers, agent: false }, (response) => {
      server.child.kill("SIGKILL");
      response.on("error", () => {});
      response.destroy();
      resolve();
    });
    request.on("error", reject);
    request.end(body);
  });
  await killServer(server);
  await server.exited;
}

export async function closeCrashTools() {
  await stopAllServers();
  if (barriersSupported) await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${BARRIER_FUNCTION}"() CASCADE`);
  if (lockHolder) await lockHolder.$disconnect();
  lockHolder = null;
}
