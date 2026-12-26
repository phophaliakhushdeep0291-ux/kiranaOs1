# What supplier history and journal posting cost the database — 27 December 2026

**Nothing here was urgent.** Two of the three proposed changes are safe and small, and **both were made on 27 December, after these measurements**. The third, a new index, has not been made and can wait until a shop has recorded thousands of supplier payments. No shop is live yet, so every number below comes from made-up shops on a test server.

| Proposed change | Recommendation | Starts to matter at | Smallest change |
| --- | --- | --- | --- |
| Read only the needed columns of a supplier payment | **Worth doing, small. Done.** 74% less data, same rows, same pages | Any shop whose tills do a full read. At 1,000 purchases a page: 400 KB becomes 106 KB | A nine-column `select` in `attachSupplierPayments` (`sync.service.js:972`) |
| Index on shop, purchase and type | **Not yet.** Clear gain for one-purchase lookups, none for full pages, statements or the bank screen | About 5,000 supplier payments in one shop, or a ledger of about a million rows in total, whichever comes first | One migration with a *partial* index, `WHERE "purchaseBillId" IS NOT NULL` |
| Check each business date once per posting | **Worth doing, small. Done.** 3 to 5 fewer statements for a bill, 2 for a purchase, none for a payment | Any shop; the gain is the network distance to the database, five times per GST bill | Remember checked dates inside `postFinancialLedgerRows` (`general-ledger.service.js:76`) |

Measured on commit `3a199cb5`: "today" and all line numbers below mean that code, before the two changes. Numbers: `docs/evidence/ledger-cost-2026-12-27.json`. Script: `backend/scripts/ledger-cost/`.

## The shops

| | Small | Busy | Four busy shops in one database |
| --- | ---: | ---: | ---: |
| Bills / purchases / supplier payments a day | 40 / 2 / 1 | 200 / 10 / 6 | 200 / 10 / 6 each |
| Ledger rows after one year | 75,074 | 375,744 | 1,502,976 |
| Supplier payments and reversals per shop | 371 | 2,227 | 2,227 |
| Ledger table and its indexes | 42 + 18 MB | 210 + 89 MB | 844 + 356 MB |

Assumed, not known: 365 trading days; one bill in five on udhar and one in two with GST; a third of purchases paid in full, a third 30% in cash, a third on credit; 15 or 40 suppliers, the largest with about a fifth of the purchases; one payment in 50 reversed; twelve closed months. The rows have the width of rows the application writes: bills within 6 bytes, purchases 25 bytes wider, payments 58 to 107 bytes wider.

PostgreSQL 18.7 on an 8 GB Apple M2, 128 MB shared buffers, no network between application and database. **Other programs kept this Mac busy (load 7 to 29), so read the milliseconds as rough.** The conclusions rest on statements, rows, bytes and pages, which do not depend on load. A page is 8 KB.

## Who reads supplier history

| Caller | What it loads | By purchase? |
| --- | --- | --- |
| `attachSupplierPayments` (`sync.service.js:972`), from a till's full read (`:1092`) and from every pull that carries a purchase (`:1338`) | Whole rows; uses 9 of 22 columns, never `evidenceJson` | Yes |
| `settledPaiseByPurchase` (`purchase-money.js:12`), from purchase edits and replays, daily closing and the payment summary | **Totals, added up in the database** | Yes |
| Reversal check before a purchase edit (`sync.service.js:3297`) | A count | Yes |
| Supplier statement (`suppliers.service.js:157`) | Whole rows, up to four times the page size | No, by supplier |
| Bank screen (`bank-reconciliation.service.js:682`) | Whole rows, up to 5,001 | No, by date |

The review is right about the missing index and the repeated period check, and wrong or incomplete on three points:

- `settledPaiseByPurchase` does not load rows. It already groups in the database, so a narrower select has nothing to save there. Only `attachSupplierPayments` loads whole rows by purchase.
- The bank screen does need `evidenceJson`: furniture orders keep their payment details in it. Leaving it out would break matching for those shops.
- The posting line it names has moved: the function starts at `general-ledger.service.js:67` and the check is at `:76`.

