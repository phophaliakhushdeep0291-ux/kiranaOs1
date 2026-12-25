#!/bin/sh
# Runs one command for the local restore drill with an EMPTY inherited environment.
# Usage (from backend/):  sh ../docs/evidence/restore-drill-2026-12-25/drill-env.sh <command> [args...]
#
# Every setting the backup and restore tools read is named here, so nothing can fall
# back to a real DATABASE_URL, Redis or bucket. The password stays in
# ~/.artha-test-postgres/test.env; it is never printed or stored in the repository.
set -eu
[ ! -e .env ] || { echo "refusing to run: backend/.env exists and dotenv would load it" >&2; exit 1; }
. "$HOME/.artha-test-postgres/test.env"
base="${POSTGRES_TEST_DATABASE_URL%/*}"
case "$base" in *@127.0.0.1:55439) ;; *) echo "refusing to run: not the local test server" >&2; exit 1 ;; esac
source_url="$base/artha_test_21_source?schema=public"
restore_url="$base/artha_test_21_restore?schema=public"
app_url="$source_url"
[ "${DRILL_APP_DATABASE:-source}" = "restore" ] && app_url="$restore_url"
# The JWT, licence and backup keys below are throwaway values for this drill only.
pg_bin="/Applications/Postgres.app/Contents/Versions/18/bin"
exec env -i \
  HOME="$HOME" PATH="$pg_bin:$PATH" TMPDIR="${TMPDIR:-/tmp}" LANG=en_US.UTF-8 \
  PG_BIN_DIR="$pg_bin" \
  DATABASE_URL="$app_url" DIRECT_DATABASE_URL="$app_url" \
  TEST_DATABASE_URL="$app_url" POSTGRES_TEST_DATABASE_URL="$app_url" \
  RESTORE_TEST_DATABASE_URL="$restore_url" ALLOW_RESTORE_TEST_DB=true \
  ALLOW_POSTGRES_TEST_DB=true REQUIRE_POSTGRES_TEST_DB=true FORCE_DB_TESTS=true \
  NODE_ENV=test LOG_LEVEL=error PRISMA_CLIENT_VARIANT=integration \
  JWT_SECRET=local-drill-only-jwt-secret-000000000000 \
  LICENSE_SIGNING_SECRET=local-drill-only-license-secret-0000 ENABLE_DEVICE_LICENSE_SIGNING=true \
  BACKUP_ENCRYPTION_KEY=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc= \
  QUEUES_ENABLED=false REDIS_URL= EVENT_BUS_PROVIDER=none \
  STORAGE_PROVIDER=local STORAGE_BUCKET= STORAGE_ENDPOINT= STORAGE_ACCESS_KEY_ID= STORAGE_SECRET_ACCESS_KEY= \
  DATABASE_BACKUP_ENABLED=false BACKUP_REQUIRE_OFFSITE=false DATABASE_BACKUP_DISCARD_LOCAL=false \
  BACKUP_DIR="${DRILL_WORK_DIR:?set DRILL_WORK_DIR to a scratch folder}/backups" BACKUP_DRY_RUN=false \
  DR_KEEP_BACKUP=true ALLOW_MONEY_PAISE_BACKFILL=false \
  EMAIL_PROVIDER=disabled ERROR_TRACKING_ENABLED=false AUDIT_AI_PROVIDER=disabled WHATSAPP_PROVIDER=disabled \
  PORT="${PORT:-3921}" DRILL_WORK_DIR="$DRILL_WORK_DIR" \
  "$@"
