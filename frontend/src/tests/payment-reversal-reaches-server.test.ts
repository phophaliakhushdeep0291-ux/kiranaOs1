import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A payment reversed at the till reaches the server, and then counts once.
 *
 * The queued reversal named the till's own correcting ledger row in a field the push
 * reads as a reference to another record. The server never answers for that row, so the
 * reversal waited for ever, online too, with no error: the till showed ₹500 and every
 * other device ₹350. Sending it is half of it. The server's own reversal row must then
 * join the till's row, or the till counts both and shows ₹650.
 *
 * Runs the real save, push and pull on a real Dexie database; only the network is replaced.
 */

vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => ({ tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" }),
}));
const syncPush = vi.hoisted(() => vi.fn());
vi.mock("@/features/core/sync/api", async (original) => ({
  ...await original<typeof import("@/features/core/sync/api")>(),
  syncPush,
}));

import { dexieDB, type PendingSyncEvent } from "@/lib/offline/db";
import { reversePaymentWithOwnerPinLocalFirst } from "@/features/core/payments/local-actions";
import { buildCustomerTimeline, loadCustomerDetail } from "@/features/core/customers/customer-ledger-data";
import { hardenLocalFinancialData } from "@/features/core/sync/local-data-hardening";
import { preparePendingOperations, pushPendingOutboxOperations } from "@/features/core/sync/sync-push";
import { mergeServerChange, refreshBusinessCaches } from "@/features/core/sync/sync-reconcile";
import { userSafeSyncReason } from "@/features/core/sync/sync-reason";

