import { round2 } from "../../utils/money.js";

// How the server reads a return request. A return is saved by these rules, and a copy of one is
// compared by them, so both always come to the same line and the same refund.

const REFUND_MODES = ["cash", "upi", "bank", "udhar", "gift_card"];

/** Where the money goes. Anything the server does not know is cash. */
export const refundModeOf = (value) => (REFUND_MODES.includes(String(value)) ? String(value) : "cash");

/** The item and price that a line of a bill shares with a line that gives it back. */
export const returnLineKey = (line) => [
  line.productId ? `product:${line.productId}` : `name:${String(line.name ?? "").trim().toLowerCase()}`,
  `rate:${round2(Math.abs(Number(line.ratePerRateUnit ?? 0)))}`,
].join("|");

/** The line of the bill that comes back: the one it names, or else the only one with its item and price. */
export function findReturnedLine(billLines, line) {
  const named = line.originalBillItemId ? billLines.find((row) => row.id === line.originalBillItemId) : null;
  if (named) return named;
  const candidates = billLines.filter((row) => returnLineKey(row) === returnLineKey(line));
  return candidates.length === 1 ? candidates[0] : null;
}
