-- Read-only facts about one KiranaOS database, one "key | value" per line.
-- Run it against the source and the restored copy, then diff the two outputs:
-- identical output means every figure below matches exactly. Money is integer paise.
-- Covers what disaster-recovery-proof.js says it does not: triggers, functions,
-- indexes, constraints, column definitions and sequence state.
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\pset fieldsep ' | '
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL timezone = 'UTC';

-- Row counts, every public table
SELECT 'rows.' || table_name,
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1]::text
FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1;

-- Stock: on hand per product, and the last ledger balance beside it
SELECT 'stock.' || p."shopId" || '.' || p.name, p."stockBaseQty"::text
FROM "Product" p ORDER BY 1;
SELECT 'stock_ledger_net.' || "shopId", sum("changeBaseQty")::numeric::text FROM "StockLedger" GROUP BY "shopId" ORDER BY 1;

-- Sales, paid and due
SELECT 'bills.' || "shopId" || '.' || status, format('count=%s total=%s paid=%s due=%s', count(*), sum("grandTotalPaise"), sum("paidAmountPaise"), sum("creditAmountPaise"))
FROM "Bill" GROUP BY "shopId", status ORDER BY 1;
SELECT 'payments.' || "shopId" || '.' || mode, sum("amountPaise")::text FROM "Payment" GROUP BY "shopId", mode ORDER BY 1;
SELECT 'customer_due.' || "shopId" || '.' || name, "udharAmountPaise"::text FROM "Customer" ORDER BY 1;
SELECT 'supplier.' || "shopId" || '.' || coalesce("supplierName", '-'), format('billed=%s paid=%s due=%s', sum("billAmountPaise"), sum("purchasePaidAmountPaise"), sum("purchaseDueAmountPaise"))
FROM "PurchaseHistory" GROUP BY "shopId", "supplierName" ORDER BY 1;

-- Trial balance: every account, then the totals, which must net to zero
SELECT 'trial_balance.' || a."shopId" || '.' || a.code, format('debit=%s credit=%s', coalesce(sum(l."debitPaise"), 0), coalesce(sum(l."creditPaise"), 0))
FROM "ChartOfAccount" a LEFT JOIN ("JournalLine" l JOIN "JournalEntry" j ON j.id = l."journalEntryId" AND j.status = 'posted') ON l."accountId" = a.id
GROUP BY a."shopId", a.code ORDER BY 1;
SELECT 'trial_balance_total.' || l."shopId", format('debit=%s credit=%s difference=%s', sum(l."debitPaise"), sum(l."creditPaise"), sum(l."debitPaise") - sum(l."creditPaise"))
FROM "JournalLine" l JOIN "JournalEntry" j ON j.id = l."journalEntryId" WHERE j.status = 'posted' GROUP BY l."shopId" ORDER BY 1;

-- Sync triggers: definition, enabled state and function body
SELECT 'trigger.' || c.relname || '.' || t.tgname, format('enabled=%s def=%s', t.tgenabled, md5(pg_get_triggerdef(t.oid)))
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE NOT t.tgisinternal AND n.nspname = 'public' ORDER BY 1;
SELECT 'function.' || p.proname, md5(pg_get_functiondef(p.oid)) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' ORDER BY 1;

-- Sequence and cursor continuity
SELECT 'sequence.ChangeLog_seq', format('last_value=%s is_called=%s', last_value, is_called) FROM "ChangeLog_seq_seq";
SELECT 'change_feed.' || "shopId", format('rows=%s max_seq=%s', count(*), max(seq)) FROM "ChangeLog" GROUP BY "shopId" ORDER BY 1;
SELECT 'device_cursor.' || "shopId" || '.' || "deviceId", format('applied=%s status=%s epoch=%s', "lastAppliedServerSeq", status, "dataEpoch") FROM "Device" ORDER BY 1;
SELECT 'shop_epoch.' || id, "dataEpoch"::text FROM "Shop" ORDER BY 1;
SELECT 'bill_counter.' || "shopId", format('bill=%s estimate=%s return=%s', "lastNumber", "estimateLastNumber", "returnLastNumber") FROM "BillCounter" ORDER BY 1;
SELECT 'sync_event.' || "shopId" || '.' || "eventId", format('type=%s status=%s attempts=%s result=%s', type, status, attempts, md5(coalesce("resultJson", ''))) FROM "OfflineSyncEvent" ORDER BY 1;

-- Schema objects a row comparison cannot see
SELECT 'indexes', format('count=%s md5=%s', count(*), md5(string_agg(indexdef, E'\n' ORDER BY indexname))) FROM pg_indexes WHERE schemaname = 'public';
SELECT 'constraints', format('count=%s md5=%s', count(*), md5(string_agg(c.conrelid::regclass::text || ' ' || c.conname || ' ' || pg_get_constraintdef(c.oid), E'\n' ORDER BY c.conrelid::regclass::text COLLATE "C", c.conname COLLATE "C")))
FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public';
SELECT 'columns', format('count=%s md5=%s', count(*), md5(string_agg(concat_ws(' ', table_name, column_name, data_type, is_nullable, column_default), E'\n' ORDER BY table_name COLLATE "C", column_name COLLATE "C")))
FROM information_schema.columns WHERE table_schema = 'public';
SELECT 'migrations', format('count=%s unfinished=%s last=%s', count(*), count(*) FILTER (WHERE finished_at IS NULL), max(migration_name)) FROM "_prisma_migrations";

-- Recovery point: the newest business and sync rows this copy holds
SELECT 'newest.Bill', max("createdAt")::text FROM "Bill";
SELECT 'newest.ChangeLog', format('seq=%s', max(seq)) FROM "ChangeLog";
ROLLBACK;
