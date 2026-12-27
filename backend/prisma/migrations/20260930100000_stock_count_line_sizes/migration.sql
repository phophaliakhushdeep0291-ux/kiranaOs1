ALTER TABLE "StockCountLine" ADD COLUMN "sellingUnitCode" TEXT NOT NULL DEFAULT '';
ALTER TABLE "StockCountLine" ADD COLUMN "sellingUnitId" TEXT;
ALTER TABLE "StockCountLine" ADD COLUMN "sellingUnitName" TEXT;
ALTER TABLE "StockCountLine" ADD COLUMN "sellingUnitConversion" DOUBLE PRECISION;
ALTER TABLE "StockCountLine" ADD COLUMN "expectedUnitQty" DOUBLE PRECISION;
ALTER TABLE "StockCountLine" ADD COLUMN "countedUnitQty" DOUBLE PRECISION;

-- Every existing line has the empty code, so this is the old rule for all of them.
CREATE UNIQUE INDEX "StockCountLine_sessionId_productId_sellingUnitCode_key" ON "StockCountLine"("sessionId", "productId", "sellingUnitCode");
DROP INDEX "StockCountLine_sessionId_productId_key";
