-- Keep historical lines unknown. Only new returns record the disposition of each line.
ALTER TABLE "BillItem" ADD COLUMN "returnDamaged" BOOLEAN;
