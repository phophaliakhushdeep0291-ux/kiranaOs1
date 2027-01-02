-- @replay-safe: additive column guarded by IF NOT EXISTS.
-- Keep historical lines unknown. Only new returns record the disposition of each line.
ALTER TABLE "BillItem" ADD COLUMN IF NOT EXISTS "returnDamaged" BOOLEAN;