One more thing turned up. A cashier's pull loads the supplier payments too, and then drops the purchases they belong to. That is work for the task on unnecessary sync reads.

## Supplier history: busy shop

Each cell is *pages touched · KB sent · median / p95 ms, warm*. Statement counts are the same in every column.

| Read | Today | Narrow select | Index | Both |
| --- | --- | --- | --- | --- |
| Pull after one purchase or payment | 2,264 · 1.6 · 0.83 / 1.26 | 2,264 · 0.4 · 0.77 / 1.06 | 5 · 1.6 · 0.39 / 0.52 | 5 · 0.4 · 0.34 / 0.52 |
| Full read, one page of 1,000 purchases | 2,264 · 400.3 · 11.16 / 19.32 | 2,264 · 105.8 · 7.14 / 10.94 | 535 · 400.3 · 12.07 / 47.19 | 535 · 105.8 · 7.88 / 40.51 |
| Paid so far on one purchase (edit, replay) | 2,264 · 0.1 · 0.7 / 5.16 | – | 5 · 0.1 · 0.25 / 0.43 | – |
| Supplier cash in one daily closing | 2,346 · 0.2 · 2.13 / 4.33 | – | 85 · 0.2 · 1.46 / 16.22 | – |
| Payment summary, one month | 2,264 · 3.4 · 1.72 / 5.58 | – | 100 · 3.4 · 1.32 / 1.75 | – |
| Payment summary, one year | 2,264 · 71.2 · 16.08 / 21.84 | – | 2,295 · 71.2 · 15.9 / 23.97 | – |
| Was a payment reversed? | 47 · 0.0 · 0.2 / 0.26 | – | 3 · 0.0 · 0.22 / 0.52 | – |
| Statement of the largest supplier | 2,008 · 1,103.9 · 30.35 / 78.06 | 2,008 · 287.2 · 17.38 / 113.27 | 2,008 · 1,103.9 · 30.85 / 74.95 | 2,008 · 287.2 · 18.26 / 37.5 |
| Bank screen, one month | 4,498 · 2,826.2 · 235.82 / 385.06 | 4,498 · 2,085.5 · 193.58 / 561.13 | 4,498 · 2,826.2 · 254.34 / 542.05 | 4,498 · 2,085.5 · 215.97 / 356.09 |

Times are for the full index. The partial one touches the same pages or one fewer.

- **Without the index, the cost of one purchase is the shop's whole payment history.** PostgreSQL finds the shop's payments by type, reads all 2,227, and throws away all but the one or two that belong to the purchase. Bills do not add to this, and neither do other shops: with four busy shops in one database the same lookup still touches 2,264 pages.
- **The index does nothing for the supplier statement or the bank screen**, which do not search by purchase, and nothing for a year's summary, which needs nearly every payment anyway.
- **A full page of 1,000 purchases touches fewer pages with the index in this shop, but is no faster.**
- **The narrow select saves bytes, not pages.** The row has to be read from the same page either way.

The same at the other sizes, median / p95 in ms:

| | Small | Busy | Four busy |
| --- | ---: | ---: | ---: |
| One purchase, pages: today / index | 379 / 3 | 2,264 / 5 | 2,264 / 5 |
| One purchase, warm: today | 0.42 / 0.55 | 0.83 / 1.26 | 2.22 / 13.24 |
| One purchase, warm: index | 0.37 / 1.01 | 0.39 / 0.52 | 1.17 / 6.94 |
| One purchase, first read: today, median (worst of 5) | 18 (39) | 139 (287) | 176 (182) |
| One purchase, first read: index, median (worst of 5) | 0.4 (0.9) | 0.8 (6.4) | 0.6 (1.1) |
| Page of 1,000 purchases, KB: today / narrow | 288 / 76 | 400 / 106 | 400 / 106 |

