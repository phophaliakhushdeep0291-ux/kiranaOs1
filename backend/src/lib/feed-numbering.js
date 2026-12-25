/**
 * Give a transaction's changes their sync numbers at its end, on PostgreSQL.
 *
 * A till pulls `ChangeLog.seq > cursor`, so within a shop the numbers have to
 * follow commit order. The feed triggers guarantee that by holding a per-shop lock
 * from a transaction's first number until it commits (migration
 * 000147_sync_feed_commit_order). By default they number at each write, which is
 * safe for any writer but makes a long transaction hold the shop's lock from its
 * first write.
 *
 * So an interactive transaction puts the numbering off, does its work, and numbers
 * everything in its last statement. The shop then queues only for that statement
 * and COMMIT, and no row lock is taken while the feed lock is held, so two writers
 * cannot deadlock on it.
 *
 * The last statement is required. Left to COMMIT, the numbering could fail there,
 * and Prisma 5.14 reports an interactive transaction whose COMMIT failed as a
 * success. See docs/SYNC_LATE_COMMITS.md.
 *
 * It also fails when the callback swallowed a database error. PostgreSQL would
 * answer that COMMIT with a silent rollback, so nothing was going to be saved.
 */
const NUMBER_LATER = "SET CONSTRAINTS ALL DEFERRED";
const NUMBER_NOW = "SET CONSTRAINTS ALL IMMEDIATE";

/** Changes `client` in place and returns it. Batches and single writes keep the default. */
export function numberFeedAtTransactionEnd(client) {
  const transaction = client.$transaction.bind(client);
  client.$transaction = (work, options) => {
    if (typeof work !== "function") return transaction(work, options);
    return transaction(async (tx) => {
      await tx.$executeRawUnsafe(NUMBER_LATER);
      const result = await work(tx);
      await tx.$executeRawUnsafe(NUMBER_NOW);
      return result;
    }, options);
  };
  return client;
}
