import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { scheduledConfig } from "../scripts/scheduled-restore.js";

const exec = promisify(execFile);
const fixture = process.argv.includes("--snapshot");
const dump = fixture ? fs.readFileSync(0) : Buffer.from("synthetic transport test only");
if (fixture) assert.equal(dump.subarray(0, 5).toString(), "PGDMP");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "artha-bucket-test-"));
const key = "backups/database/fixture/nightly.dump";
const requests = [];
let stored, sha, modified, corrupt;

// A loopback S3 fixture. Exercise the actual upload, metadata, listing and
// download clients. Only the container check gets a restorable PostgreSQL dump.
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  requests.push(req.method);
  if (req.method === "GET" && url.searchParams.get("prefix") === "backups/database/fixture/") {
    res.setHeader("content-type", "application/xml");
    return res.end("<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>" + key +
      "</Key><Size>" + stored.length + "</Size><LastModified>" + modified.toISOString() +
      "</LastModified></Contents></ListBucketResult>");
  }
  if (url.pathname !== "/bucket/" + key) return res.writeHead(404).end();
  if (req.method === "PUT") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    stored = Buffer.concat(chunks);
    sha = req.headers["x-amz-meta-sha256"];
    modified = new Date();
    return res.end();
  }
  if (!["HEAD", "GET"].includes(req.method)) return res.writeHead(403).end();
  res.setHeader("last-modified", modified.toUTCString());
  res.setHeader("content-length", stored.length);
  res.setHeader("x-amz-meta-sha256", sha);
  const copy = Buffer.from(stored);
  if (corrupt) copy[0] ^= 1;
  res.end(copy);
});

try {
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const config = {
    STORAGE_PROVIDER: "minio", STORAGE_BUCKET: "bucket", STORAGE_ACCESS_KEY_ID: "fixture",
    STORAGE_SECRET_ACCESS_KEY: "fixture-secret", STORAGE_FORCE_PATH_STYLE: "true",
    STORAGE_ENDPOINT: "http://127.0.0.1:" + server.address().port, BACKUP_SOURCE_DATABASE: "fixture",
  };
  assert.deepEqual(scheduledConfig({ ...config, UNRELATED_KEY: "discard" }), config);
  for (const invalid of [
    { BACKUP_KEY: key }, { DATABASE_URL: "unexpected" }, { RESTORE_TEST_DATABASE_URL: "unexpected" },
    { STORAGE_PROVIDER: "local" }, { BACKUP_SOURCE_DATABASE: "" }, { OFFSITE_BACKUP_MAX_AGE_HOURS: "27" },
  ]) assert.throws(() => scheduledConfig({ ...config, ...invalid }), /SCHEDULED_RESTORE/);
  const env = { ...config, PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, DOTENV_CONFIG_PATH: os.devNull };
  // A setup failure is a failed job. Leave no credentials or scratch cluster behind.
  await assert.rejects(exec(process.execPath, ["scripts/scheduled-restore.js"], {
    env: { ...env, PG_BIN_DIR: path.join(tmp, "no-tools") },
  }), error => {
    const result = JSON.parse(error.stderr);
    assert.equal(error.code, 1);
    assert.equal(result.status, "failed");
    assert.equal(result.code, "SCRATCH_INITDB_FAILED");
    assert.ok(!error.stderr.includes(config.STORAGE_SECRET_ACCESS_KEY));
    return true;
  });
  assert.deepEqual(fs.readdirSync(tmp), []);
  const file = path.join(tmp, "nightly.dump");
  fs.writeFileSync(file, dump);
  await exec(process.execPath, ["--input-type=module", "-e",
    'import {uploadDatabaseBackup} from "./src/modules/backups/database-backup.service.js";' +
    'await uploadDatabaseBackup({filePath:process.argv[1],databaseName:"fixture"});', file],
    { env: { ...env, NODE_ENV: "test", JWT_SECRET: "only-for-fixture-testing", DATABASE_URL: "file:fixture-test.db" } });
  assert.deepEqual(stored, dump);
  assert.equal(sha, crypto.createHash("sha256").update(dump).digest("hex"));
  assert.deepEqual(requests.splice(0), ["PUT", "GET"]);

  // The error cases end before PostgreSQL. Make even accidental tool launches
  // impossible, and never pass a configured database into this test.
  async function rejectCopy(code, calls) {
    const report = path.join(tmp, "offsite-restore-drill-latest.json");
    fs.rmSync(report, { force: true });
    await assert.rejects(exec(process.execPath, ["scripts/offsite-restore-drill.js"], { env: {
      ...env, SCHEDULED_DRILL: "true", NODE_ENV: "test", PG_BIN_DIR: path.join(tmp, "no-tools"),
      RESTORE_TEST_DATABASE_URL: "postgresql://localhost:1/unused_restore_test", ALLOW_RESTORE_TEST_DB: "true",
    } }), { code: 1 });
    assert.equal(JSON.parse(fs.readFileSync(report)).code, code);
    assert.deepEqual(requests.splice(0), calls);
  }
  modified = new Date(Date.now() - 27 * 3600000);
  await rejectCopy("OFFSITE_BACKUP_STALE", ["GET", "HEAD"]);
  modified = new Date(Date.now() + 3600000);
  await rejectCopy("OFFSITE_BACKUP_IN_FUTURE", ["GET", "HEAD"]);
  modified = new Date();
  corrupt = true;
  await rejectCopy("OFFSITE_BACKUP_CHECKSUM_MISMATCH", ["GET", "HEAD", "GET"]);
  corrupt = false;
  console.log("Off-site upload, read-back, freshness, corruption and configuration checks passed");
  if (fixture) {
    const { stdout } = await exec(process.execPath, ["scripts/scheduled-restore.js"], { env });
    const proof = JSON.parse(stdout);
    assert.equal(proof.status, "passed");
    assert.equal(proof.sha256, sha);
    assert.equal(proof.bytes, dump.length);
    assert.ok(proof.tables > 0);
    assert.deepEqual(requests, ["GET", "HEAD", "GET"]);
    assert.equal(fs.readdirSync(tmp).some(name => name.startsWith("artha-restore-")), false);
    console.log("Disposable PostgreSQL recovery passed");
  }
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