"First read" means the pages were not in PostgreSQL's own memory. The Mac's file cache may still have held some of them, so the page counts are the result and those times only a hint. The four-shop times were taken under the highest load (14 to 28).

### At how many payments does it matter?

One lookup by purchase, in shops that differ only in their number of supplier payments:

| Supplier payments in the shop | Pages today | Pages with the index | Today, median / p95 ms | With the index |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 103 | 4 | 0.39 / 1.01 | 0.39 / 0.79 |
| 1,000 | 1,018 | 4 | 0.53 / 4.44 | 0.3 / 0.75 |
| 5,000 | 5,077 | 5 | 1.51 / 4.97 | 0.34 / 3.47 |
| 20,000 | 20,301 | 4 | 58.2 / 103.15 | 0.36 / 0.8 |

The first thousand payments are not worth an index. Around 5,000 the lookup goes through 40 MB for one purchase, and at 20,000 it no longer fits in the memory PostgreSQL has here. The busy shop above reaches 5,000 in a little over two years.

There is a second effect that no timing shows. Purchase edits and replays run this lookup inside a serializable transaction. Without the index PostgreSQL gives up on remembering single rows and **notes the whole ledger table as read, for all shops, already at 100 payments, the smallest number tried**. With the index it notes one or two rows. That can cause extra automatic retries when many tills write at once. How many was not measured.

## Posting: where the statements go

Statements inside `postFinancialLedgerRows`, the same at every shop size. "Whole request" is the sync push a till sends.

| What is posted | Ledger rows | Lock | Period checks | Ledger rows saved | Shop and accounts read | Journal | Posting | Posting, dates checked once | Whole request |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cash bill without GST | 4 | 1 | 4 | 4 | 2 | 3 | 14 | 11 | 58 |
| Cash bill with GST | 6 | 1 | 6 | 6 | 2 | 3 | 18 | 13 | 62 |
| Udhar bill with GST | 6 | 1 | 6 | 6 | 2 | 3 | 18 | 13 | 75 |
| Purchase, 30% paid in cash | 3 | 1 | 3 | 3 | 2 | 3 | 12 | 10 | 30 |
| Supplier payment | 1 | 1 | 1 | 1 | 2 | 3 | 8 | 8 | 36 |
| Reversal of a supplier payment | 1 | 1 | 1 | 1 | 2 | 3 | 8 | 8 | 30 |
| Return of a cash bill with GST | 6 | 1 | 6 | 6 | 2 | 3 | 18 | 13 | 58 |

Time inside one posting, busy shop, median / p95 in ms:

| What is posted | Shop read | Lock | Period checks | Checked once | Ledger rows | Accounts | Journal | Whole posting | Posting, checked once | Whole request |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cash bill without GST | 0.99 / 1.79 | 0.24 / 0.48 | 1.17 / 1.92 | 0.31 / 0.75 | 2.16 / 4.18 | 0.49 / 1.06 | 1.33 / 3 | 6.56 / 10.55 | 5.88 / 9.56 | 37.59 / 54.7 |
| Cash bill with GST | 1.05 / 2.22 | 0.24 / 0.73 | 1.75 / 3.32 | 0.31 / 0.65 | 3.18 / 6.16 | 0.49 / 1.38 | 1.56 / 3.44 | 8.92 / 28.5 | 7.11 / 15.44 | 41.99 / 83.25 |
| Udhar bill with GST | 0.92 / 1.76 | 0.25 / 0.45 | 1.74 / 4.4 | 0.3 / 0.65 | 3.09 / 7.97 | 0.48 / 1.01 | 1.56 / 3.04 | 8.63 / 20.17 | 6.98 / 12.56 | 46.73 / 63.64 |
| Purchase, 30% paid in cash | 0.88 / 2.4 | 0.24 / 0.56 | 0.84 / 2.26 | 0.29 / 0.9 | 1.5 / 3.04 | 0.46 / 1.24 | 1.34 / 3.92 | 5.43 / 11.38 | 5.33 / 11.41 | 15.49 / 40.61 |
| Supplier payment | 0.86 / 1.73 | 0.22 / 0.48 | 0.3 / 0.57 | 0.29 / 0.72 | 0.74 / 3.2 | 0.48 / 1.24 | 1.32 / 3.54 | 4.32 / 11.11 | 4.32 / 10.08 | 17.08 / 37.14 |
| Reversal of a supplier payment | 0.97 / 2.38 | 0.25 / 0.59 | 0.31 / 0.83 | 0.33 / 0.77 | 0.64 / 1.5 | 0.5 / 1.23 | 1.46 / 6.42 | 4.39 / 9.83 | 4.68 / 13.92 | 103.81 / 135.34 |
| Return of a cash bill with GST | 1.03 / 1.73 | 0.28 / 1.22 | 1.91 / 4.95 | 0.32 / 0.78 | 3.24 / 6.39 | 0.51 / 1.07 | 1.63 / 5.48 | 8.57 / 17.97 | 6.98 / 10.46 | 122.43 / 197.75 |

