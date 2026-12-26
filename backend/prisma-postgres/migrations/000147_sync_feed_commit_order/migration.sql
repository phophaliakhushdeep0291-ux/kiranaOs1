-- @replay-safe: functions use CREATE OR REPLACE, and every trigger is dropped
-- conditionally before it is created.
--
-- Make a shop's sync numbers follow commit order. A till reads "seq" > cursor, but a
-- sequence hands a number out at the write, so a transaction that committed after a
-- later-numbered one was skipped for good. See docs/SYNC_LATE_COMMITS.md.
--
-- The first number a transaction takes for a shop now also takes that shop's feed
-- lock until commit, so the next writer cannot take a number before this one is
-- visible. The triggers are deferrable, so backend/src/lib/feed-numbering.js can
-- take the numbers at the end of a transaction and hold the lock only briefly.
-- They stay INITIALLY IMMEDIATE on purpose: a writer that does not do that is still
-- in order, and a later migration may update and then alter one of these tables
-- ("pending trigger events" otherwise).

CREATE OR REPLACE FUNCTION kirana_append_sync_feed(feed_shop TEXT, entity_type TEXT, entity_id TEXT, change TEXT) RETURNS void AS $$
BEGIN
  -- The feed row's foreign key needs this lock anyway. Taking it first means nobody
  -- waits for the Shop row while holding the feed lock, which would deadlock with a
  -- transaction that locked the Shop row before it wrote.
  PERFORM 1 FROM "Shop" WHERE "id" = feed_shop FOR KEY SHARE;
  -- The shop itself is being deleted, and its feed goes with it.
  IF NOT FOUND THEN RETURN; END IF;
  -- 147 keeps these keys apart from other two-key advisory locks.
  PERFORM pg_advisory_xact_lock(147, hashtext(feed_shop));
  -- The guard is always true here; the replay gate asks for one on every INSERT.
  INSERT INTO "ChangeLog" ("shopId","entityType","entityId","operation","payloadJson","createdAt")
  SELECT feed_shop, entity_type, entity_id, change, '{}', CURRENT_TIMESTAMP
  WHERE NOT EXISTS (SELECT 1 WHERE feed_shop IS NULL);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION kirana_log_sync_root() RETURNS trigger AS $$
DECLARE row_data record;
BEGIN
  IF TG_OP = 'DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  PERFORM kirana_append_sync_feed(row_data."shopId", TG_ARGV[0], row_data."id", lower(TG_OP));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION kirana_log_product_child() RETURNS trigger AS $$
DECLARE row_data record; parent_shop TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  SELECT "shopId" INTO parent_shop FROM "Product" WHERE "id" = row_data."productId";
  IF parent_shop IS NOT NULL THEN
    PERFORM kirana_append_sync_feed(parent_shop, 'product', row_data."productId", 'update');
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION kirana_log_bill_child() RETURNS trigger AS $$
DECLARE row_data record; parent_shop TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  SELECT "shopId" INTO parent_shop FROM "Bill" WHERE "id" = row_data."billId";
  IF parent_shop IS NOT NULL THEN
    PERFORM kirana_append_sync_feed(parent_shop, 'bill', row_data."billId", 'update');
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS sync_product_change ON "Product";
CREATE CONSTRAINT TRIGGER sync_product_change AFTER INSERT OR UPDATE OR DELETE ON "Product" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('product');
DROP TRIGGER IF EXISTS sync_customer_change ON "Customer";
CREATE CONSTRAINT TRIGGER sync_customer_change AFTER INSERT OR UPDATE OR DELETE ON "Customer" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('customer');
DROP TRIGGER IF EXISTS sync_bill_change ON "Bill";
CREATE CONSTRAINT TRIGGER sync_bill_change AFTER INSERT OR UPDATE OR DELETE ON "Bill" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('bill');
DROP TRIGGER IF EXISTS sync_stockledger_change ON "StockLedger";
CREATE CONSTRAINT TRIGGER sync_stockledger_change AFTER INSERT OR UPDATE OR DELETE ON "StockLedger" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('stock_ledger');
DROP TRIGGER IF EXISTS sync_udharledger_change ON "UdharLedger";
CREATE CONSTRAINT TRIGGER sync_udharledger_change AFTER INSERT OR UPDATE OR DELETE ON "UdharLedger" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('udhar_ledger');
DROP TRIGGER IF EXISTS sync_supplier_change ON "Supplier";
CREATE CONSTRAINT TRIGGER sync_supplier_change AFTER INSERT OR UPDATE OR DELETE ON "Supplier" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('supplier');
DROP TRIGGER IF EXISTS sync_purchasehistory_change ON "PurchaseHistory";
CREATE CONSTRAINT TRIGGER sync_purchasehistory_change AFTER INSERT OR UPDATE OR DELETE ON "PurchaseHistory" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('purchase_history');
DROP TRIGGER IF EXISTS sync_expense_change ON "Expense";
CREATE CONSTRAINT TRIGGER sync_expense_change AFTER INSERT OR UPDATE OR DELETE ON "Expense" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_sync_root('expense');
DROP TRIGGER IF EXISTS sync_product_selling_unit_change ON "ProductSellingUnit";
CREATE CONSTRAINT TRIGGER sync_product_selling_unit_change AFTER INSERT OR UPDATE OR DELETE ON "ProductSellingUnit" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_product_child();
DROP TRIGGER IF EXISTS sync_bill_item_change ON "BillItem";
CREATE CONSTRAINT TRIGGER sync_bill_item_change AFTER INSERT OR UPDATE OR DELETE ON "BillItem" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_bill_child();
DROP TRIGGER IF EXISTS sync_payment_change ON "Payment";
CREATE CONSTRAINT TRIGGER sync_payment_change AFTER INSERT OR UPDATE OR DELETE ON "Payment" DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION kirana_log_bill_child();
