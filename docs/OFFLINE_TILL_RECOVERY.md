# Recovering a till after a device failure

A server restore can recover transactions that reached the server. A sale that
only existed on a broken till requires a surviving copy of its browser data or
a local backup made after that sale. An older backup cannot fill that gap.

## Before a device fails

1. At the end of a shift, open **Sync status** at `/sync-status`. Record any
   pending, failed or conflicting changes. Keep the till available until they
   are resolved or backed up.
2. Open **Recovery mode** at `/recovery-mode`. Under **Encrypted local
   emergency backup**, enter a passphrase and select **Export local backup**.
3. Store the downloaded `.kalb` file on a separate, access-controlled device
   or storage service. Keep the passphrase separately. Label files by shop,
   counter and time. Repeat after further offline trading.
4. Use **Decrypt and preview** to check that the file opens and its time and
   queue count match the intended backup. Stop there when checking a file.

## Recover one counter

1. Stop trading on the affected counter. Preserve the old device and the
   original file. Avoid clearing browser storage or reinstalling the app.
2. If all transactions synced, sign into the matching shop on the replacement
   till and check the cloud copy first. Use local restore for missing local work.
3. For local recovery, use a fresh browser profile. Sign in to the same shop
   and activate the replacement device online. The backup excludes the original
   device licence. Pause any other tabs running this till.
4. Preview the latest file for this counter. Check the shop, time, row counts
   and pending operations. Replacement overwrites the current shop's local
   rows. If there is existing data, export it separately before considering
   replacement. Unresolved sync operations block replacement, even after
   confirmation. Resolve them or switch to an empty profile.
5. Type `RESTORE LOCAL BACKUP` and select **Restore reviewed local backup**.
   If a collision stops the restore, keep both copies and investigate. Do not
   delete rows to force a restore.
6. After reload, reconnect and check **Sync status**. Interrupted uploads
   return to pending with their original transaction keys. Do not re-enter
   a bill manually while its upload is pending.
7. Compare receipt numbers and amounts with the closing report, count stock,
   and check payments and customer balances. Record any discrepancy before
   reopening the till. Keep the old counter out of service until reconciled.

A local restore replaces one shop's local data on one browser profile. It
does not combine multiple backup files. For platform-wide loss, follow
[the database recovery procedure](../backend/docs/DISASTER_RECOVERY.md).

## Repeat the checks in a test environment

From `frontend`, run the following against disposable browser storage.

```sh
npm test -- src/tests/local-backup-recovery-drill.test.ts src/tests/local-backup-restore-transaction.test.ts src/tests/local-encrypted-backup.test.ts
```

The tests cover an interrupted sale on a replacement till, a sale during
export, an operation queued after preview, collisions with another shop's
keys, and rollback after a write failure.

For a lost acknowledgement drill, use two isolated browser profiles and a
synthetic shop. Start with 20.5 units, sell 3 for ₹240.75, collect ₹100.25 and
leave ₹140.50 on credit. Export while the sale is pending. Let the original
upload reach the test server, then close that profile. Restore the saved file
on the second profile and submit the original queued event. Expect one bill,
17.5 units, ₹140.50 outstanding and one duplicate acknowledgement. Verify the
server values before resuming any simulated sales.