- **Period checks are about a fifth of a GST bill's posting: 1.75 ms of 8.9.** Checking the date once leaves 0.31 ms, so a posting saves about 1.4 ms and a whole push of 42 ms saves about 3%. That is inside the noise of the whole request, which did not get measurably faster here.
- **All of the saving falls while the shop's lock is held**, when every other till of that shop has to wait. With a database one millisecond away, five fewer statements would be about five more milliseconds saved.
- **Every real posting has one business date for all its rows**, so N checks always become one. A payment or reversal has one row and saves nothing.
- **Saving the ledger rows is the largest part**, one statement per row, then the period checks and the journal.
- A reversal and a return take over 100 ms in total because they check the owner's PIN, which is slow on purpose. That is not database time.

## What the index would cost

| | Small | Busy | Four busy |
| --- | ---: | ---: | ---: |
| Size, full / partial | 0.66 / 0.15 MB | 3.13 / 0.56 MB | 12.3 / 2.13 MB |
| Log written per ledger row: none / full / partial | 1,453 / 1,577 / 1,493 bytes | 1,459 / 1,582 / 1,501 bytes | 1,843 / 1,971 / 1,944 bytes |
| Pages touched per ledger row: none / full / partial | 21.2 / 23.2 / 21.5 | 22.5 / 25.1 / 23 | 25.5 / 28.6 / 25.8 |
| Time per ledger row: none / full / partial | 0.0622 / 0.0615 / 0.0644 ms | 0.0328 / 0.0396 / 0.0404 ms | 0.0502 / 0.0596 / 0.0565 ms |
| Build, full, plain: median / p95 (longest wait of a writer) | 165 / 184 ms (189 ms) | 488 / 1742 ms (1739 ms) | 3535 / 5954 ms (5954 ms) |
| Build, full, `CONCURRENTLY`: median / p95 (longest wait of a writer) | 279 / 344 ms (90 ms) | 623 / 2249 ms (88 ms) | 11882 / 17106 ms (945 ms) |
| Build, partial, plain: median / p95 (longest wait of a writer) | 36 / 95 ms (103 ms) | 265 / 2251 ms (2251 ms) | 4310 / 4854 ms (4903 ms) |
| Build, partial, `CONCURRENTLY`: median / p95 (longest wait of a writer) | 72 / 336 ms (46 ms) | 946 / 2390 ms (58 ms) | 5306 / 21863 ms (270 ms) |
| Drop, partial, plain: median / p95 | 4.41 / 10.28 ms | 1.07 / 9.86 ms | 2.6 / 28.19 ms |

