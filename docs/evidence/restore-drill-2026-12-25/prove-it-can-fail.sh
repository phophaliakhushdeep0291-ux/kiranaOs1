#!/bin/sh
# Proves the comparison can fail. Makes one small change at a time to the RESTORED copy,
# requires compare.sql to report it, undoes it, and requires the copies to match again.
# Also reports whether the existing row-content check notices the same change.
# Usage (from backend/): drill-env.sh sh prove-it-can-fail.sh <source-facts.txt> <proof.json>
set -eu
here="$(dirname "$0")"; source_facts="$1"; proof="$2"; failed=0
restore="${RESTORE_TEST_DATABASE_URL%%\?*}"
sql() { psql "$restore" -X --no-password -q -v ON_ERROR_STOP=1 -c "$1"; }
facts() { psql "$restore" -X --no-password -f "$here/compare.sql" > "$DRILL_WORK_DIR/drifted.txt"; }
content_check() {
  node --input-type=module -e '
    import fs from "node:fs";
    import { openPostgresSnapshot, compareRestoreManifests } from "./scripts/restore-fidelity.js";
    const { sourceManifest } = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const copy = await openPostgresSnapshot(process.env.RESTORE_TEST_DATABASE_URL);
    await copy.close();
    try { compareRestoreManifests(sourceManifest, copy.manifest); console.log("no difference seen"); }
    catch (error) { console.log(`${error.code} ${error.details.tables.join(",")}`); }' "$proof"
}
try_change() { # label, change, undo
  sql "$2"; facts
  if diff "$source_facts" "$DRILL_WORK_DIR/drifted.txt" > "$DRILL_WORK_DIR/drift.diff"; then echo "FAIL $1: not detected"; failed=1
  else echo "DETECTED $1"; sed 's/^/    /' "$DRILL_WORK_DIR/drift.diff"; fi
  echo "    existing row-content check: $(content_check)"
  sql "$3"; facts
  diff -q "$source_facts" "$DRILL_WORK_DIR/drifted.txt" > /dev/null || { echo "FAIL $1: undo did not restore a match"; failed=1; }
}
psql "$restore" -X --no-password -qAt -c "SELECT 'comparing against database ' || current_database()"
# Triggers are paused only so the change is exactly one paise, not one paise plus a feed row.
quiet() { echo "BEGIN; ALTER TABLE \"Customer\" DISABLE TRIGGER USER; $1; ALTER TABLE \"Customer\" ENABLE TRIGGER USER; COMMIT;"; }
one="\"udharAmountPaise\" = \"udharAmountPaise\""
try_change "one paise added to one customer's due" \
  "$(quiet "UPDATE \"Customer\" SET $one + 1 WHERE name = 'Drill Customer'")" "$(quiet "UPDATE \"Customer\" SET $one - 1 WHERE name = 'Drill Customer'")"
try_change "one sync trigger disabled" \
  'ALTER TABLE "Bill" DISABLE TRIGGER sync_bill_change' 'ALTER TABLE "Bill" ENABLE TRIGGER sync_bill_change'
try_change "sync sequence moved back by one" \
  "DO \$\$ BEGIN PERFORM setval('\"ChangeLog_seq_seq\"', (SELECT last_value - 1 FROM \"ChangeLog_seq_seq\")); END \$\$" \
  "DO \$\$ BEGIN PERFORM setval('\"ChangeLog_seq_seq\"', (SELECT last_value + 1 FROM \"ChangeLog_seq_seq\")); END \$\$"
[ "$failed" = 0 ] && echo "PASSED: every change was detected and every undo matched the source again"
exit "$failed"
