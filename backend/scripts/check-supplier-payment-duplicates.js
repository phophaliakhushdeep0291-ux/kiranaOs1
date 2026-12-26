/**
 * Lists supplier payments the ledger holds more than once.
 *
 * Until December 2026 a synced payment was keyed by the event that delivered it,
 * so one payment delivered under two event ids was posted twice and took the
 * purchase's due down twice. New payments cannot do that. This finds what the old
 * key may have left behind: one shop, one `paymentId`, several postings. It never
 * compares amounts or times, because two genuine payments can share both.
 *
 * It only reads, and blocks no migration. Deciding which posting is real, and
 * reversing the other from the purchase's payment history, is the shop's call.
 * `reversed` marks an entry somebody has already reversed.
 *
 * Exit 0 = none. Exit 1 = duplicates listed on stderr, or the check failed.
 */
import process from "node:process";
import { PrismaClient } from "../src/db.js";

const PAYMENT = "supplier_payment";

async function main() {
  const prisma = new PrismaClient();
  try {
    const groups = await prisma.financialLedger.groupBy({
      by: ["shopId", "sourceId"],
      where: { sourceType: PAYMENT },
      having: { sourceId: { _count: { gt: 1 } } },
      orderBy: [{ shopId: "asc" }, { sourceId: "asc" }],
    });

    for (const { shopId, sourceId } of groups) {
      const entries = await prisma.financialLedger.findMany({ where: { shopId, sourceType: PAYMENT, sourceId }, orderBy: { createdAt: "asc" } });
      const reversals = await prisma.financialLedger.findMany({
        where: { shopId, sourceType: "supplier_payment_reversal", sourceId: { in: entries.map((row) => row.id) } },
        select: { sourceId: true },
      });
      const reversed = new Set(reversals.map((row) => row.sourceId));
      console.error(JSON.stringify({
        type: "supplier_payment_duplicate",
        shopId,
        paymentId: sourceId,
        entries: entries.map((row) => ({
          ledgerEntryId: row.id,
          purchaseHistoryId: row.purchaseBillId,
          amountPaise: String(row.amountPaise),
          paymentMode: row.paymentMode,
          postedAt: row.createdAt.toISOString(),
          reversed: reversed.has(row.id),
        })),
      }));
    }

    const summary = { type: "supplier_payment_duplicates", status: groups.length ? "review" : "passed", duplicatePayments: groups.length };
    console[groups.length ? "error" : "log"](JSON.stringify(summary));
    return groups.length ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(JSON.stringify({ type: "supplier_payment_duplicates", status: "error", message: error.message }));
    process.exit(1);
  });