- **Use the partial form.** Most ledger rows are bills and name no purchase. Leaving them out makes the index about a sixth of the size, and a cash bill then writes nothing to it.
- **A plain `CREATE INDEX IF NOT EXISTS` is enough while the ledger is small.** It blocks writers while it builds: at most 0.1 seconds in the small shop, 2.3 in the busy one and 5 with 1.5 million rows, on a Mac under load. So add it before the whole ledger passes about a million rows, even if no single shop has 5,000 payments yet.
- **`CONCURRENTLY` has two traps.** In a Prisma migration it only works as the single statement of its file; with a second statement the deployment fails (`P3018`, `25001`). And a build that is interrupted leaves a broken index, which a second run with `IF NOT EXISTS` does not repair.
- **Rollback** is one `DROP INDEX`, a few milliseconds (28 at worst). No data changes. Prisma does not report the partial index as schema drift, and the repository already has indexes that exist only in migrations.

## Behaviour

Run on the small and the busy shop, for the present code, each change alone and all together. Every version gave the same answers.

- **Payments and reversals.** Nine steps on one purchase of 1,000 with 300 paid at once: payments saved out of order, two in the same millisecond, two reversals, a second reversal of the same payment (refused, `PAYMENT_ALREADY_REVERSED`), a payment above the balance (refused, `PAYMENT_EXCEEDS_DUE`), and a last payment that settles it. Order, paid, due and status were identical after each step, ending at paid 1,000 and due 0.
- **A year of history.** All purchases with their payments, all closings, all supplier statements and the bank screen gave identical results.
- **Closed periods.** Refused with `ACCOUNTING_PERIOD_CLOSED` and nothing saved, for a bill dated in a closed month; one batch with two dates, whichever of the two is closed; a second posting later in the same transaction; and a month closed by another transaction while the bill waits. If the bill gets there first, the closing waits, includes it, and the next bill is refused.
- **The check can fail.** A deliberately wrong version that looks up only the first row's date posted into the closed month, and the check caught it.

Checking a date once is safe because the first check takes the shop's lock and keeps it until the transaction ends, and closing a month needs the same lock. It is only safe *inside one posting's transaction, for the same date*.

The existing PostgreSQL tests for reversals, supplier payment identity, purchase edits and reports (132 tests), and the two general-ledger database checks, pass on the present code and with all three changes switched on together.

After the two changes were made in the application, the small shop was measured again. All 170 counts of statements, rows, bytes and pages matched the ones above, for the former code and for the new, and so did every behaviour check. The same PostgreSQL tests pass on the changed application, as do those for sync, furniture deliveries, stock damage and the general ledger. Two tests in the normal suite now fail if either change is lost: `tests/accounting-journal-postings.examples.js` and `tests/sync-pull-carries-the-same-replica.examples.js`.

## Not proven

- **Real shops.** The mix of bills, purchases and payments is a guess. So is the shop size at which any of this starts to matter.
- **Network distance.** Application and database shared one machine. With a real network each statement costs one round trip more, which makes the saved period checks worth more than they look here.
- **Many tills at once.** Fewer statements under the shop's lock, and fewer rows noted as read, should help most then. Neither was measured.
- **Exact times.** The Mac was busy throughout.
- **A larger idea, not tested:** the ledger rows of a posting are saved one statement at a time. Saving them together would cut as many statements again as the period check, and they take nearly twice as long.

## Repeat it

Needs a PostgreSQL server where the user may create databases. The script makes its own, named `artha_test_20_*`, and drops them. From `backend`:

```sh
npm run prisma:generate:postgres
POSTGRES_TEST_DATABASE_URL=postgresql://… node scripts/ledger-cost/run.mjs small
```

`small` took 2 minutes here, and 11 while another full test suite was running. A second run gave the same ledger pages, rows and statement counts, and the same behaviour. `busy`, `four` and `sweep` are the other parts; without a name all four run, which takes about 25 minutes and 2 GB of disk. `LEDGER_COST_EVIDENCE=/some/file.json` writes the numbers somewhere other than the evidence file. The two changes are now in the application, so the script puts the former code back in memory for its "baseline" and still compares old with new. If one of the functions changes again, it stops and says so instead of measuring the wrong thing.
