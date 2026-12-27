# Restore runbook — bringing a shop's data back

**Read this whole page before typing anything.** A restore replaces a shop's business
data. It is atomic and it takes a recovery backup first, so it is recoverable — but it
also signs every till in the shop out, and a shopkeeper who is not told that will think
the app has broken during trade.

This procedure covers one shop's business data, including bills, payments, stock,
customer credit and audit records. Check the verified preview for the table counts.
For recovery of a whole PostgreSQL database, see `scripts/disaster-recovery-proof.js`.

---

## 0. Before you start

| Check | How |
|---|---|
| Owner approval | Have the owner enter the PIN privately. Keep PINs and tokens out of notes and logs. |
| You know which shop | You need its `shopId`. Restoring the wrong tenant is refused, but check anyway. |
| `BACKUP_ENCRYPTION_KEY` is the same key the backup was written with | A rotated key makes every older artifact undecryptable. |
| All counters are paused | Stop new sales on every device and tab. Confirm each has synced and has no pending changes, failures or conflicts. |
| Local queue verified | The approval screen rechecks this device only. A disconnected till may still have unsent bills. Wait for it to reconnect and verify it before proceeding. |

Artifacts expire after `BACKUP_RETENTION_DAYS` (default 30). An expired artifact's object
is deleted; its metadata row survives, so a listing showing the backup does **not** prove
the data is still there. Check `expires_at`.

---

## 1. Find the artifact

```bash
curl -s -H "authorization: Bearer $TOKEN" -H "x-owner-pin: $PIN" \
  "$API/api/jobs/backups?limit=25"
```

Expect a list, newest first. You want one with `"status": "completed"`, a non-null
`checksum_sha256`, and an `expires_at` in the future. Note its `id`.

## 2. Dry-run it first — this changes nothing

```bash
curl -s -X POST -H "authorization: Bearer $TOKEN" -H "x-owner-pin: $PIN" \
  "$API/api/jobs/backups/<ARTIFACT_ID>/restore-preview"
```

This verifies the checksum, decrypts, and validates tenant, schema version and table
completeness **without writing**. Expect per-table record counts. If this fails, stop —
the restore would fail the same way, and the failure codes tell you which:

| Code | Meaning | What to do |
|---|---|---|
| `BACKUP_CHECKSUM_MISMATCH` | Stored bytes no longer match the recorded hash | Artifact is damaged. Use an older one. |
| `BACKUP_DECRYPTION_FAILED` | Wrong key, or tampered envelope | Check `BACKUP_ENCRYPTION_KEY`. |
| `BACKUP_SCHEMA_INCOMPATIBLE` | Written by a different schema version | Needs an engineer; do not force it. |
| `BACKUP_TENANT_MISMATCH` | Artifact belongs to another shop | You have the wrong id. |
| `BACKUP_TABLES_INCOMPLETE` | Snapshot is missing tables | Use an older artifact; raise a bug. |

## 3. Tell the shopkeeper, then restore

Say this before you run it, not after:

> "I'm putting your data back from the backup of *<date/time of the artifact>*. It takes
> about a minute. While it runs, billing will not work. Afterwards every phone and
> counter machine will ask you to sign in once — that is normal, it is how each device
> picks up the restored data. Anything billed **after** *<that date/time>* will not be
> there. We'll check those sales against your receipts and payment records together."

Before starting, preserve any unsynced receipts on each counter. A shop restore
rewinds local business history. It cannot reverse a bank transfer or card charge.
Never charge a customer again solely because the restored bill list omits a sale.

```bash
curl -s -X POST -H "authorization: Bearer $TOKEN" -H "x-owner-pin: $PIN" \
  -H "content-type: application/json" \
  -d '{"confirmation":"RESTORE <LAST 6 CHARS OF ARTIFACT ID>"}' \
  "$API/api/jobs/backups/<ARTIFACT_ID>/restore"
```

The confirmation string is literally `RESTORE ` followed by the last six characters of the
artifact id. It exists so this cannot be run by pasting a command without reading it.

Record the response fields `restoredRecords`, `restoredTables`, `artifact_id`,
`newCaptureHolds` and `recovery_backup.id`. Keep the recovery ID for rollback.

