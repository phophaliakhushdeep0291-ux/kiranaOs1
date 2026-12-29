import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { assertSuccess } from "./setup.js";

// A busy PostgreSQL bill counter can reject individual writes even after the
// transaction retries. Model the till's next outbox pass using the original IDs.
export async function pushSaleBatch(ctx, auth, events, duplicatePrefix, t) {
  const expected = new Map(events.map(({ eventId }, i) => [eventId, i < duplicatePrefix ? "duplicate" : "synced"]));
  assert.equal(expected.size, events.length);
  let pending = events;
  for (let pass = 0; pass < 4; pass++) {
    const { results, summary } = assertSuccess(await ctx.post("/api/sync/push", { events: pending }, auth));
    const byId = new Map(results.map(result => [result.eventId, result]));
    assert.equal(results.length, pending.length);
    assert.equal(byId.size, pending.length);
    let duplicates = 0;
    const deferred = pending.filter(({ eventId }) => {
      const result = byId.get(eventId);
      assert.ok(result, "Missing sync result for " + eventId);
      if (result.status === "failed" && result.result?.retryable === true && !result.success) return true;
      assert.equal(result.status, expected.get(eventId), eventId + ": " + result.code);
      assert.equal(result.success, true);
      if (result.status === "duplicate") duplicates++;
      return false;
    });
    assert.equal(summary.failed, deferred.length);
    assert.equal(summary.retryable, deferred.length);
    assert.equal(summary.duplicates, duplicates);
    assert.equal(summary.synced, pending.length - deferred.length - duplicates);
    if (!deferred.length) return;
    assert.ok(pass < 3, "Unsettled sales: " + deferred.map(event => event.eventId).join(", "));
    t.diagnostic(`Deferred sales on retry ${pass + 1}: ${deferred.length}`);
    pending = deferred;
    await delay(1000 * 2 ** pass);
  }
}
