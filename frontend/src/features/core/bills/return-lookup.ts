import { isSalesReturnBill } from "./payment-mode";

// Local history includes refunds and recycle-bin entries. A receipt is only
// a starting point. Bill detail checks remaining quantities for each line.
export function matchesOriginalSale(bill: Record<string, unknown>, search: string): boolean {
  if (bill.deleted_at || bill.deletedAt || bill.merged_into_id || bill.mergedIntoId ||
      String(bill.status).toLowerCase() === "cancelled" || isSalesReturnBill(bill)) return false;

  const query = search.trim().toLowerCase();
  if (!query) return true;
  const number = String(bill.billNumber ?? bill.billNo ?? bill.id).toLowerCase();
  const shortNumber = query.match(/^#(\d+)$/);
  if (shortNumber) return Number(number.match(/(\d+)$/)?.[1]) === Number(shortNumber[1]);
  return number.includes(query) || String(bill.customerName ?? "").toLowerCase().includes(query)
    || String(bill.customerMobile ?? "").includes(query);
}
