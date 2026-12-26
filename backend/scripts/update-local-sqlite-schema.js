import "dotenv/config";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { maskDatabaseUrl } from "./test-db-utils.js";

const databaseUrl = String(process.env.DATABASE_URL || "");
if (!databaseUrl.startsWith("file:")) {
  console.error(`Local SQLite schema update requires a file: DATABASE_URL; received ${maskDatabaseUrl(databaseUrl)}`);
  process.exit(1);
}

const rawPath = decodeURIComponent(databaseUrl.slice("file:".length).split("?")[0]);
const databasePath = path.isAbsolute(rawPath) || /^[A-Za-z]:[\\/]/.test(rawPath)
  ? path.normalize(rawPath)
  : path.resolve(process.cwd(), "prisma", rawPath);
const filename = path.basename(databasePath).toLowerCase();
if (filename.includes("prod") || filename.includes("production") || !filename.endsWith(".db")) {
  console.error(`Refusing local schema update for production-looking or non-SQLite target: ${databasePath}`);
  process.exit(1);
}

const prismaCli = path.join(process.cwd(), "node_modules", "prisma", "build", "index.js");
// Both return the exit status instead of exiting: once the sync triggers are
// off, every path out of this script has to put them back first.
function runNode(scriptPath) {
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) console.error(result.error);
  return result.status ?? 1;
}

function runPrisma(args) {
  const result = spawnSync(process.execPath, [prismaCli, ...args], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) console.error(result.error);
  return result.status ?? 1;
}

console.log(`Updating local SQLite schema at ${maskDatabaseUrl(databaseUrl)} without destructive acceptance flags.`);
// Prisma's SQLite engine on Windows can fail without a useful message when
// the target file does not exist. Create it without truncating existing data.
fs.mkdirSync(path.dirname(databasePath), { recursive: true });
fs.closeSync(fs.openSync(databasePath, "a"));

// The sync triggers have to come off before Prisma touches the schema. Prisma
// rebuilds a changed SQLite table by dropping it and renaming a copy into its
// place, and SQLite refuses the rename while a trigger on another table still
// reads from the missing one ("error in trigger sync_bill_item_insert: no such
// table: main.Bill"). The push then dies between the two steps: the table is gone
// and its rows are stranded in "new_Bill", which the next push offers to discard.
//
// A file with nothing in it has no triggers, and skipping it keeps a first setup
// from needing a generated client before the generate step below.
if (fs.statSync(databasePath).size > 0) {
  const dropStatus = runNode(path.join(process.cwd(), "scripts", "drop-sqlite-sync-triggers.js"));
  if (dropStatus !== 0) process.exit(dropStatus);
}

let updateStatus = runPrisma(["db", "push", "--skip-generate", "--schema", "prisma/schema.prisma"]);
if (updateStatus === 0 && process.env.SKIP_LOCAL_PRISMA_GENERATE !== "true") {
  updateStatus = runPrisma(["generate", "--generator", "client", "--schema", "prisma/schema.prisma"]);
}
// The sync feed lives entirely in triggers defined by migrations, not in
// schema.prisma, so nothing above puts them back — which quietly turns two-way
// sync into push-only until someone notices a second device is missing bills.
// Reinstalling here is what keeps the server's startup check meaningful rather
// than something a developer learns to expect and ignore. It runs even when the
// update failed: Prisma refusing a destructive change leaves the old schema in
// use, and that schema needs its triggers as much as the new one does.
const triggerStatus = runNode(path.join(process.cwd(), "scripts", "install-sqlite-sync-triggers.js"));
if (updateStatus !== 0 || triggerStatus !== 0) process.exit(updateStatus || triggerStatus);
console.log("Local SQLite schema is aligned with prisma/schema.prisma, sync triggers reinstalled.");
