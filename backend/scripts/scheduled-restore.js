import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readDrillConfig } from "./offsite-restore-drill.js";

const here = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(here), "..");
const target = "artha_restore_test";
const secret = () => randomBytes(24).toString("hex");

function failure(code) {
  return Object.assign(new Error(code), { code });
}

export function scheduledConfig(source) {
  // The scheduled service never accepts an operator-supplied target or a pinned dump.
  if (["DATABASE_URL", "DIRECT_DATABASE_URL", "RESTORE_TEST_DATABASE_URL", "POSTGRES_TEST_DATABASE_URL",
    "TEST_DATABASE_URL", "BACKUP_KEY"].some((name) => source[name])) {
    throw failure("SCHEDULED_RESTORE_UNEXPECTED_OVERRIDE");
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(source.BACKUP_SOURCE_DATABASE || "") ||
      source.BACKUP_SOURCE_DATABASE === target) throw failure("SCHEDULED_RESTORE_SOURCE_REQUIRED");
  const config = readDrillConfig({ ...source, RESTORE_TEST_DATABASE_URL: target, ALLOW_RESTORE_TEST_DB: "true" });
  if (config.missing.length || config.maxAgeHours > 26 ||
      (["minio", "r2"].includes(source.STORAGE_PROVIDER) && !source.STORAGE_ENDPOINT)) throw failure("SCHEDULED_RESTORE_BAD_CONFIG");
  return Object.fromEntries(["STORAGE_PROVIDER", "STORAGE_BUCKET", "STORAGE_ENDPOINT", "STORAGE_REGION",
    "STORAGE_ACCESS_KEY_ID", "STORAGE_SECRET_ACCESS_KEY", "STORAGE_FORCE_PATH_STYLE",
    "BACKUP_SOURCE_DATABASE", "OFFSITE_BACKUP_MAX_AGE_HOURS"].filter(k => source[k]).map(k => [k, source[k]]));
}

// Use a private cluster, even for local tests. An occupied port fails startup
// before any client connects. No ambient PG settings or bucket keys reach postgres.
function withScratchPostgres(run, binDir) {
  const port = 55432;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "artha-restore-"));
  const env = { PATH: process.env.PATH, HOME: tmp, LC_ALL: "C", PGCONNECT_TIMEOUT: "5" };
  const data = path.join(tmp, "data");
  const password = secret();
  const admin = secret();
  const pwfile = path.join(tmp, "init-password");
  let started = false;
  function pg(tool, args, extra = {}) {
    const result = spawnSync(binDir ? path.join(binDir, tool) : tool, args,
      { env, cwd: tmp, stdio: "pipe", timeout: 90_000, ...extra });
    if (result.status !== 0) throw failure("SCRATCH_" + tool.toUpperCase() + "_FAILED");
  }
  try {
    fs.writeFileSync(pwfile, admin + "\n", { mode: 0o600 });
    pg("initdb", ["-D", data, "--no-locale", "-E", "UTF8", "-U", "cluster_admin", "-A", "scram-sha-256", "--pwfile", pwfile]);
    fs.unlinkSync(pwfile);
    pg("pg_ctl", ["-D", data, "-l", path.join(tmp, "postgres.log"), "-w", "-o",
      "-h 127.0.0.1 -p " + port + " -c unix_socket_directories=''", "start"]);
    started = true;
    pg("psql", ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", String(port), "-U", "cluster_admin", "postgres"], {
      env: { ...env, PGPASSWORD: admin },
      input: "CREATE ROLE drill LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '" + password + "';\n" +
        "CREATE DATABASE " + target + " OWNER drill;\n",
    });
    // The callback must complete synchronously before teardown.
    return run({ tmp, url: "postgresql://drill:" + password + "@127.0.0.1:" + port + "/" + target });
  } finally {
    if (started || fs.existsSync(path.join(data, "postmaster.pid"))) {
      pg("pg_ctl", ["-D", data, "-w", "-m", "fast", "stop"]);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function verifyScheduledBackup(source) {
  const storage = scheduledConfig(source);
  return withScratchPostgres(({ tmp, url }) => {
    const file = path.join(tmp, "offsite-restore-drill-latest.json");
    const child = spawnSync(process.execPath, ["scripts/offsite-restore-drill.js"], {
      cwd: root, timeout: 30 * 60_000, killSignal: "SIGKILL", stdio: "ignore",
      env: {
        ...storage, PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, PG_BIN_DIR: source.PG_BIN_DIR,
        NODE_ENV: "test", DOTENV_CONFIG_PATH: os.devNull, ALLOW_RESTORE_TEST_DB: "true",
        RESTORE_TEST_DATABASE_URL: url, SCHEDULED_DRILL: "true",
      },
    });
    if (!fs.existsSync(file)) throw failure(child.error?.code === "ETIMEDOUT" ? "DRILL_TIMEOUT" : "DRILL_NO_REPORT");
    const result = JSON.parse(fs.readFileSync(file, "utf8"));
    if (child.status !== 0 || result.status !== "passed") {
      throw failure(/^[A-Z0-9_]+$/.test(result.code || "") ? result.code : "DRILL_FAILED");
    }
    return { ageHours: result.backup.ageHours, bytes: result.backup.bytes, tables: result.workload.tableCount,
      storedAt: result.backup.storedAt, finishedAt: result.finishedAt, sha256: result.backup.sha256 };
  }, source.PG_BIN_DIR);
}

if (process.argv[1] && path.resolve(process.argv[1]) === here) {
  const type = "scheduled_offsite_restore";
  try {
    const proof = verifyScheduledBackup(process.env);
    console.log(JSON.stringify({ type, status: "passed", ...proof }));
  } catch (error) {
    console.error(JSON.stringify({ type, status: "failed", code: error.code || "DRILL_FAILED" }));
    process.exitCode = 1;
  }
}
