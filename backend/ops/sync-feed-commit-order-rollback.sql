-- @replay-safe: functions use CREATE OR REPLACE, and every trigger is dropped
-- conditionally before it is created.
--
-- Undoes 000147_sync_feed_commit_order. To roll back, copy this file into a NEW
-- migration (prisma-postgres/migrations/<next number>_.../migration.sql) and deploy;
-- never edit or delete 000147. No data changes. The server code can stay as it is:
-- without deferrable triggers its two SET CONSTRAINTS statements do nothing.
--
-- This brings back the gap described in docs/SYNC_LATE_COMMITS.md.

CREATE OR REPLACE FUNCTION kirana_log_sync_root() RETURNS trigger AS $$
DECLARE row_data record;
BEGIN
  IF TG_OP = 'DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  INSERT INTO "ChangeLog" ("shopId","entityType","entityId","operation","payloadJson","createdAt")
  SELECT row_data."shopId", TG_ARGV[0], row_data."id", lower(TG_OP), '{}', CURRENT_TIMESTAMP
  WHERE NOT EXISTS (
    SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM "Shop" WHERE "id" = row_data."shopId")
  );
  RETURN row_data;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION kirana_log_product_child() RETURNS trigger AS $$
DECLARE row_data record; parent_shop TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  SELECT p."shopId" INTO parent_shop FROM "Product" p JOIN "Shop" s ON s."id" = p."shopId" WHERE p."id" = row_data."productId";
  INSERT INTO "ChangeLog" ("shopId","entityType","entityId","operation","payloadJson","createdAt")
  SELECT parent_shop,'product',row_data."productId",'update','{}',CURRENT_TIMESTAMP
  WHERE NOT EXISTS (SELECT 1 WHERE parent_shop IS NULL);
  RETURN row_data;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION kirana_log_bill_child() RETURNS trigger AS $$
DECLARE row_data record; parent_shop TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  SELECT b."shopId" INTO parent_shop FROM "Bill" b JOIN "Shop" s ON s."id" = b."shopId" WHERE b."id" = row_data."billId";
  INSERT INTO "ChangeLog" ("shopId","entityType","entityId","operation","payloadJson","createdAt")
  SELECT parent_shop,'bill',row_data."billId",'update','{}',CURRENT_TIMESTAMP
  WHERE NOT EXISTS (SELECT 1 WHERE parent_shop IS NULL);
  RETURN row_data;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS sync_product_change ON "Product";
CREATE TRIGGER sync_product_change AFTER INSERT OR UPDATE OR DELETE ON "Product" FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('product');
DROP TRIGGER IF EXISTS sync_customer_change ON "Customer";
CREATE TRIGGER sync_customer_change AFTER INSERT OR UPDATE OR DELETE ON "Customer" FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('customer');
DROP TRIGGER IF EXISTS sync_bill_change ON "Bill";
CREATE TRIGGER sync_bill_change AFTER INSERT OR UPDATE OR DELETE ON "Bill" FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('bill');
DROP TRIGGER IF EXISTS sync_stockledger_change ON "StockLedger";
CREATE TRIGGER sync_stockledger_change AFTER INSERT OR UPDATE OR DELETE ON "StockLedger" FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('stock_ledger');
DROP TRIGGER IF EXISTS sync_udharledger_change ON "UdharLedger";
CREATE TRIGGER sync_udharledger_change AFTER INSERT OR UPDATE OR DELETE ON "UdharLedger" FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('udhar_ledger');
DROP TRIGGER IF EXISTS sync_supplier_change ON "Supplier";
CREATE TRIGGER sync_supplier_change AFTER INSERT OR UPDATE OR DELETE ON "Supplier" FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('supplier');
DROP TRIGGER IF EXISTS sync_purchasehistory_change ON "PurchaseHistory";
CREATE TRIGGER sync_purchasehistory_change AFTER INSERT OR UPDATE OR DELETE ON "PurchaseHistory" FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('purchase_history');
DROP TRIGGER IF EXISTS sync_expense_change ON "Expense";
CREATE TRIGGER sync_expense_change AFTER INSERT OR UPDATE OR DELETE ON "Expense" FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('expense');
DROP TRIGGER IF EXISTS sync_product_selling_unit_change ON "ProductSellingUnit";
CREATE TRIGGER sync_product_selling_unit_change AFTER INSERT OR UPDATE OR DELETE ON "ProductSellingUnit" FOR EACH ROW EXECUTE FUNCTION kirana_log_product_child();
DROP TRIGGER IF EXISTS sync_bill_item_change ON "BillItem";
CREATE TRIGGER sync_bill_item_change AFTER INSERT OR UPDATE OR DELETE ON "BillItem" FOR EACH ROW EXECUTE FUNCTION kirana_log_bill_child();
DROP TRIGGER IF EXISTS sync_payment_change ON "Payment";
CREATE TRIGGER sync_payment_change AFTER INSERT OR UPDATE OR DELETE ON "Payment" FOR EACH ROW EXECUTE FUNCTION kirana_log_bill_child();

DROP FUNCTION IF EXISTS kirana_append_sync_feed(TEXT, TEXT, TEXT, TEXT);
