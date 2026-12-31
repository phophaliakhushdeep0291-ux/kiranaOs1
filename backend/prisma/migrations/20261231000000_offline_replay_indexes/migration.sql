-- @replay-safe: index changes only, with existence guards.
-- Match the legacy duplicate check's most recent 100 synced CREATE_BILL events.
-- The status/createdAt index remains in use for queue processing and cleanup.
CREATE INDEX IF NOT EXISTS "OfflineSyncEvent_shopId_type_status_updatedAt_idx"
    ON "OfflineSyncEvent"("shopId", "type", "status", "updatedAt" DESC);

-- SQLite otherwise chooses the shop-wide createdAt index to avoid sorting.
-- Keep the original per-bill prefix for cancellation and assurance queries.
CREATE INDEX IF NOT EXISTS "StockLedger_shopId_billId_action_createdAt_idx"
    ON "StockLedger"("shopId", "billId", "action", "createdAt");
DROP INDEX IF EXISTS "StockLedger_shopId_billId_action_idx";
