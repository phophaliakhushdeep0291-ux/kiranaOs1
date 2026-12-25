# Sync: changes that commit late

Status, 2026-12-26: **the problem is real on PostgreSQL and is not fixed.** This
document records the evidence and compares two fixes. Nothing here is built.

Tests: `backend/tests/integration/sync-late-commits.integration.test.js`.

## The problem

A till asks for every change with a number above the last one it read
(`ChangeLog.seq > cursor`). PostgreSQL gives out the number when the row is
**written**, but other connections see the row only when its transaction
**commits**. Two transactions in one shop can therefore commit in the opposite
order to their numbers:

1. Transaction A writes and takes number 10. It is still open.
2. Transaction B writes, takes number 11, and commits.
3. A till pulls, receives 11, and moves its cursor to 11.
4. A commits. Number 10 is now visible, but the till only asks for numbers above 11.

The till never receives change 10 from the feed. Nothing reports an error, and the
fleet view calls that till current.

SQLite is not affected: it allows one writer at a time, so numbers follow commit order.

## How a number is assigned

| Step | Where |
|---|---|
| `seq` is a `BIGSERIAL`, so it comes from a PostgreSQL sequence | `backend/prisma-postgres/schema.prisma:2516`, migration `000023_…/migration.sql:49` |
| Row triggers on 11 tables insert the feed row during the write | migrations `000053_…:21-27, 53-55` and `000076_…:7-9`; functions last replaced in `000101_…:9-44` |
| Nothing makes writers in a shop take turns. The foreign key to `Shop` takes only a shared lock | `000101_…:3-7` |
| The pull reads `seq > cursor` and returns the last number it read | `backend/src/modules/sync/sync.service.js:1266-1320` |
| The till stores that number and acknowledges it | `frontend/src/features/core/sync/sync-pull.ts:290-342` |

`backend/docs/SYNC.md:377` says updates "cannot be missed". That is wrong for this
case. `backend/src/modules/products/catalogue-read.js:3-5` already notes that
PostgreSQL sequences are not commit-ordered.

**Some pairs are safe by accident.** Two sales in one shop queue on the bill
counter, which is updated before the first feed row. A sale overtaken by a purchase
is refused by PostgreSQL and retried with new numbers. Purchases and expenses have
neither protection: they take the shop's accounting lock only after their feed
numbers.

**How wide the window is.** It runs from a transaction's first feed row to its
commit: normally milliseconds, at most the transaction's time limit. That is 5
seconds by default and 15 to 60 seconds for a few operations, such as recording
damage (30). A till must also pull inside that window. Live updates make this
more likely, because each commit prompts the other tills to pull about 150 ms later.

## Evidence

PostgreSQL 18.7, separate connections. Each test waits until the held lock is
visible in `pg_locks`; none of them sleeps.

| Case | Result today |
|---|---|
| Two changes, same shop | **Missed** |
| Late change commits between two pages of one pull | **Missed** |
| Sale commits after a new customer (real service code) | **Missed** |
| Expense commits after a new customer (real service code) | **Missed** |
| Purchase overtaken by a sale (real service code) | **Missed**; stock is wrong on the other till |
| Fleet view of a till that lacks a change | **Says current** |
| Cleanup of the feed | **Can delete a change no till received** |
| Later change to the same row | Brings the missed one with it |
| Different shops | Safe |
| Same row | Safe: the second writer waits |
| Rollback | Safe: the unused number loses nothing |
| Late change on a page not yet reached | Safe |
| Two sales | Safe (bill counter) |
| Sale overtaken by a purchase | Safe (retried) |

The seven failing cases are marked `todo` with `KNOWN GAP` in their names, so the
suite stays green while their assertions stay strict.

It also happens without any forced timing. In 100 rounds of four simultaneous
writes in one shop, 26 to 42 expenses never reached the other till. The same writes
one at a time missed none. This is a deliberate stress run, **not** an estimate of
how often a real shop would see it.

Cleanup is a possible loss, not a current one: nothing schedules
`PRUNE_CHANGE_FEED`, and it only reports unless told to delete.

## How long a change stays missing

Any later change to the same row repairs it. Otherwise (read from the till's code,
not run in a browser):

| Data | Repaired by | Missing for up to |
|---|---|---|
| Bills from the last 3 days | Routine refresh while the app is open and online | About 10 minutes |
| Older bills, products and stock, customers, udhar, purchases | Full read once a day, or "Sync now" | About a day |
| Suppliers, expenses | Only opening that page while online | No limit |
| Stock movements | Nothing | No limit |

## Design 1: publish in commit order

**How it works here.** Take the number at the end of the transaction instead of at
the write. The same 11 triggers become deferred constraint triggers. Before
inserting, their functions take a shared lock on the `Shop` row, then a per-shop
advisory lock held until commit. Within a shop, the next transaction cannot take a
number until the previous one has committed, so numbers follow commit order.

