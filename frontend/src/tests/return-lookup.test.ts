import { describe, expect, it } from "vitest";
import { matchesOriginalSale } from "@/features/core/bills/return-lookup";

describe("finding the original receipt", () => {
  const sale = { billNo: "KOS-2026-000021", customerName: "Asha", customerMobile: "6000000021", status: "active" };

  it.each(["", " KOS-2026-000021 ", "#21", "asha", "6000000021"])("finds the sale by %s", search => {
    expect(matchesOriginalSale(sale, search)).toBe(true);
  });

  it("keeps exact short numbers distinct and permits local receipts", () => {
    expect(matchesOriginalSale(sale, "#1")).toBe(false);
    expect(matchesOriginalSale({ billNumber: "PENDING-23AB", syncStatus: "pending_sync" }, "23ab")).toBe(true);
  });

  it.each([
    { billType: "sales_return" }, { bill_type: "sales_return" }, { status: "cancelled" },
    { deletedAt: "today" }, { deleted_at: "today" }, { merged_into_id: "copy" },
  ])("omits non-sale records %o even on an exact hit", fields => {
    expect(matchesOriginalSale({ ...sale, ...fields }, "#21")).toBe(false);
  });
});
