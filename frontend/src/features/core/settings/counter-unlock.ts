import { verifyOwnerPin } from "./api";
import { ApiClientError } from "@/lib/api/http";
import { authSessionInstance } from "@/lib/storage/auth-storage";
import { canVerifyCounterPinOffline, rememberCounterPin, verifyCounterPinOffline } from "@/lib/storage/counter-pin-offline";

/**
 * The request got no answer about the PIN: nothing came back, or the server was
 * down. A 429 is not one of these, since "too many tries" is an answer.
 */
function serverDidNotAnswer(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  return error instanceof ApiClientError && (error.status === 0 || error.status === 408 || error.status >= 500);
}

/**
 * Screen unlock only. No offline substitute for a server-authorized money action.
 *
 * `allowOffline` is the counter's escape hatch and nothing else: when the line is
 * down, a PIN this device has already had verified by the server can be checked
 * against a local PBKDF2 verifier (see `counter-pin-offline.ts`). A shop that
 * loses its internet must still be able to unlock the till it is standing at.
 * Callers that ESTABLISH security — enrolling device unlock, for instance — leave
 * it off, so the server is always the one that says yes first.
 *
 * "The line is down" is not only `navigator.onLine === false`. That describes the
 * adapter: when the shop's internet fails its Wi-Fi usually stays up, the browser
 * still says online, and the request simply never gets an answer. Both count.
 *
 * What has not changed: a network failure never becomes an unlock. With no stored
 * verifier it still refuses, and with one the PIN still has to match.
 */
export async function verifyCounterPin(pin: string, { allowOffline = false }: { allowOffline?: boolean } = {}): Promise<void> {
  if (!/^\d{4}$/.test(pin)) throw new Error("Enter your 4-digit owner PIN.");
  const instance = authSessionInstance();
  if (!instance) throw new Error("Sign in again to unlock this counter.");
  const checkOnThisDevice = async () => {
    await verifyCounterPinOffline(pin);
    if (instance !== authSessionInstance()) throw new Error("The signed-in session changed. Try unlocking again.");
  };
  const needsConnection = "PIN verification needs a connection. Reconnect or use the enrolled device unlock.";
  if (!navigator.onLine) {
    if (allowOffline && canVerifyCounterPinOffline()) return checkOnThisDevice();
    throw new Error(needsConnection);
  }
  let result: Awaited<ReturnType<typeof verifyOwnerPin>>;
  try {
    result = await verifyOwnerPin(pin);
  } catch (error) {
    if (!allowOffline || !serverDidNotAnswer(error)) throw error;
    if (canVerifyCounterPinOffline()) return checkOnThisDevice();
    // The browser's own words here are "Failed to fetch", which tells a counter nothing.
    throw new Error(needsConnection);
  }
  if (result?.valid !== true) throw new Error("The server did not verify this PIN. The counter remains locked.");
  if (instance !== authSessionInstance()) {
    throw new Error("The signed-in session changed. Try unlocking again.");
  }
  // Arming the offline verifier happens inside `verifyOwnerPin`, so that every
  // online PIN confirmation counts, not just the ones typed on this screen.
}

/**
 * Get this counter ready to unlock without internet: the server checks the PIN,
 * then this device keeps a verifier for it. Awaits the verifier, which
 * `verifyOwnerPin` only starts, so "done" is never said before it is true.
 */
export async function armOfflineUnlock(pin: string): Promise<void> {
  await verifyCounterPin(pin);
  await rememberCounterPin(pin);
  if (!canVerifyCounterPinOffline()) throw new Error("This browser could not save offline unlock.");
}
