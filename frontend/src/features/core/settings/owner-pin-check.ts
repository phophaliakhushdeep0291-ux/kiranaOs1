import { verifyOwnerPin } from "@/features/core/settings/api";
import { ApiClientError, isRecoverableNetworkError } from "@/lib/api/http";
import { authSessionInstance } from "@/lib/storage/auth-storage";

/**
 * Ask the server about an owner PIN BEFORE a protected action changes this till.
 *
 * Protected actions save here first and sync later, and the server only checks the
 * PIN at sync. Without this, any four digits recorded a refund, cleared a
 * customer's udhar or deleted a bill on the spot: the cashier handed the money
 * over, and the refusal arrived afterwards on a screen nobody was looking at.
 *
 * Every local action that queues an `ownerPin` calls this before its first write
 * and outside any lock or IndexedDB transaction, since it waits on the network.
 *
 * Only a real outage lets the action through unchecked. It is then queued as
 * before and the server decides on reconnect, so a shop without internet can still
 * take a return.
 */

type Answer = "accepted" | "unanswered";

/**
 * How long one answer is reused for the same PIN in the same session.
 *
 * Bulk work runs one protected action per row, and asking per row would turn one
 * typed PIN into hundreds of requests, or into hundreds of ten-second waits when
 * the server is unreachable. A refusal is reused only for a moment, long enough
 * for a loop to fail on one counted guess.
 */
const REUSE_MS: Record<Answer | "refused", number> = {
  accepted: 60_000,
  unanswered: 30_000,
  refused: 3_000,
};

let latest: { key: string; until: number; check: Promise<Answer> } | null = null;

/** Drop the remembered answer. Called when the PIN changes. */
export function forgetOwnerPinCheck(): void {
  latest = null;
}

function codeOf(error: unknown): unknown {
  return error instanceof ApiClientError ? error.data?.code : undefined;
}

async function ask(ownerPin: string): Promise<Answer> {
  try {
    const result = await verifyOwnerPin(ownerPin);
    if (result?.valid !== true) throw new Error("Owner PIN verification failed");
    return "accepted";
  } catch (error) {
    // Locked is an answer, not an outage, though it arrives as a 429 like a busy
    // server does. Letting it through would make a locked PIN easier to get past
    // than an unlocked one.
    if (codeOf(error) === "OWNER_PIN_LOCKED") throw error;
    if (error instanceof ApiClientError && isRecoverableNetworkError(error)) return "unanswered";
    if (error instanceof TypeError) return "unanswered";
    throw error;
  }
}

/** Resolves when the action may go ahead; throws the reason when it may not. */
export async function assertOwnerPinBeforeLocalChange(ownerPin: string): Promise<void> {
  if (typeof navigator === "undefined" || navigator.onLine !== true) return;
  const pin = String(ownerPin ?? "").trim();
  if (!/^\d{4}$/.test(pin)) {
    throw Object.assign(new Error("Enter the 4-digit owner PIN"), { code: "OWNER_PIN_REQUIRED" });
  }

  const key = JSON.stringify([authSessionInstance(), pin]);
  if (latest?.key === key && Date.now() < latest.until) {
    await latest.check;
    return;
  }

  const entry = { key, until: Number.POSITIVE_INFINITY, check: ask(pin) };
  latest = entry;
  try {
    entry.until = Date.now() + REUSE_MS[await entry.check];
  } catch (error) {
    entry.until = error instanceof ApiClientError && error.status === 403
      ? Date.now() + REUSE_MS.refused
      : 0;
    throw error;
  }
}