type Json = Record<string, any>;
const scope = { tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const table = (name: string) => dexieDB.table(name);
const live = async (name: string) => ((await table(name).toArray()) as Json[]).filter((row) => !row.deleted_at);

/** Asha owes ₹500 and has paid ₹150. Everything is on the server already. */
async function seedShop() {
  const row = (extra: Json) => ({ ...scope, created_at: minutesAgo(90), updated_at: minutesAgo(90), version: 1, deleted_at: null, sync_status: "synced", ...extra });
  await table("customers").put(row({ id: "cus-1", server_id: "cus-1", name: "Asha", mobile: "9876500010", type: "udhar", udharAmount: 350, totalUdhar: 350 }));
  await table("customer_ledger").bulkPut([
    row({ id: "led-bill", server_id: "led-bill", customerId: "cus-1", type: "debit", mode: "credit", amount: 500, clientLedgerId: "ledger_bill", createdAt: minutesAgo(90) }),
    row({ id: "led-pay", server_id: "led-pay", customerId: "cus-1", type: "payment", mode: "cash", amount: 150, clientLedgerId: "ledger_pay", createdAt: minutesAgo(60) }),
  ]);
  await table("payments").put(row({ id: "led-pay", server_id: "led-pay", local_id: "payment_1", customerId: "cus-1", customer_id: "cus-1", ledgerEntryId: "led-pay", amount: 150, mode: "cash", paid_at: minutesAgo(60) }));
}

/** The two rows the server holds once it has reversed the payment. */
const reversedPayment = () => ({ id: "led-pay", customerId: "cus-1", type: "payment", mode: "cash", amount: 150, clientLedgerId: "ledger_pay", createdAt: minutesAgo(60), reversedAt: minutesAgo(1), reversalOfLedgerId: null });
const serverReversal = () => ({ id: "led-rev", customerId: "cus-1", type: "debit", mode: "reversal", amount: 150, note: "Payment reversed: typed wrong", clientLedgerId: null, sourceType: null, sourceId: null, reversedAt: null, reversalOfLedgerId: "led-pay", createdAt: minutesAgo(1) });
async function pull(...entities: Json[]) {
  for (const entity of entities) await mergeServerChange({ entity_type: "udhar_ledger", entity_id: entity.id, operation_type: "upsert", entity } as never);
}

/** What `buildSyncResult` sends back for an applied reversal, or for the same one sent again. */
const answer = (status: string) => async ({ operations }: Json) => ({
  results: operations.map((operation: Json) => ({
    clientEventId: operation.clientEventId, status, success: true, serverId: "led-rev",
    result: { type: "REVERSE_UDHAR_PAYMENT", customerId: "cus-1", reversedLedgerEntryId: "led-pay", reversalLedgerEntryId: "led-rev", amountReversed: 150, newBalance: 500 },
  })),
});

const reverse = (paymentId = "led-pay") => reversePaymentWithOwnerPinLocalFirst({ paymentId, ownerPin: "1234", reason: "typed wrong" });
const push = () => pushPendingOutboxOperations().catch(() => undefined);
const queuedReversal = async () => ((await table("sync_outbox").toArray()) as Json[]).find((row) => row.operation_type === "REVERSE_PAYMENT")!;
const preparedTypes = async () => (await preparePendingOperations()).prepared.map((item) => item.operation.type);
/** What the customer page shows, after the balance refresh that ends every sync and start. */
async function page() {
  await refreshBusinessCaches();
  const detail = (await loadCustomerDetail("cus-1"))!;
  return { owed: detail.customer.ledgerBalance, history: buildCustomerTimeline(detail).filter((event) => event.kind.startsWith("payment")).map((event) => event.kind) };
}

beforeEach(async () => {
  syncPush.mockReset();
  await dexieDB.open();
  await seedShop();
});
afterEach(async () => {
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
});

describe("a payment reversed at the till", () => {
  it("is in the next push", async () => {
    await reverse();
    expect(await preparedTypes()).toEqual(["REVERSE_UDHAR_PAYMENT"]);
  });

  it("counts once after the answer, after the pull and after a restart", async () => {
    await reverse();
    syncPush.mockImplementation(answer("synced"));
    await push();
    expect((await queuedReversal()).status).toBe("SYNCED");
    expect((await page()).owed).toBe(500);
    // The till's correcting row became the server's, and the payment kept its own id.
    expect((await live("customer_ledger")).map((row) => [row.id, row.sync_status]).sort()).toEqual([["led-bill", "synced"], ["led-pay", "synced"], ["led-rev", "synced"]]);
    expect((await live("payments")).map((row) => [row.id, row.status, row.sync_status])).toEqual([["led-pay", "reversed", "synced"]]);

    await pull(reversedPayment(), serverReversal());
    expect(await page()).toEqual({ owed: 500, history: ["payment_reversed"] });
    await hardenLocalFinancialData();
    expect(await page()).toEqual({ owed: 500, history: ["payment_reversed"] });
  });

  it("counts once when the reply is lost and the server's row arrives first", async () => {
    await reverse("payment_1"); // from a page opened before the payment had its server id
    syncPush.mockRejectedValue(new TypeError("fetch failed"));
    await push();
    await pull(reversedPayment(), serverReversal());
    expect((await page()).owed).toBe(500);

    const waiting = await queuedReversal();
    await table("sync_outbox").put({ ...waiting, status: "PENDING", next_retry_at: null });
    syncPush.mockImplementation(answer("duplicate"));
    await push();
    expect(await page()).toEqual({ owed: 500, history: ["payment_reversed"] });
    expect((await live("customer_ledger")).map((row) => row.id).sort()).toEqual(["led-bill", "led-pay", "led-rev"]);
  });

  it("counts once, and gives the server's reason, when the payment was already reversed", async () => {
    await reverse();
    syncPush.mockImplementation(async ({ operations }: Json) => ({
      results: operations.map((operation: Json) => ({ clientEventId: operation.clientEventId, status: "conflict", success: false, code: "UDHAR_PAYMENT_ALREADY_REVERSED", error: "Udhar payment has already been reversed" })),
    }));
    await push();
    await pull(reversedPayment(), serverReversal());
    expect((await page()).owed).toBe(500);
    // The owner still sees it, with what happened and not with advice to try again.
    expect((await queuedReversal()).status).toBe("CONFLICT");
    const [review] = (await table("sync_conflicts").toArray()) as Json[];
    expect(userSafeSyncReason(((key: string) => key) as never, review.error_message, undefined, review.reason_code)).toBe("Udhar payment has already been reversed");
  });
});

describe("a reversal the server refused for a wrong owner PIN", () => {
  const wrongPin = async ({ operations }: Json) => ({
    results: operations.map((operation: Json) => ({ clientEventId: operation.clientEventId, status: "failed", success: false, code: "PERMISSION_DENIED", error: "Wrong owner PIN", result: { code: "PERMISSION_DENIED", retryable: false } })),
  });
  const ledgerIds = async () => (await live("customer_ledger")).map((row) => row.id).sort();

  // "payment_1" is what a page opened before the payment had its server id still holds.
  it.each(["led-pay", "payment_1"])("stops counting at once and after a restart, reversed as %s", async (paymentId) => {
    await reverse(paymentId);
    expect((await page()).owed).toBe(500);
    syncPush.mockImplementation(wrongPin);
    await push();

    for (let opened = 0; opened < 2; opened += 1) {
      expect(await page()).toEqual({ owed: 350, history: ["payment"] });
      expect(await ledgerIds()).toEqual(["led-bill", "led-pay"]);
      expect(await queuedReversal()).toMatchObject({ status: "FAILED", reversal_rolled_back: true });
      dexieDB.close();
      await dexieDB.open();
    }
    expect(JSON.stringify((await queuedReversal()).payload)).not.toContain("1234");
  });

  it.each(["led-pay", "payment_1"])("can be approved again with the right PIN, and then counts once, refused as %s", async (paymentId) => {
    await reverse(paymentId);
    syncPush.mockImplementation(wrongPin);
    await push();
    await reverse();
    syncPush.mockImplementation(answer("synced"));
    await push();
    await pull(reversedPayment(), serverReversal());
    expect(await page()).toEqual({ owed: 500, history: ["payment_reversed"] });
    expect(await ledgerIds()).toEqual(["led-bill", "led-pay", "led-rev"]);
    expect(((await table("sync_outbox").toArray()) as Json[]).filter((row) => row.operation_type === "REVERSE_PAYMENT").map((row) => row.status)).toEqual(["SYNCED"]);
  });
});

describe("the server's reversal on another till", () => {
  it("undoes the payment in the balance and in the history", async () => {
    await pull(reversedPayment(), serverReversal());
    expect(await page()).toEqual({ owed: 500, history: ["payment_reversed"] });
  });

  // As a plain debit it passed for a credit sale of the same amount and hour, and one of the two was dropped.
  it("is never taken for a credit sale of the same amount", async () => {
    await pull(reversedPayment(), serverReversal());
    await table("customer_ledger").put({ ...scope, id: "ledger_sale", local_id: "ledger_sale", clientLedgerId: "ledger_sale", customerId: "cus-1", type: "BILL", source_type: "bill", source_id: "bill_9", amount: 150, entry_at: minutesAgo(1), created_at: minutesAgo(1), updated_at: minutesAgo(1), version: 1, deleted_at: null, sync_status: "pending_sync" });
    expect((await page()).owed).toBe(650);
    await hardenLocalFinancialData();
    expect((await page()).owed).toBe(650);
  });

  it("is never taken for an opening balance of the same amount", async () => {
    await table("customer_ledger").put({ ...scope, id: "led-open", server_id: "led-open", customerId: "cus-1", type: "debit", mode: "opening_balance", note: "Opening udhar balance", amount: 150, createdAt: minutesAgo(1), created_at: minutesAgo(1), updated_at: minutesAgo(1), version: 1, deleted_at: null, sync_status: "synced" });
    await pull(reversedPayment(), serverReversal());
    expect((await page()).owed).toBe(650);
  });
});

describe("a reversal that was already waiting when the till was updated", () => {
  /** As the till queued it before: the correcting row's id is in `correctionId`. */
  async function waitingSince(at: string) {
    await reverse();
    const { payload: { localCorrectionId, ...payload }, ...event } = await queuedReversal();
    await table("sync_outbox").put({ ...event, client_created_at: at, payload: { ...payload, correctionId: localCorrectionId ?? payload.correctionId } } as unknown as PendingSyncEvent);
  }
  const adjustment = (at: string, extra: Json = {}) => pull({ id: "led-adj", customerId: "cus-1", type: "debit", mode: "adjustment", amount: 150, note: "correcting", createdAt: at, ...extra });

  it("goes out, with the owner PIN it was approved with", async () => {
    await waitingSince(minutesAgo(30));
    const { prepared } = await preparePendingOperations();
    expect(prepared.map((item) => [item.operation.type, item.operation.payload.ownerPin])).toEqual([["REVERSE_UDHAR_PAYMENT", "1234"]]);
  });

  it("keeps waiting when the owner has adjusted that balance since", async () => {
    await waitingSince(minutesAgo(30));
    await adjustment(minutesAgo(10));
    expect(await preparedTypes()).toEqual([]);
    expect(await queuedReversal()).toMatchObject({ status: "PENDING", payload: { ownerPin: "1234" } });
  });

  it("goes out when the adjustment came first or was for someone else", async () => {
    await waitingSince(minutesAgo(30));
    await adjustment(minutesAgo(45));
    await adjustment(minutesAgo(10), { id: "led-adj-2", customerId: "cus-2" });
    expect(await preparedTypes()).toEqual(["REVERSE_UDHAR_PAYMENT"]);
  });

  it("does not hold back a new reversal", async () => {
    await reverse();
    await adjustment(new Date(Date.now() + 60_000).toISOString());
    expect(await preparedTypes()).toEqual(["REVERSE_UDHAR_PAYMENT"]);
  });
});
