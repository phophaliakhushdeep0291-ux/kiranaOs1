-- @replay-safe: index changes only, with existence guards.
-- Match the legacy duplicate check's most recent 100 synced CREATE_BILL events.
-- The status/createdAt index remains in use for queue processing and cleanup.
CREATE INDEX IF NOT EXISTS "OfflineSyncEvent_shopId_type_status_updatedAt_idx"
    ON "OfflineSyncEvent"("shopId", "type", "status", "updatedAt" DESC);
