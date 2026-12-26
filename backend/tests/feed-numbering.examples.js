import assert from "node:assert/strict";
import { numberFeedAtTransactionEnd } from "../src/lib/feed-numbering.js";

// What the wrapper does around a transaction, without a database. That it keeps a
// till from missing a change is proven on PostgreSQL in
// tests/integration/sync-late-commits.integration.test.js.

function recordingClient({ failOn } = {}) {
  const log = [];
  const tx = {
    async $executeRawUnsafe(sql) {
      log.push(sql);
      if (sql === failOn) throw new Error("numbering failed");
    },
  };
  return {
    log,
    async $transaction(work, options) {
      log.push(["begin", options]);
      const result = typeof work === "function" ? await work(tx) : work;
      log.push("commit");
      return result;
    },
  };
}
const LATER = "SET CONSTRAINTS ALL DEFERRED";
const NOW = "SET CONSTRAINTS ALL IMMEDIATE";
const options = { isolationLevel: "Serializable", timeout: 15_000 };

{
  const client = recordingClient();
  assert.equal(numberFeedAtTransactionEnd(client), client, "the same client, so every importer of db.js gets it");
  const result = await client.$transaction(async () => { client.log.push("work"); return "value"; }, options);
  assert.equal(result, "value");
  assert.deepEqual(client.log, [["begin", options], LATER, "work", NOW, "commit"], "numbers are taken after the work and before COMMIT");
}
{
  const client = numberFeedAtTransactionEnd(recordingClient({ failOn: NOW }));
  await assert.rejects(client.$transaction(async () => "value"), /numbering failed/);
  assert.ok(!client.log.includes("commit"), "a failed numbering never reaches COMMIT, whose failure Prisma would hide");
}
{
  const client = numberFeedAtTransactionEnd(recordingClient());
  await assert.rejects(client.$transaction(async () => { throw new Error("work failed"); }), /work failed/);
  assert.ok(!client.log.includes(NOW), "nothing is numbered for work that is being rolled back");
}
{
  const client = numberFeedAtTransactionEnd(recordingClient());
  const batch = ["first", "second"];
  assert.equal(await client.$transaction(batch, options), batch);
  assert.deepEqual(client.log, [["begin", options], "commit"], "a batch is passed through unchanged");
}

console.log("feed numbering examples passed");