If `newCaptureHolds` is positive, the restore protected previously used payment
references from reuse. Check the shop's `SHOP_BACKUP_RETAIL_CAPTURE_HELD` audit
entries. Match each payment intent ID to the bill in the recovery backup and
the payment provider's settlement record. Keep the reference blocked while you
reconcile. A zero count means no **new** holds were created. Existing holds
survive further restores. Check post-backup transactions even when the count is zero.

## 4. How long it takes

Declared tenant-logical target for a small shop (up to roughly 2,000 records): **RTO <=
60 seconds**. The 2026-08-08 local drill restored 1,781 records across 77 tables in
0.616 seconds; use the 60-second target, not that workstation result, for operations.
The transaction's 180-second timeout is an abort ceiling, not the target.

The corresponding production **RPO target is <=24 hours**, but this endpoint currently
creates owner-requested artifacts on demand. Meeting that RPO therefore depends on the
required automated daily platform/PostgreSQL backup policy. Until a managed-provider
backup and restore-test run is recorded, the RPO is a release-gate requirement rather
than a proven property.

| Shop size | Restore |
|---|---|
| A year of a small kirana (1,781 records, local SQLite drill) | 0.616 seconds observed; <=60 seconds target |
| Large shop, several years | Under a minute |

The transaction is allowed up to 15s to acquire and 180s to run before it aborts. If it
aborts, **nothing was written** — the whole restore is one serializable transaction. The
maintenance lock is released either way.

If a second restore is attempted while one is running you get `423
SHOP_MAINTENANCE_LOCKED`. Wait; do not retry in a loop.

## 5. Every device must sign in again

The restore increments the shop's `dataEpoch`. Any device still holding the old epoch is
refused with `409 DEVICE_REBOOTSTRAP_REQUIRED` — including on `POST /api/sync/push`.

**This is deliberate and it is the safety property.** A till that was offline with unsent
bills cannot push them into the restored shop, because doing so would re-create records
the restore has just rebuilt and duplicate a day of trade. The device must sign in, pull
the verified cloud state, and start from there.

Tell the shopkeeper to sign in again on each machine after verifying that all
local work was accounted for. If a till was missed, pause. Preserve the full
receipt details and payment references before clearing its local data.
Unsent local work does not merge automatically.

## 6. Verify before you walk away

Ask the owner to compare these figures with independent records from the backup date.

1. Today's (or the backup day's) total sales.
2. Two or three customers' udhar balances.
3. Stock on one fast-moving item.

Then confirm the restore is in the audit trail:

```bash
curl -s -H "authorization: Bearer $TOKEN" \
  "$API/api/audit-logs?action=SHOP_BACKUP_RESTORED&limit=5"
```

Exactly one new row for this artifact, with the operator's user id and device. Earlier
backup/restore control rows must still be present after a rollback.

For a newly built installation with only an old backup, the local payment history
may end at the backup time. Check provider settlements and receipts from that
point forward before resuming billing.

## 7. If it went wrong

Restore the `recovery_backup` id from step 3 — same procedure, from step 2. That returns
the shop to the state it was in before you started.

If the restore itself failed, the shop was never modified; investigate with the error code
from the table in step 2 before trying a different artifact.

**Escalate** — do not improvise — if you see any of:

- `BACKUP_SCHEMA_INCOMPATIBLE`, `BACKUP_TABLES_INCOMPLETE` or `BACKUP_PAYMENT_HISTORY_INVALID`
- the restore succeeded but the owner's numbers in step 6 are wrong
- devices still refusing after a fresh sign-in

Escalation path: on-call backend engineer → the repository owner. Include the `shopId`,
the artifact id, the `requestId` from the failing response, and the audit rows around the
attempt.

---

## Proving this still works

Run the following only in an isolated test checkout with a dedicated disposable
database. The drill resets the database, seeds a year of synthetic trade, creates
a backup, deletes the test shop's restorable rows and rebuilds them. It checks
amounts in paise, stock quantities and payment links to individual bills.

```bash
cd backend && npm run backup:drill
```

Expect `✔ BACKUP DRILL PASSED — 0 paise and 0 unit variance` and exit 0.

And prove the drill itself can fail, so a green result means something:

```bash
cd backend && npm run backup:drill:verify
```

The clean run must pass. The next three runs must each detect their injected
difference — one extra paise, one extra stock unit, and two payments linked to
the wrong bills even though all tender totals still match.
