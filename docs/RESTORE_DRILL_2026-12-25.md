# Backup and restore drill, 25 December 2026

**Live recovery unverified.** This drill used synthetic data on a local PostgreSQL 18.7
server. A backup was restored into a different, empty database and matched the source
exactly. It says nothing about whether a production backup exists or can be restored; see
[What this does not prove](#what-this-does-not-prove).

Code: `cb495730`. No script in `backend/` was changed. Helpers and raw output are in
[`evidence/restore-drill-2026-12-25/`](evidence/restore-drill-2026-12-25/).

## Backup paths in the code

| Path | Schedule | Encrypted by the app | Destination | Needs |
|---|---|---|---|---|
| Whole database, Railway cron service (`railway.backup.json`) | Daily, 20:30 UTC (02:00 IST) | **No.** SHA-256 only; privacy depends on the bucket | S3, R2 or MinIO, `backups/database/<db>/` | A separate `backup` service whose config path is `/backend/railway.backup.json`, `DATABASE_URL`, `STORAGE_*`, and the backend's production secrets |
| Whole database, worker job | Every 24 h (`DATABASE_BACKUP_INTERVAL_HOURS`) | **No**, same upload | Same | `DATABASE_BACKUP_ENABLED=true` (default `false`), `QUEUES_ENABLED`, `REDIS_URL`, a running worker, `STORAGE_*` |
| Whole database, by hand (`npm run backup:postgres`) | None | No | Local `BACKUP_DIR`, lost with a container | `DATABASE_URL`, `pg_dump` |
| One shop (`POST /api/jobs/backups`) | **None**, only when an owner asks | Yes, AES-256-GCM | `STORAGE_PROVIDER`, `backups/shops/<shop>/` | `BACKUP_ENCRYPTION_KEY`; in production also cloud storage, Redis and a worker |

Copies are kept 30 days by default, and never fewer than 3 database dumps. Railway's own
backups are a separate feature; the 25 December review found none, and no schedule.

## Results

Source: two synthetic shops, 217 bills, 7,400 rows in 148 tables, all 147 migrations.

| Check | Source and restored copy | Result |
|---|---|---|
| Row counts and content hashes | 148 tables, 7,400 rows | Match |
| Stock | 9 products; ledger net 4,270 and 97 | Match |
| Sales, paid, due (paise) | 7,767,200 / 6,425,600 / 1,341,600 and 10,005 / 4,002 / 6,003 | Match |
| Customer dues; supplier billed, paid, due | 7 customers, 3 suppliers | Match |
| Trial balance (paise) | 24,143,629 and 17,655 on each side, difference 0 | Match |
| Sync triggers | 11 present and enabled, same definitions and functions | Match |
| Sequence and cursors | `ChangeLog` at 3140; till cursor 3140; bill counters | Match |
| Indexes, constraints, columns | 635 / 1,860 / 2,395 | Match |
| Already processed sale re-sent to a freshly started server | Returned `duplicate`; bills, payments, ledger, stock, due, bill number and feed unchanged | Pass |
| Next new sale on the restored copy | Next bill number; a till at cursor 3140 received it | Pass |
| One-shop backup, wipe and restore, on PostgreSQL | 4,032 records in 108 tables, 0 paise and 0 units different; its own failure check (one paise, one unit) also passed | Pass |

**Recovery time (local):** restore 1.2 s, then 1.5 s for the server to start. The whole
drill, including backup and checks, took 2.8 s for a 0.8 MB dump. An earlier run of the
same steps restored in 0.6 s. Do not use these as production estimates.

**Recovery point:** snapshot at 10:30:14 UTC. The last recovered bill was created at
10:30:14.093 UTC, change-feed sequence 3140. A sale made on the source after the backup was
not in the copy, as expected.

**The check can fail.** Each change was made to the restored copy, caught, then undone:

| Change | `compare.sql` | Existing `proof:dr` content check |
|---|---|---|
| One paise added to one customer's due | Caught | Caught |
| One sync trigger disabled | Caught | **Not seen** |
| Sync sequence moved back by one | Caught | **Not seen** |

`proof:dr` says itself that it does not compare sequences. Both gaps matter: with the trigger
off, changes silently stop reaching other tills; with the sequence behind, the next write
fails on a duplicate key. Run `compare.sql` as well in a live drill.

## Problems found

1. **A till that synced after the backup point misses new changes after a whole-database
   restore.** The restored server reuses sequence numbers. In the drill, a till at 3147 got a
   successful, empty pull and never received the new sale through the feed. The later
   10-minute snapshot may repair this; that was not tested. The lost sale and the new sale
   also got the same bill number. The one-shop restore avoids the cursor problem by raising
   `Shop.dataEpoch`; the whole-database path had no such step. **The step is now in
   [DISASTER_RECOVERY.md](../backend/docs/DISASTER_RECOVERY.md#after-a-real-whole-database-restore-make-every-till-rebuild)**,
   done by hand. Tested on a restored copy: no registered till was still accepted. The one tested
   over the API got `409 DEVICE_REBOOTSTRAP_REQUIRED`, wrote nothing, and after signing in
   received the full shop and could sell again. The rebuild erases the till's own data, so its bills must be saved
   first. That part was read from the till's code, not tested on a till.
2. **Not fixed: whole-database dumps are not encrypted by the app**, although `DISASTER_RECOVERY.md`
   asks for encrypted storage. Confirm encryption and access rules on the bucket.
3. **Not fixed: change-feed timestamps follow the database's time zone.** The triggers wrote local time
   (5 h 30 min ahead) here. Check that production runs in UTC, or the off-site drill's
   "newest record" will be wrong.

## What this does not prove

Missing before anyone can say production is recoverable:

- **An actual production backup.** None has been seen: no key, date, size or checksum.
- **Access to it.** Nobody has shown they can list and download it.
- **Its keys.** Whole-database dumps need the bucket credentials. One-shop files need the
  `BACKUP_ENCRYPTION_KEY` they were written with. The backend's other secrets are not in a
  dump, and stored payment-provider credentials cannot be read without
  `PAYMENT_CREDENTIALS_ENCRYPTION_KEY`.
- **The deployed backup configuration.** Whether the `backup` service exists, uses the right
  config file, has its variables, and has ever finished a run.

Also untested: upload and download, retention, production-size timing, Railway's network and
permissions, alerts for missed backups, and real tills reconnecting. Production services
appeared stopped from 10 December, so scheduled runs may have stopped too.

## Checklist for a live drill

Nothing here writes to the production database.

- [ ] List the bucket under `backups/database/`. Write down the newest key, time, size and
      SHA-256. If it is empty, stop: there is no backup to test.
- [ ] Open the `backup` service. Confirm its config path, schedule and variables, and that its
      last log line says `"type":"postgres_backup_offsite","status":"passed","verified":true`.
- [ ] Confirm the bucket is private, encrypted, and outside the Railway project.
- [ ] Confirm the backend secrets, `BACKUP_ENCRYPTION_KEY` and
      `PAYMENT_CREDENTIALS_ENCRYPTION_KEY` are stored somewhere other than Railway.
- [ ] Create an empty PostgreSQL 18 database whose name contains `drill`.
- [ ] Run `npm run drill:restore:offsite` as described in
      [railway.md](deploy/railway.md#restoring-a-stored-nightly-backup). It downloads the
      stored copy and never connects to production. If the newest copy is older than 26 hours
      it refuses; record that as a finding before raising the limit.
- [ ] Run `compare.sql` on the drill database. Expect 11 enabled triggers, `unfinished=0`
      migrations, `difference=0` for every shop, and `last_value` at or above every `max_seq`.
- [ ] Compare one shop's sales, two customer dues and one product's stock with the owner's
      own records.
- [ ] Write down the restore time, and the gap between the newest bill and the moment of
      failure you are planning for. That gap is the trade you would lose.
- [ ] Delete the drill database and any dump. They hold real customer data.

For a real recovery, as opposed to a drill, have an engineer follow
[make every till rebuild](../backend/docs/DISASTER_RECOVERY.md#after-a-real-whole-database-restore-make-every-till-rebuild)
before the API starts again.

## Commands

From `backend/`, after `npm ci`. `drill-env.sh` empties the environment, names every setting,
accepts only the local test server, and refuses to run if `backend/.env` exists. The per-shop
drill erases the source database first, so use a disposable one.

```bash
export DRILL_WORK_DIR=<scratch folder>; mkdir -p "$DRILL_WORK_DIR/backups"
D=../docs/evidence/restore-drill-2026-12-25
drill() { sh $D/drill-env.sh "$@"; }

# Create artha_test_21_source and artha_test_21_restore first, both empty.
drill npm run prisma:generate:postgres
drill node scripts/deploy-postgres-migrations.js
drill node scripts/backup-drill-verify.js     # one-shop drill, proves it can fail
drill node scripts/backup-drill.js            # one-shop drill, leaves a year of trade behind
drill node $D/till-client.mjs seed

drill sh -c 'psql "${DATABASE_URL%%\?*}" -X -f "$1"' sh $D/compare.sql > "$DRILL_WORK_DIR/source.txt"
drill node scripts/cafe-restore-drill.js      # same as npm run drill:restore
drill sh -c 'psql "${RESTORE_TEST_DATABASE_URL%%\?*}" -X -f "$1"' sh $D/compare.sql > "$DRILL_WORK_DIR/restored.txt"
diff "$DRILL_WORK_DIR/source.txt" "$DRILL_WORK_DIR/restored.txt" && echo IDENTICAL

drill sh $D/prove-it-can-fail.sh "$DRILL_WORK_DIR/source.txt" release-artifacts/<run folder>/proof.json
drill node $D/till-client.mjs late
DRILL_APP_DATABASE=restore drill node $D/till-client.mjs restored
# On a newly restored copy: the "make every till rebuild" step
DRILL_APP_DATABASE=restore drill node $D/till-client.mjs rebuild
```
