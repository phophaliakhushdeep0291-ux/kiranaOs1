import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The owner settles a reversal that the till will not send by itself.
 *
 * It waited on this till while the balance was adjusted by hand. Sending it may count the
 * same correction twice, and dropping it may lose one, so the owner is asked. "Yes, I
 * corrected it" takes the reversal back here; "No" sends it. The till must end up with
 * the server's balance either way, and one answer must be enough.
 *
 * Runs the real save, push and merge on a real Dexie database; only the network is replaced.
 */

vi.mock("@/lib/offline/context", async (original) => ({
  ...await original<typeof import("@/lib/offline/context")>(),
  getOfflineScope: () => ({ tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" }),
}));
const network = vi.hoisted(() => ({ syncPush: vi.fn(), verifyOwnerPin: vi.fn() }));
vi.mock("@/features/core/sync/api", async (original) => ({
  ...await original<typeof import("@/features/core/sync/api")>(), syncPush: network.syncPush,
}));
vi.mock("@/features/core/settings/api", async (original) => ({
  ...await original<typeof import("@/features/core/settings/api")>(), verifyOwnerPin: network.verifyOwnerPin,
}));

import { dexieDB } from "@/lib/offline/db";
import { reversePaymentWithOwnerPinLocalFirst } from "@/features/core/payments/local-actions";
import { buildCustomerTimeline, loadCustomerDetail } from "@/features/core/customers/customer-ledger-data";
import { answerHeldReversal, readHeldReversals } from "@/features/core/sync/held-reversal-answer";
import { hardenLocalFinancialData } from "@/features/core/sync/local-data-hardening";
import { readSyncSnapshot } from "@/features/core/sync/pages/SyncStatusPage";
import { preparePendingOperations, pushPendingOutboxOperations } from "@/features/core/sync/sync-push";
import { putIdMapping } from "@/features/core/sync/sync-id-mapping";
import { mergeServerChange, refreshBusinessCaches } from "@/features/core/sync/sync-reconcile";
import { readSyncQueueCounts } from "@/features/core/sync/sync-status-repair";

type Json = Record<string, any>;
const scope = { tenant_id: "shop-a", store_id: "store-a", device_id: "counter-a" };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const table = (name: string) => dexieDB.table(name);
const live = async (name: string) => ((await table(name).toArray()) as Json[]).filter((row) => !row.deleted_at);
const reversals = async () => ((await table("sync_outbox").toArray()) as Json[]).filter((row) => row.operation_type === "REVERSE_PAYMENT");
const toSend = async () => (await preparePendingOperations()).prepared.map((item) => item.operation).filter((operation) => operation.type === "REVERSE_UDHAR_PAYMENT");
const push = () => pushPendingOutboxOperations().catch(() => undefined);
const merge = async (...entities: Json[]) => {
  for (const entity of entities) await mergeServerChange({ entity_type: "udhar_ledger", entity_id: entity.id, operation_type: "upsert", entity } as never);
};

/** Asha owes ₹500 and has paid twice, ₹150 and ₹90. Everything is on the server already. */
const PAID = { "led-pay": 150, "led-pay-2": 90 } as const;
type PaymentId = keyof typeof PAID;
async function seedShop() {
  const row = (extra: Json) => ({ ...scope, created_at: minutesAgo(90), updated_at: minutesAgo(90), version: 1, deleted_at: null, sync_status: "synced", ...extra });
  await table("customers").put(row({ id: "cus-1", server_id: "cus-1", name: "Asha", mobile: "9876500010", type: "udhar", udharAmount: 260, totalUdhar: 260 }));
  await table("customer_ledger").put(row({ id: "led-bill", server_id: "led-bill", customerId: "cus-1", type: "debit", mode: "credit", amount: 500, clientLedgerId: "ledger_bill", createdAt: minutesAgo(90) }));
  for (const [id, amount] of Object.entries(PAID)) {
    await table("customer_ledger").put(row({ id, server_id: id, customerId: "cus-1", type: "payment", mode: "cash", amount, clientLedgerId: `local-${id}`, createdAt: minutesAgo(60) }));
    await table("payments").put(row({ id, server_id: id, local_id: id, customerId: "cus-1", customer_id: "cus-1", ledgerEntryId: id, amount, mode: "cash", status: "active", paid_at: minutesAgo(60) }));
  }
}
/** What the server holds and sends to every till. */
const serverPayment = (id: PaymentId, reversed: boolean) => ({ id, customerId: "cus-1", type: "payment", mode: "cash", amount: PAID[id], clientLedgerId: `local-${id}`, createdAt: minutesAgo(60), reversedAt: reversed ? minutesAgo(1) : null, reversalOfLedgerId: null });
const serverReversal = (id: PaymentId) => ({ id: `rev-${id}`, customerId: "cus-1", type: "debit", mode: "reversal", amount: PAID[id], clientLedgerId: null, sourceType: null, sourceId: null, reversedAt: null, reversalOfLedgerId: id, createdAt: minutesAgo(1) });
const adjusted = (amount: number, at = minutesAgo(10), id = "led-adj") => merge({ id, customerId: "cus-1", type: "debit", mode: "adjustment", amount, note: "put right", createdAt: at });

/**
 * Reversed on this till before it could send reversals: the row's id is in `correctionId`.
 * It was queued before the payment was backed up, so it names ids that only `id_mappings`
 * knows any more: since then the payment and the customer are here under their server ids.
 */
async function reversedLongAgo(id: PaymentId = "led-pay") {
  await reversePaymentWithOwnerPinLocalFirst({ paymentId: id, ownerPin: "1234", reason: "typed wrong" });
  const { payload: { localCorrectionId, ...payload }, ...event } = (await reversals()).find((row) => row.entity_id === id)!;
  await table("sync_outbox").put({ ...event, client_created_at: minutesAgo(30), entity_id: `payment-${id}`, payload: { ...payload, paymentId: `payment-${id}`, customerId: "customer-1", correctionId: localCorrectionId } });
  await putIdMapping("payment", `payment-${id}`, id);
  await putIdMapping("customer", "customer-1", "cus-1");
}
const accept = async ({ operations }: Json) => ({
  results: operations.map(({ clientEventId, payload }: Json) => ({
    clientEventId, status: "synced", success: true, serverId: `rev-${payload.paymentId}`,
    result: { type: "REVERSE_UDHAR_PAYMENT", customerId: "cus-1", reversedLedgerEntryId: payload.paymentId, reversalLedgerEntryId: `rev-${payload.paymentId}` },
  })),
});
const restart = async () => { dexieDB.close(); await dexieDB.open(); await hardenLocalFinancialData(); };
/** What the customer page shows, after a restart and the refresh that ends every sync and start. */
async function page() {
  await refreshBusinessCaches();
  const detail = (await loadCustomerDetail("cus-1"))!;
  const stored = (await live("customers"))[0].udharAmount;
  expect(stored).toBe(detail.customer.ledgerBalance);
  return { owed: stored, history: buildCustomerTimeline(detail).filter((event) => event.kind.startsWith("payment")).map((event) => `${event.kind} ${Math.abs(event.amount)}`).sort() };
}
const BOTH_PAID = ["payment 150", "payment 90"];
const FIRST_REVERSED = ["payment 90", "payment_reversed 150"];
const held = async () => (await readHeldReversals()).map((row) => row.eventId);

beforeEach(async () => {
  network.syncPush.mockReset().mockImplementation(accept);
  network.verifyOwnerPin.mockReset().mockResolvedValue({ valid: true });
  await dexieDB.open();
  await seedShop();
});
afterEach(async () => {
  dexieDB.close();
  await Dexie.delete(dexieDB.name);
});

describe("a reversal held because the balance was adjusted since", () => {
  beforeEach(async () => {
    await reversedLongAgo();
    await adjusted(150);
  });

  it("is put to the owner, with the facts and what each answer leads to", async () => {
    expect(await readHeldReversals()).toEqual([{
      eventId: expect.any(String), customerName: "Asha", amount: 150, paidAt: expect.stringMatching(/^2/), reversedAt: expect.any(String),
      adjustments: [{ id: "led-adj", amount: 150, at: expect.any(String), note: "put right" }], owedIfSent: 560, owedIfRemoved: 410,
    }]);
    // To review: "waiting" promises that it goes by itself. What still waits is its audit note.
    expect(await readSyncQueueCounts()).toMatchObject({ pending: 1, conflict: 1, totalBlocking: 2 });
    // Not in the lists as well, where "Ignore" would leave this till's balance wrong for good.
    const shown = await readSyncSnapshot({ localOnly: true });
    expect(shown.heldReversals).toHaveLength(1);
    expect([...shown.pendingOperations, ...shown.failedOperations].map((row) => row.operation_type)).toEqual(["AUDIT_LOG_APPEND"]);
  });

  it("stays held until it is answered", async () => {
    await push();
    await restart();
    expect(await toSend()).toEqual([]);
    expect(await held()).toHaveLength(1);
    expect((await page()).owed).toBe(560);
  });

  it("yes: takes the reversal back, and the till shows what the server holds", async () => {
    expect(await answerHeldReversal((await held())[0], "remove", "4321")).toBe(true);
    expect(network.verifyOwnerPin).toHaveBeenCalledWith("4321");
    expect(await reversals()).toEqual([]);
    expect((await live("payments")).map((row) => row.status)).toEqual(["active", "active"]);
    expect(await page()).toEqual({ owed: 410, history: BOTH_PAID });
    await merge(serverPayment("led-pay", false));
    await restart();
    expect(await page()).toEqual({ owed: 410, history: BOTH_PAID });
    expect(await held()).toEqual([]);
    const note = (await live("local_audit_logs")).find((row) => row.action === "payment_reversal_removed");
    expect(note).toMatchObject({ entity_label: "Asha", owner_pin_provided: true });
    expect(JSON.stringify([note, await table("sync_outbox").toArray()])).not.toContain("4321");
    // It can be reversed again, and that one goes out.
    await reversePaymentWithOwnerPinLocalFirst({ paymentId: "led-pay", ownerPin: "1234", reason: "again" });
    expect(await toSend()).toHaveLength(1);
  });

  it("yes: leaves all of it or none of it when the till stops half way", async () => {
    const [id] = await held();
    const before = JSON.stringify([await reversals(), await live("customer_ledger"), await live("payments")]);
    const remove = dexieDB.sync_outbox.delete.bind(dexieDB.sync_outbox);
    const stop = vi.spyOn(dexieDB.sync_outbox, "delete").mockImplementation((key) => remove(key).then(() => { throw new Error("stopped"); }));
    await expect(answerHeldReversal(id, "remove", "1234")).rejects.toThrow("stopped");
    stop.mockRestore();
    expect(JSON.stringify([await reversals(), await live("customer_ledger"), await live("payments")])).toBe(before);
    expect(await held()).toEqual([id]);
  });

  it("no: sends it once, with the PIN just given", async () => {
    expect(await answerHeldReversal((await held())[0], "send", "4321")).toBe(true);
    expect((await toSend()).map((operation) => operation.payload.ownerPin)).toEqual(["4321"]);
    await push();
    await merge(serverPayment("led-pay", true), serverReversal("led-pay"));
    await restart();
    expect(await page()).toEqual({ owed: 560, history: FIRST_REVERSED });
    await push();
    expect(network.syncPush).toHaveBeenCalledTimes(1);
    expect(await held()).toEqual([]);
  });

  it("no: stays released after a restart, a pull and another adjustment", async () => {
    await answerHeldReversal((await held())[0], "send", "1234");
    await adjusted(20, new Date(Date.now() + 60_000).toISOString(), "led-adj-2");
    await restart();
    expect(await held()).toEqual([]);
    expect(await toSend()).toHaveLength(1);
  });

  it("no: counts once when the reply is lost and it is sent again", async () => {
    await answerHeldReversal((await held())[0], "send", "1234");
    network.syncPush.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await push();
    await merge(serverPayment("led-pay", true), serverReversal("led-pay"));
    expect((await page()).owed).toBe(560);
    await table("sync_outbox").toCollection().modify({ status: "PENDING", next_retry_at: null });
    await push();
    const [first, second] = network.syncPush.mock.calls.map(([body]) => body.operations.find((operation: Json) => operation.type === "REVERSE_UDHAR_PAYMENT"));
    expect(first).toBeDefined();
    expect(second).toEqual(first);
    expect(await page()).toEqual({ owed: 560, history: FIRST_REVERSED });
  });

  it("settles each of two for one customer by its own answer", async () => {
    await reversedLongAgo("led-pay-2");
    expect((await page()).owed).toBe(650);
    const idOf = async (amount: number) => (await readHeldReversals()).find((row) => row.amount === amount)!.eventId;
    await answerHeldReversal(await idOf(150), "remove", "1234");
    expect(await readHeldReversals()).toEqual([expect.objectContaining({ amount: 90, owedIfSent: 500, owedIfRemoved: 410 })]);
    await answerHeldReversal(await idOf(90), "send", "1234");
    await push();
    await merge(serverPayment("led-pay", false), serverPayment("led-pay-2", true), serverReversal("led-pay-2"));
    await restart();
    expect(await page()).toEqual({ owed: 500, history: ["payment 150", "payment_reversed 90"] });
  });

  // Another till has reversed the payment meanwhile. The server's reversal stands, whatever is answered here.
  it.each(["send", "remove"] as const)("has nothing left to send when another till has reversed the payment (%s)", async (answer) => {
    await merge(serverPayment("led-pay", true), serverReversal("led-pay"));
    // A pull leaves the queue naming the payment's old id.
    const [{ clientEventId, payload }] = await reversals();
    await table("sync_outbox").update(clientEventId, { payload: { ...payload, paymentId: "payment-led-pay" } });
    expect(await readHeldReversals()).toEqual([expect.objectContaining({ owedIfSent: 560, owedIfRemoved: 560 })]);
    expect(await answerHeldReversal(clientEventId, answer, "1234")).toBe(true);
    expect(await reversals()).toEqual([]);
    expect((await live("payments"))[0]).toMatchObject({ status: "reversed", sync_status: "synced" });
    await restart();
    expect(await page()).toEqual({ owed: 560, history: FIRST_REVERSED });
    expect(await readSyncQueueCounts()).toMatchObject({ failed: 0, conflict: 0 });
  });

  it("no: can be cleared from review when the server knew of the other till's reversal first", async () => {
    await answerHeldReversal((await held())[0], "send", "1234");
    network.syncPush.mockImplementation(async ({ operations }: Json) => ({ results: operations.map(({ clientEventId }: Json) => ({ clientEventId, status: "conflict", success: false, code: "UDHAR_PAYMENT_ALREADY_REVERSED", error: "Udhar payment has already been reversed" })) }));
    await push();
    await merge(serverPayment("led-pay", true), serverReversal("led-pay"));
    expect(await page()).toEqual({ owed: 560, history: FIRST_REVERSED });
    expect((await readSyncSnapshot({ localOnly: true })).conflicts).toEqual([expect.objectContaining({ clearable: true })]);
  });

  it("takes one answer from a double tap or from two tabs", async () => {
    const [id] = await held();
    expect(await Promise.all([answerHeldReversal(id, "remove", "1234"), answerHeldReversal(id, "remove", "1234"), answerHeldReversal(id, "send", "1234")])).toEqual([true, false, false]);
    expect(await toSend()).toEqual([]);
    expect(await page()).toEqual({ owed: 410, history: BOTH_PAID });
    expect((await live("local_audit_logs")).filter((row) => row.action === "payment_reversal_removed")).toHaveLength(1);
  });

  it("changes nothing on a wrong PIN or offline, and can be answered once back online", async () => {
    const [id] = await held();
    network.verifyOwnerPin.mockResolvedValueOnce({ valid: false });
    await expect(answerHeldReversal(id, "remove", "0000")).rejects.toThrow("Owner PIN verification failed");
    for (const answer of ["remove", "send"] as const) {
      network.verifyOwnerPin.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await expect(answerHeldReversal(id, answer, "1234")).rejects.toThrow("Failed to fetch");
    }
    expect(await held()).toEqual([id]);
    expect((await page()).owed).toBe(560);
    expect(await answerHeldReversal(id, "remove", "1234")).toBe(true);
    expect((await page()).owed).toBe(410);
  });
});

describe("everything else that waits", () => {
  it("is sent and shown as before, without a question", async () => {
    await adjusted(150, minutesAgo(45));
    await reversedLongAgo();
    expect(await readHeldReversals()).toEqual([]);
    expect(await readSyncQueueCounts()).toMatchObject({ pending: 2, conflict: 0 });
    const shown = await readSyncSnapshot({ localOnly: true });
    expect(shown.pendingOperations.map((row) => row.operation_type).sort()).toEqual(["AUDIT_LOG_APPEND", "REVERSE_PAYMENT"]);
    expect(await toSend()).toHaveLength(1);
  });
});
