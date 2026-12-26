import db from "../src/db.js";

// Every trigger that belongs to the sync feed, by prefix rather than from the
// installer's list: a database last updated by an older checkout can hold one
// the installer no longer names, and that one would block a rebuild just as well.
// The prefix is the same one the startup check in sync-feed-integrity.js reads.
try {
  const triggers = await db.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, 5) = 'sync_'`,
  );
  // One transaction, so a failure part way leaves the feed whole.
  await db.$transaction(
    triggers.map(({ name }) => db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${String(name).replaceAll('"', '""')}"`)),
  );
  console.log(`Removed ${triggers.length} SQLite monotonic-sync triggers.`);
} finally {
  await db.$disconnect();
}