**A required companion change.** Prisma 5.14 reports success for
`$transaction(async tx => …)` when the final COMMIT fails, although nothing was
saved. This was reproduced on the current schema by making COMMIT raise the error
codes for a refused constraint, a deadlock and a full disk, and by closing the
connection during COMMIT. Only a serialization failure is reported. Single writes and
`$transaction([…])` report all of them. Moving work into COMMIT
would make that far more likely to matter. So each interactive transaction must end
with `SET CONSTRAINTS ALL IMMEDIATE`, which does the numbering in an ordinary
statement whose errors are reported. With it, every one of those failures was
reported in the trial. There are about 200 call sites, so this belongs in one place,
`backend/src/db.js`, for PostgreSQL only.

| Question | Answer |
|---|---|
| Write speed | One extra round trip per transaction, and two short locks per feed row. Writers in one shop queue only from numbering to commit. Not benchmarked |
| Long-running transaction | Blocks nobody while it is open; it is numbered when it finishes. A very large one holds the shop's lock while it inserts all its feed rows |
| Migration | 1. Ship the `db.js` change, which does nothing under today's triggers. 2. In one migration, replace the functions and swap all 11 triggers; it waits for writes in progress on those tables. 3. If shops are live by then, recover changes already missed; see below |
| Old tills | No change. Pull, acknowledge, fleet view and cleanup keep their meaning |
| Roll back | A migration that restores the old functions and triggers. No data changes, so it can be done at any time; the gap returns |
| Restore problem | Not fixed; see below |

**Trial.** Built in a throwaway database, then removed. All seven gaps closed and
the stress run missed nothing. The existing `sync`, `billing`,
`serializable-conflicts` and `production-concurrency` integration files passed on
PostgreSQL. One new test fails under it, as it should: the one that records that a
number is taken at the write.

**Rejected variant.** Taking the lock at the write also closes the gap, but it holds
the shop's lock for the whole transaction. One slow transaction then blocks the
shop, and the trial produced a deadlock.

## Design 2: a safe per-shop watermark

**How it works here.** Numbers stay as they are, but a pull never goes past the
highest number below which nothing is still open. An open transaction's number is
invisible, so the server needs a signal. Each writer takes a shared per-shop
advisory lock before its number; the server advances a stored watermark only when it
can briefly take that lock exclusively. Filtering by PostgreSQL transaction id alone
is not enough, because transaction ids and feed numbers can be in different orders.

| Question | Answer |
|---|---|
| Write speed | Almost no cost; writers do not wait for each other |
| Long-running transaction | Stops delivery to **every till in the shop** until it ends. A constantly busy shop could also keep the watermark from advancing |
| Migration | Add a watermark per shop, starting at the current highest number; add the lock to the trigger functions; change pull, status, acknowledge, fleet view and cleanup together. Recover missed changes as for Design 1 |
| Old tills | Keep working: the server just returns a lower "next" number |
| Roll back | Ignore the watermark in the server code. Quick, but the gap returns |
| Restore problem | Not fixed; the watermark is restored with the rest |

Not built or trialled. A missed reader fails silently: any code that keeps using the
highest number instead of the watermark brings the gap back.

## Changes already missed

A fix stops new gaps; it does not bring back a change a till has already skipped.
Raising `Shop.dataEpoch` makes every till sign in again and rebuild from the server.
It also makes the server refuse work a till has not sent yet, so each till must finish
sending first. If no shop is live when the fix ships, skip this step.

## The restore problem

After a whole-database restore the server reuses numbers, so a till whose cursor is
ahead gets an empty, successful answer and misses new changes. **Neither design
fixes this**, because the numbers come from the restored database. It needs its own
step: raise `Shop.dataEpoch` for every shop as part of the restore. Restoring one
shop's backup already does this (`backend/src/modules/backups/backup.service.js:316`);
`backend/docs/DISASTER_RECOVERY.md` has no such step for the whole database. A pull could also
refuse a cursor above the highest number ever issued, but that only helps until the
server passes the old cursor.

## Recommendation

**Design 1, numbering at the end of the transaction, together with the `db.js`
change.** It fixes the cause in one place, leaves every reader and every old till
alone, and a slow transaction delays only its own changes. Design 2 is cheaper for
writers, but turns one slow transaction into a delay for the whole shop and has to be
right in five places.

Do not ship the triggers without the `db.js` change. If that change is not wanted,
Design 2 is the safer choice.

## Not proven

- How often this happens in a real shop.
- The till's own repairs: read from code, not run in a browser.
- Design 1's cost under load, for very large transactions, or for a transaction that
  writes to two shops. Whether it causes more serialization retries was not measured.
- The end-of-transaction step was tested from outside the app, not built into `db.js`.
- A connection lost during the final COMMIT itself is still reported as saved, today
  and under both designs. Whether a newer Prisma fixes that was not checked.
- Anything about Design 2 beyond reasoning from the code.
