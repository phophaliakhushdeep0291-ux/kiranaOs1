import { describe, expect, it } from "vitest";
import {
  dedupeBillsForDisplay,
  isLikelySyncedCopyOfPendingBill,
  isMergedBillTwin,
} from "@/features/core/sync/bill-reconciliation";

describe("offline bill sync deduplication", () => {
  it.each([
    ["payment split", { paidAmount: 50, creditAmount: 50 }],
    ["mobile", { customerMobile: "2222222222" }],
    ["store", { store_id: "other" }],
    ["tenant", { tenant_id: "other" }],
  ] as const)("keeps a distinct legacy sale when the basket matches but the %s differs", (_, difference) => {
    const sale = {
      customerName: "Walk-in", customerMobile: "1111111111",
      createdAt: "2026-12-25T10:00:00Z", tenant_id: "shop", store_id: "main",
      grandTotal: 100, paidAmount: 100, creditAmount: 0,
      items: [{ productId: "tea", quantity: 2, rate: 50 }],
    };
    const pending = { ...sale, id: "bill_local_tea", sync_status: "pending_sync" };
    const synced = { ...sale, id: "server_tea", sync_status: "synced", ...difference };

    expect(isLikelySyncedCopyOfPendingBill(pending, synced)).toBe(false);
    expect(dedupeBillsForDisplay([pending, synced])).toHaveLength(2);
    expect(dedupeBillsForDisplay([pending, { ...sale, id: "server_echo", sync_status: "synced" }]))
      .toMatchObject([{ id: "server_echo" }]);
  });

  it("checks all matching baskets and still recognises an echo with missing items", () => {
    const sale = {
      customerName: "Walk-in", createdAt: "2026-12-25T10:00:00Z", grandTotal: 100,
      paidAmount: 100, creditAmount: 0,
    };
    const items = [{ productId: "tea", quantity: 2, rate: 50 }];
    const pending = { ...sale, items, id: "bill_local_tea", sync_status: "pending_sync" };
    const echo = { ...sale, id: "server_echo", sync_status: "synced" };
    const other = { ...echo, items, id: "server_credit", paidAmount: 0, creditAmount: 100 };
    for (const copy of [echo, { ...echo, items }]) {
      const rows = dedupeBillsForDisplay([other, pending, copy]);
      expect(rows.map((row) => row.id).sort()).toEqual(["server_credit", "server_echo"]);
    }
  });

  it.each([true, false])("keeps equal amounts in different currencies distinct (items: %s)", (withItems) => {
    const sale = {
      customerName: "Walk-in",
      grandTotal: 105,
      paidAmount: 105,
      createdAt: "2026-10-05T10:00:00.000Z",
      ...(withItems ? { items: [{ productId: "product-1", quantity: 1, rate: 105 }] } : {}),
    };
    const pending = { ...sale, id: "bill_local_inr", billNo: "PENDING-INR", sync_status: "pending_sync" };
    const synced = { ...sale, id: "server_aed", billNo: "AE-001", currencyCode: "AED", sync_status: "synced" };
    expect(isLikelySyncedCopyOfPendingBill(pending, synced)).toBe(false);
    expect(dedupeBillsForDisplay([pending, synced])).toHaveLength(2);
    // A legacy row still reconciles with its explicit INR server snapshot.
    const rupeeEcho = { ...synced, currencyCode: "INR" };
    expect(isLikelySyncedCopyOfPendingBill(pending, rupeeEcho)).toBe(true);
    expect(dedupeBillsForDisplay([pending, rupeeEcho])).toHaveLength(1);
  });

  it("prefers the synced server bill over its pending offline copy", () => {
    const pending = {
      id: "bill_local_1",
      billNo: "PENDING-ABC123",
      customerName: "Khushdeep phophalia",
      grandTotal: 4500,
      paidAmount: 4500,
      creditAmount: 0,
      createdAt: "2026-06-07T02:20:41.000Z",
      sync_status: "pending_sync",
      status: "pending_sync",
      tenant_id: "shop",
      store_id: "main",
    };
    const synced = {
      id: "server_bill_1",
      billNo: "KOS-2026-000004",
      customerName: "Khushdeep phophalia",
      grandTotal: 4500,
      paidAmount: 4500,
      creditAmount: 0,
      createdAt: "2026-06-07T02:20:41.000Z",
      sync_status: "synced",
      tenant_id: "shop",
      store_id: "main",
    };

    expect(isLikelySyncedCopyOfPendingBill(pending, synced)).toBe(true);
    const rows = dedupeBillsForDisplay([pending, synced]) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe("server_bill_1");
  });

  it("keeps two normal synced bills that only share amount and customer", () => {
    const one = {
      id: "server_bill_1",
      billNo: "KOS-2026-000010",
      customerName: "Walk-in",
      grandTotal: 100,
      paidAmount: 100,
      creditAmount: 0,
      createdAt: "2026-06-07T02:20:41.000Z",
      sync_status: "synced",
    };
    const two = {
      id: "server_bill_2",
      billNo: "KOS-2026-000011",
      customerName: "Walk-in",
      grandTotal: 100,
      paidAmount: 100,
      creditAmount: 0,
      createdAt: "2026-06-07T02:20:41.000Z",
      sync_status: "synced",
    };

    const rows = dedupeBillsForDisplay([one, two]) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
  });

  it("dedupes a pending offline bill when server copy drops mobile but keeps same customer name and amount", () => {
    const pending = {
      id: "bill_local_270",
      billNo: "PENDING-C4C09E",
      customerName: "Khushdeep phophalia",
      customerMobile: "9571738238",
      grandTotal: 270,
      paidAmount: 270,
      creditAmount: 0,
      createdAt: "2026-06-07T02:45:59.000Z",
      sync_status: "pending_sync",
      status: "completed",
    };
    const synced = {
      id: "server_bill_270",
      billNo: "KOS-2026-000005",
      customerName: "Khushdeep phophalia",
      grandTotal: 270,
      paidAmount: 270,
      creditAmount: 0,
      createdAt: "2026-06-07T03:31:32.000Z",
      sync_status: "synced",
    };

    expect(isLikelySyncedCopyOfPendingBill(pending, synced)).toBe(true);
    const rows = dedupeBillsForDisplay([pending, synced]) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe("server_bill_270");
  });

  it("dedupes every failed local bill when multiple older retries later receive server echoes", () => {
    const rows = dedupeBillsForDisplay([
      {
        id: "bill_local_first",
        billNo: "PENDING-FIRST",
        customerName: "Khushdeep",
        grandTotal: 450,
        paidAmount: 450,
        creditAmount: 0,
        createdAt: "2026-06-07T09:00:00.000Z",
        sync_status: "failed",
        status: "pending_sync",
      },
      {
        id: "bill_local_second",
        billNo: "PENDING-SECOND",
        customerName: "Khushdeep",
        grandTotal: 900,
        paidAmount: 900,
        creditAmount: 0,
        createdAt: "2026-06-07T09:02:00.000Z",
        sync_status: "failed",
        status: "pending_sync",
      },
      {
        id: "server_bill_first",
        billNo: "KOS-2026-000101",
        customerName: "Khushdeep",
        grandTotal: 450,
        paidAmount: 450,
        creditAmount: 0,
        createdAt: "2026-06-07T09:44:00.000Z",
        sync_status: "synced",
      },
      {
        id: "server_bill_second",
        billNo: "KOS-2026-000102",
        customerName: "Khushdeep",
        grandTotal: 900,
        paidAmount: 900,
        creditAmount: 0,
        createdAt: "2026-06-07T09:46:00.000Z",
        sync_status: "synced",
      },
    ]) as Array<Record<string, unknown>>;

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.id).sort()).toEqual(["server_bill_first", "server_bill_second"]);
  });

  it("flags reconcile merge-tombstones so the recycle bin can exclude them", () => {
    // After a synced bill's echo arrives, reconcile stamps merged_into_id +
    // deleted_at on the local optimistic row. The recycle bin filters
    // isDeleted && !isMergedTwin, so a merge-tombstone must be recognisable —
    // otherwise every synced bill leaves a phantom "deleted" entry.
    // NOTE: a real tombstone carries server_id === merged_into_id (tombstoneMergedRow
    // stamps both with the surviving row's server id). Fixtures without server_id let
    // a self-check that counted server_id pass here while failing on every live bill.
    const mergeTombstone = { id: "bill_local_1", billNo: "PENDING-ABC123", server_id: "server_bill_1", deleted_at: "2026-06-07T02:20:41.000Z", merged_into_id: "server_bill_1" };
    const userDeleted = { id: "server_bill_2", billNo: "KOS-2026-000020", deleted_at: "2026-06-08T10:00:00.000Z" };
    const activeBill = { id: "server_bill_1", billNo: "KOS-2026-000004" };

    expect(isMergedBillTwin(mergeTombstone)).toBe(true);
    // camelCase variant — a DIFFERENT id than the row's own, i.e. a genuine twin.
    expect(isMergedBillTwin({ id: "bill_local_9", server_id: "server_bill_1", mergedIntoId: "server_bill_1", deletedAt: "2026-06-07T02:20:41.000Z" })).toBe(true);
    expect(isMergedBillTwin(userDeleted)).toBe(false);  // a real user delete stays in the recycle bin
    expect(isMergedBillTwin(activeBill)).toBe(false);

    // The recycle-bin predicate the Bills page uses: deleted AND not a merge twin.
    const inRecycleBin = [mergeTombstone, userDeleted, activeBill].filter(
      (b) => (typeof b.deleted_at === "string" || typeof (b as { deletedAt?: unknown }).deletedAt === "string") && !isMergedBillTwin(b),
    );
    expect(inRecycleBin.map((b) => b.id)).toEqual(["server_bill_2"]);
  });

  it("keeps merge twins out of the Recycle Bin listing, under their pre-sync numbers", () => {
    // Regression: the standalone Recycle Bin page filtered on deleted_at ALONE (the
    // Bills page had its own, fixed, filter). Every synced bill left its tombstoned
    // local row there — listed under the pre-sync "PENDING-…"/"…-LOCAL-…" number, so
    // the shop saw bills it never deleted sitting in the bin.
    const rows = [
      // twin of a bill that synced fine and was NEVER deleted → must not be listed
      { id: "bill_local_a", billNumber: "PENDING-9A03C8", server_id: "srv_a", merged_into_id: "srv_a", deleted_at: "2026-07-31T12:26:18.329Z" },
      { id: "srv_a", billNumber: "KOS-2026-000001", server_id: "srv_a", deleted_at: null },
      // a bill the shop really deleted → must stay listed
      { id: "srv_b", billNumber: "KOS-2026-000002", server_id: "srv_b", deleted_at: "2026-07-31T12:40:00.000Z" },
      // deleted before it ever synced → real delete, no server copy
      { id: "bill_local_c", billNumber: "PENDING-NEVER", deleted_at: "2026-07-31T12:41:00.000Z" },
    ];

    // The predicate the Recycle Bin page applies to bills.
    const listed = rows
      .filter((row) => typeof row.deleted_at === "string" && !isMergedBillTwin(row as Record<string, unknown>))
      .map((row) => row.billNumber);

    expect(listed).toEqual(["KOS-2026-000002", "PENDING-NEVER"]);
  });

  it("never treats a bill pointing at ITSELF as a merged twin", () => {
    // Observed live after an offline bill synced: the surviving server row inherited
    // merged_into_id from the tombstone it replaced, so it pointed at its own id.
    // merged_into_id is the app-wide "this row is gone" marker (financial aggregation,
    // reports, sales, the bills list), so a self-reference would erase a REAL bill from
    // the list AND from sales totals.
    const survivor = {
      id: "cmrs6m2ik0060u66k5s9b2iz1",
      server_id: "cmrs6m2ik0060u66k5s9b2iz1",
      billNo: "KOS-2026-000001",
      grandTotal: 100,
      deleted_at: null,
      status: "active",
      merged_into_id: "cmrs6m2ik0060u66k5s9b2iz1", // ← points at itself
    };
    expect(isMergedBillTwin(survivor)).toBe(false);

    // A genuine tombstone (points at a DIFFERENT row) is still a twin. Shaped exactly
    // as reconcile writes it: server_id === merged_into_id === the surviving row.
    const tombstone = {
      id: "bill_local_1",
      billNo: "PENDING-5A5A3A",
      server_id: "cmrs6m2ik0060u66k5s9b2iz1",
      deleted_at: "2026-07-19T19:21:34.635Z",
      merged_into_id: "cmrs6m2ik0060u66k5s9b2iz1",
    };
    expect(isMergedBillTwin(tombstone)).toBe(true);

    // The survivor must stay in the active list; only the tombstone drops out.
    const active = [survivor, tombstone].filter(
      (b) => !(typeof b.deleted_at === "string") && !isMergedBillTwin(b),
    );
    expect(active.map((b) => b.billNo)).toEqual(["KOS-2026-000001"]);
  });

});
