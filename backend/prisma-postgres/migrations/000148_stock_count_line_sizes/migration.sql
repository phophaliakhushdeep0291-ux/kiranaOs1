-- @replay-safe: every column and index is added only if missing, and the old index is
-- dropped only if it is still there.
--
-- A stock count can hold one line per size of a product that counts each size apart.
-- Every existing line has the empty code, so the new unique index is the old rule for
-- all of them, and it exists before the old one goes.
ALTER TABLE "StockCountLine"
  ADD COLUMN IF NOT EXISTS "sellingUnitCode" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "sellingUnitId" TEXT,
  ADD COLUMN IF NOT EXISTS "sellingUnitName" TEXT,
  ADD COLUMN IF NOT EXISTS "sellingUnitConversion" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "expectedUnitQty" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "countedUnitQty" DOUBLE PRECISION;

CREATE UNIQUE INDEX IF NOT EXISTS "StockCountLine_sessionId_productId_sellingUnitCode_key"
  ON "StockCountLine"("sessionId", "productId", "sellingUnitCode");
DROP INDEX IF EXISTS "StockCountLine_sessionId_productId_key";
