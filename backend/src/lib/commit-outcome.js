import { setTimeout as delay } from "node:timers/promises";

/**
 * Makes `client.$transaction(async tx => …)` tell the truth about its COMMIT.
 *
 * Prisma 5.14 resolved an interactive transaction whose COMMIT had failed. The
 * query engine does report the failure, but the JavaScript client only looks for
 * an `error_code`, and a refused constraint, a full disk or a lost connection has
 * none. The server then answered "synced" for a sale it had not saved, the till
 * dropped its only copy, and sending the sale again was answered "already synced".
 * Prisma fixed that part in 6.3.0 (github.com/prisma/prisma/issues/17303).
 *
 * There is a second way, which Prisma 6.3.1 still has. When a callback swallows a
 * database error, PostgreSQL has already abandoned the transaction and answers
 * COMMIT with a rollback, which is not an error at all.
 *
 * So, for every interactive transaction:
 *
 * 1. After the callback, one statement asks for the transaction's id. An abandoned
 *    transaction refuses it, which closes the second way. This is the only added
 *    cost: one round trip.
 * 2. A failure the engine reports for COMMIT is thrown.
 * 3. Only then is PostgreSQL asked what became of that id, because an error does
 *    not always mean "not saved": the reply to a successful COMMIT can be lost.
 *    Saved returns the callback's value. Anything else throws a 503, which the
 *    till's sync engine keeps and sends again.
 *
 * Installed by db.js for PostgreSQL only, as the outermost layer around
 * `$transaction`: a layer that adds its own statements before COMMIT goes inside,
 * and an error in one of those is an ordinary error, passed on unchanged.
 */

// Long enough to outlast a dropped connection or a COMMIT that is still being
// written, short enough that a till's request does not hang on a dead database.
const CONFIRM_TIMEOUT_MS = 3_000;

// Prisma's own answers about COMMIT, which already mean "not saved" and which
// callers act on: a write conflict is retried, an expired transaction is not.
const KNOWN_NOT_SAVED = new Set(["P2034", "P2028"]);

export class CommitOutcomeError extends Error {
  constructor(message, code, cause) {
    super(message, { cause });
    this.name = "CommitOutcomeError";
    this.code = code;
    // Never a 4xx: the sync engine parks those for a human.
    this.statusCode = 503;
  }
}

export function confirmInteractiveCommits(client, Prisma) {
  const commitErrors = reportEngineErrors(client, Prisma);
  const runTransaction = client.$transaction.bind(client);

  client.$transaction = (work, options) => (
    // The batch form reports a failed COMMIT itself.
    typeof work === "function" ? runConfirmed(work, options) : runTransaction(work, options)
  );

  async function runConfirmed(work, options) {
    let value;
    let transactionId = null;
    try {
      return await runTransaction(async (tx) => {
        value = await work(tx);
        // Null when nothing was written.
        [{ id: transactionId }] = await tx.$queryRaw`SELECT pg_current_xact_id_if_assigned()::text AS id`;
        return value;
      }, options);
    } catch (error) {
      if (!commitErrors.has(error) || KNOWN_NOT_SAVED.has(error.code)) throw error;
      const outcome = transactionId ? await transactionOutcome(client, transactionId) : "aborted";
      if (outcome === "committed") return value;
      if (outcome === "aborted") {
        throw new CommitOutcomeError("The database could not save this change. Nothing was saved.", "COMMIT_NOT_SAVED", error);
      }
      throw new CommitOutcomeError("The database did not confirm whether this change was saved.", "COMMIT_OUTCOME_UNKNOWN", error);
    }
  }
}

/**
 * Throws every failure the engine reports for BEGIN and COMMIT, and returns the
 * set of errors that came from COMMIT itself.
 *
 * The check on `message` is the one Prisma 6.3.0 added, on the engine this client
 * already has. It matters for BEGIN too, where the same silence would run the
 * callback outside any transaction.
 */
function reportEngineErrors(client, Prisma) {
  const engine = client._engine;
  if (typeof engine?.transaction !== "function") {
    throw new Error("This Prisma version runs transactions differently. Update src/lib/commit-outcome.js before using it, or a failed COMMIT may be answered as saved.");
  }
  const commitErrors = new WeakSet();
  const runStep = engine.transaction.bind(engine);
  engine.transaction = async (step, ...details) => {
    try {
      const response = await runStep(step, ...details);
      if (typeof response?.message === "string") {
        throw new Prisma.PrismaClientUnknownRequestError(response.message, { clientVersion: Prisma.prismaVersion.client });
      }
      return response;
    } catch (error) {
      if (step === "commit") commitErrors.add(error);
      throw error;
    }
  };
  return commitErrors;
}

/** "committed", "aborted", or "unknown" when PostgreSQL cannot say in time. */
async function transactionOutcome(client, transactionId) {
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  for (let pause = 10; ; pause = Math.min(pause * 2, 250)) {
    const status = await Promise.race([
      // Each dead connection left in the pool fails one of these before a new one is opened.
      client.$queryRaw`SELECT pg_xact_status(${transactionId}::xid8) AS status`.then(([row]) => row.status, () => null),
      delay(Math.max(0, deadline - Date.now()), null, { ref: false }),
    ]);
    // Anything else is "in progress", or a transaction too old to be ours.
    if (status === "committed" || status === "aborted") return status;
    if (Date.now() + pause >= deadline) return "unknown";
    await delay(pause);
  }
}
