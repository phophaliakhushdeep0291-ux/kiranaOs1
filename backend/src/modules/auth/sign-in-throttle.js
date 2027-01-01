import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import db from "../../db.js";
import { env } from "../../config/env.js";
import { AppError } from "../../middleware/error.js";

/**
 * Wrong passwords, counted per account. The limiter in middleware/security.js
 * counts per IP address, which someone guessing from many addresses never fills.
 *
 * After MAX_FAILURES wrong passwords inside one window the account is paused until
 * that window ends. Asking again during a pause neither checks the password nor
 * lengthens the wait.
 *
 * A shop's mobile number is printed on its bills, so anyone can cause a pause. It
 * therefore must not reach the owner's own counter: a device that has signed in to
 * the shop before has a count of its own, and strangers share the other one.
 */
export const MAX_FAILURES = 10;
export const WINDOW_MS = 15 * 60_000;

// Checked when no account matches, so a missing account takes as long to refuse
// as a real one.
const absentAccountHash = bcrypt.hash(crypto.randomUUID(), 10);

// Keyed with the server secret: a plain hash of a mobile number can be reversed by
// trying every number.
const keyFor = (...parts) => crypto.createHmac("sha256", env.JWT_SECRET).update(JSON.stringify(["sign-in", ...parts])).digest("hex");
const accountKey = ({ kind, value }) => keyFor("account", kind, value);
// The password hash is part of these two, so changing the password starts them afresh.
const deviceKey = (user, deviceId) => keyFor("device", user.id, deviceId, user.passwordHash);
const signedInKey = (user) => keyFor("signed-in", user.id, user.passwordHash);

/**
 * Count one attempt BEFORE checking its password. Counting afterwards would let a
 * burst of simultaneous guesses all through on the same reading. Each statement is
 * atomic by itself, so this holds across API instances and on both databases.
 */
async function spend(key) {
  for (;;) {
    const now = new Date();
    const live = { id: key, windowEndsAt: { gt: now } };
    const current = await db.signInThrottle.findFirst({ where: live });
    if (current?.failures >= MAX_FAILURES) return { key, allowed: false, used: current.failures, endsAt: current.windowEndsAt };
    if (current) {
      const counted = await db.signInThrottle.updateMany({ where: live, data: { failures: { increment: 1 } } });
      if (counted.count === 0) continue; // The window ended or was cleared in between.
      const row = await db.signInThrottle.findUnique({ where: { id: key } });
      if (!row) continue;
      return { key, allowed: row.failures <= MAX_FAILURES, used: row.failures, endsAt: row.windowEndsAt };
    }
    await db.signInThrottle.deleteMany({ where: { windowEndsAt: { lte: now } } });
    const endsAt = new Date(now.getTime() + WINDOW_MS);
    try {
      await db.signInThrottle.create({ data: { id: key, failures: 1, windowEndsAt: endsAt } });
      return { key, allowed: true, used: 1, endsAt };
    } catch (error) {
      if (error?.code !== "P2002") throw error; // Another attempt opened the window first.
    }
  }
}

// Give back this attempt only. Clearing the whole count would hand a reset to
// anyone who registers their own shop on the victim's number and signs in to it.
const refund = (key) => db.signInThrottle.updateMany({ where: { id: key, failures: { gt: 0 } }, data: { failures: { decrement: 1 } } });
const clear = (key) => db.signInThrottle.deleteMany({ where: { id: key } });

function pausedError(counts) {
  const endsAt = Math.min(...counts.map((count) => count.endsAt.getTime()));
  const retryAfterSeconds = Math.max(1, Math.ceil((endsAt - Date.now()) / 1000));
  const error = new AppError(
    `Too many wrong passwords. Try again in ${Math.ceil(retryAfterSeconds / 60)} min, or reset it by email and sign in with that email.`,
    429,
    "SIGN_IN_PAUSED",
  );
  error.publicData = { retryAfterSeconds };
  return error;
}

/**
 * Which of `users` accept this password. Throws SIGN_IN_PAUSED when none of them
 * may be checked, or when this was the last wrong password allowed.
 */
export async function usersAcceptingPassword({ loginId, users, password, deviceId }) {
  const known = await db.device.findMany({
    // Always asked, so a missing account does the same work as a real one.
    where: { deviceId: deviceId ?? "", shopId: { in: ["", ...users.map((user) => user.shopId)] }, status: { in: ["active", "logged_out"] } },
    select: { shopId: true },
  });
  const knownShops = new Set(known.map((device) => device.shopId));
  const keyOf = (user) => (knownShops.has(user.shopId) ? deviceKey(user, deviceId) : accountKey(loginId));

  const counts = new Map();
  for (const key of new Set(users.length ? users.map(keyOf) : [accountKey(loginId)])) counts.set(key, await spend(key));
  const all = [...counts.values()];
  if (!all.some((count) => count.allowed)) throw pausedError(all);

  const checked = users.filter((user) => counts.get(keyOf(user)).allowed);
  const matches = await Promise.all(checked.length
    ? checked.map((user) => bcrypt.compare(password, user.passwordHash))
    : [bcrypt.compare(password, await absentAccountHash)]);
  const accepted = checked.filter((_, index) => matches[index]);

  for (const { key } of all) {
    const behind = users.filter((user) => keyOf(user) === key);
    // A count is only given back when EVERY account behind it took the password.
    // Otherwise a guess at one shop would be free whenever it opened another.
    if (behind.length === 0 || !behind.every((user) => accepted.includes(user))) continue;
    await (key === accountKey(loginId) ? refund(key) : clear(key));
  }
  if (accepted.length === 0 && all.every((count) => count.used >= MAX_FAILURES)) throw pausedError(all);
  return accepted;
}

/** The current password asked of someone already signed in, before a sensitive change. */
export async function confirmCurrentPassword(user, password) {
  const count = await spend(signedInKey(user));
  if (!count.allowed) throw pausedError([count]);
  if (typeof password === "string" && password && await bcrypt.compare(password, user.passwordHash)) {
    await clear(count.key);
    return true;
  }
  if (count.used >= MAX_FAILURES) throw pausedError([count]);
  return false;
}

/**
 * A reset link proves control of this email address, so sign-in with it opens at
 * once. The mobile number's count stays: the link proves nothing about that number.
 */
export async function clearEmailPause(email) {
  if (email) await clear(accountKey({ kind: "email", value: email }));
}
