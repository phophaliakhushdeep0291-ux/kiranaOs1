import { assertUaeRegistration, normalizeUaeMobile } from "../shops/market-policy.js";
import { assertLiveMarket, accountingMarketSnapshot, settingsWithMarketPolicy } from "../shops/market-policy.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import db from "../../db.js";
import { env } from "../../config/env.js";
import { isWriteConflict, serializableTransaction } from "../../lib/transactions.js";
import { signToken } from "../../middleware/auth.js";
import { permissionsForRole } from "../../core/permissions/rbac.js";
import { AppError } from "../../middleware/error.js";
import { canAddStaff, requireFeatureAccess } from "../feature-gates/featureGate.service.js";
import { AUDIT_MODULES, createAuditLog } from "../audit/audit.service.js";
import { completeDeviceReplacement, createDeviceBoundLoginSession, withDeviceLifecycleTransaction } from "../devices/devices.service.js";
import { sendPasswordResetEmail, sendVerificationEmail } from "../../lib/authEmail.js";
import { verifyGoogleIdToken } from "./google.service.js";
import { assertNewPasswordAllowed } from "./password-policy.js";
import { assertBusinessTypeOffered, settingsForBusinessType } from "../shops/businessProfiles.js";

const REFRESH_TOKEN_BYTES = 48;
const REFRESH_TOKEN_TTL_DAYS = 30;
const AUTH_TOKEN_BYTES = 32;
const EMAIL_VERIFICATION_TTL_HOURS = 24;
const PASSWORD_RESET_TTL_MINUTES = 30;
const staffInviteLocks = new Map();

async function writeRequiredAuthAudit(client, entry) {
  const audit = await createAuditLog({ module: AUDIT_MODULES.AUTH, ...entry, client });
  if (!audit) throw new AppError("Authentication change could not be audited", 503, "AUTH_AUDIT_WRITE_FAILED");
  return audit;
}

function usesPostgresDatabase() {
  return /^postgres(?:ql)?:\/\//i.test(env.DATABASE_URL || "");
}

async function withProcessStaffInviteLock(shopId, work) {
  const previous = staffInviteLocks.get(shopId) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  staffInviteLocks.set(shopId, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (staffInviteLocks.get(shopId) === tail) staffInviteLocks.delete(shopId);
  }
}

async function withStaffInviteTransaction(shopId, work) {
  return withProcessStaffInviteLock(shopId, () => db.$transaction(async (tx) => {
    if (usesPostgresDatabase()) {
      await tx.$queryRawUnsafe(
        "SELECT pg_advisory_xact_lock(hashtext($1))::text AS lock_result",
        `staff-invite:${shopId}`,
      );
    }
    return work(tx);
  }));
}

/**
 * How long after a registration a repeat of the SAME registration is treated as
 * the same one rather than a second shop.
 *
 * Long enough to cover a slow first attempt that the client gave up on and sent
 * again; short enough that a genuine second shop opened by the same owner, with
 * the same name and number, is never folded into the first.
 */
const REGISTRATION_REPLAY_WINDOW_MS = 2 * 60 * 1000;

/**
 * The same registration arriving twice must not open two shops.
 *
 * The submit button is already disabled while the request is in flight, so a
 * double click is not the path. A slow request that the client abandons and
 * retries is: the first attempt had already committed its shop, and the retry
 * opened a second one. The owner then has two shops with the same name, enters
 * a day's menu into whichever they landed in, and finds the other one empty
 * tomorrow — which reads as lost data rather than a duplicate.
 *
 * The password is checked before any shop is handed back, so this can only ever
 * return a shop to the person who just created it. Someone else registering the
 * same name and number seconds later fails the comparison and gets their own
 * shop, exactly as before.
 */
async function findReplayedRegistration({ shopName, mobile, password }) {
  const since = new Date(Date.now() - REGISTRATION_REPLAY_WINDOW_MS);
  const candidates = await db.user.findMany({
    where: { mobile, role: "owner", createdAt: { gte: since }, disabledAt: null, shop: { name: shopName } },
    include: { shop: true },
    orderBy: { createdAt: "asc" },
  });
  for (const candidate of candidates) {
    if (!candidate.shop || !candidate.passwordHash) continue;
    if (await bcrypt.compare(password, candidate.passwordHash)) return candidate;
  }
  return null;
}

export async function registerShop({ shopName, ownerName, city, address, mobile, email, password, ownerPin, gstNumber, phone, businessType, countryCode, currencyCode, vatRegistered = false, taxRegistrationNumber }, reqMeta = {}) {
  assertLiveMarket(countryCode, currencyCode);
  assertUaeRegistration({ countryCode, vatRegistered, taxRegistrationNumber });
  if (countryCode === "AE" && businessType !== "kirana") throw new AppError("The UAE pilot supports retail only", 422, "UAE_RETAIL_ONLY");
  assertBusinessTypeOffered(businessType);

  const replayed = await findReplayedRegistration({ shopName, mobile, password });
  if (replayed && accountingMarketSnapshot(replayed.shop).countryCode === (countryCode ?? "IN")) {
    // Same registration, second delivery. Hand back the shop that already exists
    // rather than opening another, and issue a fresh session so the caller is
    // signed in exactly as a first delivery would have left them.
    const auth = await issueAuthResponse(replayed, replayed.shop, { ...reqMeta, loginMethod: "registration" });
    return { ...auth, emailVerification: null };
  }

  // After the replay check: a resent registration signs in to the shop it made.
  assertNewPasswordAllowed(password, [shopName, ownerName, mobile, email, phone]);

  // Mobile numbers are unique per shop, not globally. The same owner/staff mobile
  // may legitimately exist in multiple shop tenants; login handles that safely.
  const passwordHash = await bcrypt.hash(password, 10);
  const pinHash = ownerPin ? await bcrypt.hash(ownerPin, 10) : null;
  const normalizedEmail = normalizeEmail(email);

  const result = await db.$transaction(async (tx) => {
    const shop = await tx.shop.create({
      data: {
        ...accountingMarketSnapshot({ countryCode, currencyCode }),
        vatRegistered, taxRegistrationNumber,
        name: shopName,
        ownerName,
        city,
        address,
        gstNumber,
        // A kirana's counter number IS the owner's mobile. Registration only asks
        // for one number, so a shop that does not state a separate landline starts
        // with its owner's — otherwise every new shop prints bills with no contact
        // on them and the setup checklist demands a field signup already collected.
        phone: phone || mobile,
        settingsJson: JSON.stringify(settingsWithMarketPolicy(settingsForBusinessType(businessType), {}, { countryCode, currencyCode })),
      },
    });
    const user = await tx.user.create({
      data: { shopId: shop.id, name: ownerName, mobile, email: normalizedEmail, passwordHash, pinHash, role: "owner" },
    });
    await writeRequiredAuthAudit(tx, {
      shopId: shop.id,
      userId: user.id,
      action: "SHOP_REGISTERED",
      entityType: "shop",
      entityId: shop.id,
      after: { shopId: shop.id, ownerUserId: user.id, businessType },
      metadata: { loginIdentifier: normalizedEmail ? "email" : "mobile" },
      req: auditReqShim(reqMeta),
    });
    return { shop, user };
  });

  let auth;
  try {
    auth = await issueAuthResponse(result.user, result.shop, { ...reqMeta, loginMethod: "registration" });
  } catch (error) {
    // A registration that cannot establish its first audited session must not
    // leave a hidden shop which the user then duplicates on retry.
    await rollbackNewRegistration(result.shop.id, result.user.id).catch((rollbackError) => {
      console.error("Registration rollback failed", rollbackError);
    });
    throw error;
  }

  let emailVerification = null;
  if (normalizedEmail) {
    emailVerification = await createAndSendAuthToken({
      user: result.user,
      shop: result.shop,
      type: "email_verification",
      ttlMs: EMAIL_VERIFICATION_TTL_HOURS * 60 * 60 * 1000,
    });
  }
  return { ...auth, emailVerification };
}

async function rollbackNewRegistration(shopId, userId) {
  await serializableTransaction(async (tx) => {
    await tx.deviceLicense.deleteMany({ where: { shopId } });
    await tx.session.deleteMany({ where: { shopId } });
    await tx.deviceReplacementChallenge.deleteMany({ where: { shopId } });
    await tx.device.deleteMany({ where: { shopId } });
    await tx.authToken.deleteMany({ where: { shopId } });
    await tx.auditLog.deleteMany({ where: { shopId } });
    await tx.user.deleteMany({ where: { id: userId, shopId } });
    await tx.shop.delete({ where: { id: shopId } });
  });
}

export async function login({ mobile, email, identifier, password, shopId }, reqMeta = {}) {
  const loginId = normalizeLoginIdentifier({ mobile, email, identifier });
  if (!loginId) throw new AppError("Mobile number or email is required", 400, "LOGIN_IDENTIFIER_REQUIRED");

  const users = await db.user.findMany({
    where: {
      [loginId.kind]: loginId.value,
      disabledAt: null,
      ...(shopId ? { shopId } : {}),
    },
    include: { shop: true },
    orderBy: { createdAt: "asc" },
  });

  if (users.length === 0) throw new AppError("Invalid credentials", 401);

  const passwordMatches = await Promise.all(
    users.map((user) => bcrypt.compare(password, user.passwordHash))
  );
  const matchingUsers = users.filter((_, index) => passwordMatches[index]);

  if (matchingUsers.length === 0) throw new AppError("Invalid credentials", 401);

  if (!shopId && matchingUsers.length > 1) {
    const err = new AppError("Multiple shops found for this mobile. Please select a shop to continue.", 409);
    err.code = "SHOP_SELECTION_REQUIRED";
    err.publicData = {
      shops: matchingUsers.map((u) => ({ id: u.shop.id, name: u.shop.name, city: u.shop.city })),
    };
    throw err;
  }

  const user = matchingUsers[0];

  return issueAuthResponse(user, user.shop, reqMeta);
}

/**
 * Google sign-in. The token is verified against Google's certs (audience = our
 * client id, verified email required). Accounts match by previously linked
 * googleSub first, else by verified email — the first Google sign-in on an
 * email/password account links it permanently. Brand-new Google users are told
 * to register (the normal form, prefilled client-side), so every account keeps
 * a password and stays usable when Google is unreachable. Multi-shop emails get
 * the same SHOP_SELECTION_REQUIRED retry contract as password login.
 */
export async function googleLogin({ credential, shopId }, reqMeta = {}) {
  const identity = await verifyGoogleIdToken(credential);
  const user = await findGoogleUser(identity, shopId);
  return finishGoogleLogin(user, identity, reqMeta);
}

async function findGoogleUser(identity, shopId) {
  const users = await db.user.findMany({
    where: {
      disabledAt: null,
      OR: [{ googleSub: identity.sub }, { email: identity.email }],
      ...(shopId ? { shopId } : {}),
    },
    include: { shop: true },
    orderBy: { createdAt: "asc" },
  });

  // A user whose email matches but is already linked to a DIFFERENT Google
  // account must not be reachable through this token.
  const linked = users.filter((u) => u.googleSub === identity.sub);
  const candidates = linked.length > 0 ? linked : users.filter((u) => !u.googleSub);

  if (candidates.length === 0) {
    const err = new AppError("No shop account uses this Google account yet. Create your shop first.", 404);
    err.code = "GOOGLE_ACCOUNT_NOT_REGISTERED";
    err.publicData = { email: identity.email, name: identity.name };
    throw err;
  }

  if (!shopId && candidates.length > 1) {
    const err = new AppError("Multiple shops found for this Google account. Please select a shop to continue.", 409);
    err.code = "SHOP_SELECTION_REQUIRED";
    err.publicData = {
      shops: candidates.map((u) => ({ id: u.shop.id, name: u.shop.name, city: u.shop.city })),
    };
    throw err;
  }

  return candidates[0];
}

async function finishGoogleLogin(user, identity, reqMeta) {
  if (user.googleSub !== identity.sub || !user.emailVerifiedAt) {
    const updatedUser = await db.user.update({
      where: { id: user.id },
      data: {
        googleSub: identity.sub,
        // Google already verified this email — no need to make them click our mail too.
        ...(user.emailVerifiedAt ? {} : { emailVerifiedAt: new Date() }),
      },
    });
    user = { ...user, ...updatedUser };
  }

  return issueAuthResponse(user, user.shop, { ...reqMeta, loginMethod: "google" });
}

// Browser approval never creates a browser session or consumes another device
// slot. The originating installation alone can redeem it via the usual login.
export async function approveNativeGoogleIdentity(credential, nonce, shopId) {
  const identity = await verifyGoogleIdToken(credential, nonce);
  const user = await findGoogleUser(identity, shopId);
  return {
    identity, userId: user.id, shopId: user.shopId,
    accountVersion: crypto.createHash("sha256").update(user.passwordHash || "").digest("hex"),
  };
}

export async function completeNativeGoogleLogin(approval, reqMeta) {
  const user = await findGoogleUser(approval.identity, approval.shopId);
  const accountVersion = crypto.createHash("sha256").update(user.passwordHash || "").digest("hex");
  if (user.id !== approval.userId || accountVersion !== approval.accountVersion) {
    throw new AppError("The account changed. Start Google sign-in again in the app.", 401, "NATIVE_LOGIN_ACCOUNT_CHANGED");
  }
  return finishGoogleLogin(user, approval.identity, reqMeta);
}

export async function verifyEmail(token, reqMeta = {}) {
  await serializableTransaction(async (tx) => {
    const authToken = await consumeAuthToken(token, "email_verification", tx);
    const user = await tx.user.findFirst({ where: { id: authToken.userId, shopId: authToken.shopId } });
    if (!user) throw new AppError("User not found", 404, "USER_NOT_FOUND");
    const verifiedAt = new Date();
    await tx.user.update({ where: { id: user.id }, data: { emailVerifiedAt: verifiedAt } });
    await writeRequiredAuthAudit(tx, {
      shopId: authToken.shopId,
      userId: user.id,
      action: "EMAIL_VERIFIED",
      entityType: "user",
      entityId: user.id,
      before: { emailVerifiedAt: user.emailVerifiedAt },
      after: { emailVerifiedAt: verifiedAt },
      req: auditReqShim(reqMeta),
    });
  });
  return { success: true, message: "Email verified successfully" };
}

export async function resendEmailVerification(input) {
  const user = await findUserForAccountEmail(input);
  if (user?.email && !user.emailVerifiedAt) {
    await createAndSendAuthToken({
      user,
      shop: user.shop,
      type: "email_verification",
      ttlMs: EMAIL_VERIFICATION_TTL_HOURS * 60 * 60 * 1000,
    });
  }
  return genericEmailSecurityResponse();
}

export async function requestPasswordReset(input) {
  const user = await findUserForAccountEmail(input);
  if (user?.email) {
    await createAndSendAuthToken({
      user,
      shop: user.shop,
      type: "password_reset",
      ttlMs: PASSWORD_RESET_TTL_MINUTES * 60 * 1000,
    });
  }
  return genericEmailSecurityResponse();
}

export async function resetPassword({ token, newPassword }, reqMeta = {}) {
  const passwordHash = await bcrypt.hash(newPassword, 10);
  await serializableTransaction(async (tx) => {
    const authToken = await consumeAuthToken(token, "password_reset", tx);
    // Inside the transaction, so a refused password leaves the emailed link usable.
    await assertPasswordSuits(await tx.user.findUnique({ where: { id: authToken.userId } }), newPassword, tx);
    await tx.user.update({ where: { id: authToken.userId }, data: { passwordHash } });
    const revokedAt = new Date();
    const revoked = await tx.session.updateMany({
      where: { userId: authToken.userId, shopId: authToken.shopId, revokedAt: null },
      data: { revokedAt, revokedReason: "PASSWORD_RESET" },
    });
    await writeRequiredAuthAudit(tx, {
      shopId: authToken.shopId,
      userId: authToken.userId,
      action: "PASSWORD_RESET_COMPLETED",
      entityType: "user",
      entityId: authToken.userId,
      metadata: { sessionsRevoked: revoked.count, authTokenId: authToken.id },
      req: auditReqShim(reqMeta),
    });
  });
  return { success: true, sessionsRevoked: true };
}

export async function refreshSession(refreshToken, reqMeta = {}) {
  const parsed = parseRefreshToken(refreshToken);
  if (!parsed) throw new AppError("Invalid refresh token", 401);

  const session = await db.session.findFirst({
    where: {
      id: parsed.sessionId,
      revokedAt: null,
      expiresAt: { gt: new Date() },
    },
    include: { user: { include: { shop: true } }, device: true },
  });

  if (!session) throw new AppError("Invalid or expired refresh token", 401);
  if (session.user?.disabledAt) {
    await revokeSession(session.id, "USER_DISABLED");
    const err = new AppError("User account is disabled", 401);
    err.code = "USER_DISABLED";
    throw err;
  }

  if (session.device) {
    if (["revoked", "removed"].includes(session.device.status)) {
      await revokeSessionFamily(session, "DEVICE_REVOKED");
      throw new AppError("This device was removed from the shop.", 401, "DEVICE_SESSION_REVOKED");
    }
    if (session.device.status === "blocked") {
      await revokeSessionFamily(session, "DEVICE_BLOCKED");
      throw new AppError("This device has been blocked by the shop owner.", 403, "DEVICE_BLOCKED");
    }
    if (session.device.status !== "active") {
      await revokeSessionFamily(session, "DEVICE_LOGGED_OUT");
      throw new AppError("This device is not signed in.", 401, "DEVICE_SESSION_REVOKED");
    }
    if (session.deviceSessionVersion !== null && session.deviceSessionVersion !== session.device.sessionVersion) {
      await revokeSessionFamily(session, "DEVICE_SESSION_VERSION_CHANGED");
      throw new AppError("This device session is no longer valid.", 401, "DEVICE_SESSION_REVOKED");
    }
  } else if (session.deviceRecordId) {
    await revokeSessionFamily(session, "DEVICE_RECORD_MISSING");
    throw new AppError("This device is no longer registered.", 401, "DEVICE_SESSION_REVOKED");
  }

  const ok = await bcrypt.compare(parsed.secret, session.refreshTokenHash);
  if (!ok) {
    // A refresh token for this session id was presented but the secret no longer
    // matches. That usually means a rotated refresh token was reused. Revoke the
    // session to avoid silently allowing token replay races.
    await revokeSessionFamily(session, "REFRESH_TOKEN_REUSED");
    throw new AppError("Refresh token reuse detected", 401, "REFRESH_TOKEN_REUSED");
  }

  const nextSecret = createRefreshSecret();
  const nextRefreshToken = formatRefreshToken(session.id, nextSecret);
  const refreshTokenHash = await bcrypt.hash(nextSecret, 10);
  const nextDeviceId = normalizeDeviceId(reqMeta.deviceId) ?? session.deviceId ?? null;
  if (nextDeviceId && nextDeviceId !== session.deviceId) {
    if (session.deviceId) {
      const err = new AppError("This login session belongs to another device", 403);
      err.code = "SESSION_DEVICE_MISMATCH";
      throw err;
    }
    throw new AppError("Legacy unbound sessions cannot move to another device. Please sign in again.", 401, "DEVICE_SESSION_REAUTH_REQUIRED");
  }

  const rotated = await db.session.updateMany({
    where: { id: session.id, refreshTokenHash: session.refreshTokenHash, revokedAt: null },
    data: {
      deviceId: nextDeviceId,
      refreshTokenHash,
      userAgent: reqMeta.userAgent ?? session.userAgent,
      ipAddress: reqMeta.ipAddress ?? session.ipAddress,
      expiresAt: refreshExpiryDate(),
      lastUsedAt: new Date(),
    },
  });
  if (rotated.count !== 1) {
    await revokeSessionFamily(session, "REFRESH_TOKEN_REUSED");
    throw new AppError("Refresh token reuse detected", 401, "REFRESH_TOKEN_REUSED");
  }

  const accessToken = signDeviceAccessToken(session.user, session, session.device);

  return {
    accessToken,
    token: accessToken,
    refreshToken: nextRefreshToken,
    user: sanitizeUser(session.user),
    shop: session.user.shop,
  };
}

export async function logout(refreshToken, user = null) {
  const startedAt = Date.now();
  const parsed = parseRefreshToken(refreshToken);
  if (!parsed) return { success: true, message: "Logged out" };

  const where = { id: parsed.sessionId };
  const session = await db.session.findFirst({ where });

  if (!session || session.revokedAt) {
    return { success: true, message: "Logged out" };
  }

  if (user?.userId && session.userId !== user.userId) {
    throw new AppError("Invalid refresh token", 401);
  }

  const ok = await bcrypt.compare(parsed.secret, session.refreshTokenHash);
  if (!ok) throw new AppError("Invalid refresh token", 401);

  const revokedAt = new Date();
  const result = await withDeviceLifecycleTransaction(session.shopId, async (tx) => {
    const revoked = await tx.session.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { revokedAt, revokedReason: "LOGOUT" },
    });
    if (!session.deviceId || revoked.count === 0) {
      const noDeviceResult = { revokedSessions: revoked.count, remainingDeviceSessions: null, deviceStatus: null };
      if (revoked.count === 1) {
        await writeRequiredAuthAudit(tx, {
          shopId: session.shopId,
          userId: session.userId,
          deviceId: session.deviceId ?? null,
          action: "LOGOUT",
          entityType: "session",
          entityId: session.id,
          metadata: noDeviceResult,
          durationMs: Date.now() - startedAt,
        });
      }
      return noDeviceResult;
    }

    const remainingDeviceSessions = await tx.session.count({
      where: {
        shopId: session.shopId,
        deviceId: session.deviceId,
        revokedAt: null,
        expiresAt: { gt: revokedAt },
      },
    });
    let deviceStatus = "active";
    if (remainingDeviceSessions === 0) {
      await tx.device.updateMany({
        where: { shopId: session.shopId, deviceId: session.deviceId, status: "active" },
        data: { status: "logged_out", lastActiveAt: revokedAt, lastSeenAt: revokedAt },
      });
      deviceStatus = "logged_out";
    }
    const logoutResult = { revokedSessions: revoked.count, remainingDeviceSessions, deviceStatus };
    await writeRequiredAuthAudit(tx, {
      shopId: session.shopId,
      userId: session.userId,
      deviceId: session.deviceId ?? null,
      action: "LOGOUT",
      entityType: "session",
      entityId: session.id,
      metadata: logoutResult,
      durationMs: Date.now() - startedAt,
    });
    return logoutResult;
  });

  // §2 audit: logged here rather than in the controller so the entry only fires
  // for a session that was actually revoked (a replayed/expired token returns
  // early above and must not look like a fresh logout on the timeline).
  return { success: true, message: "Logged out", ...result };
}

export async function replaceDeviceDuringLogin({ replacementToken, targetDeviceId, ownerPin }, reqMeta = {}) {
  const refreshSecret = createRefreshSecret();
  const refreshTokenHash = await bcrypt.hash(refreshSecret, 10);
  const tokenFamily = crypto.randomUUID();
  const result = await completeDeviceReplacement({
    replacementToken,
    targetDeviceId,
    ownerPin,
    reqMeta,
    sessionData: { refreshTokenHash, tokenFamily, userAgent: reqMeta.userAgent, ipAddress: reqMeta.ipAddress, expiresAt: refreshExpiryDate() },
  });
  const accessToken = signDeviceAccessToken(result.user, result.session, result.device);
  return {
    accessToken,
    token: accessToken,
    refreshToken: formatRefreshToken(result.session.id, refreshSecret),
    shop: result.shop,
    user: sanitizeUser(result.user),
    replacement: { removedDeviceName: result.removedDeviceName, registeredDeviceName: result.device.deviceName },
  };
}

export async function getMe(userId, shopId) {
  const user = await db.user.findFirst({ where: { id: userId, shopId, disabledAt: null }, include: { shop: true } });
  if (!user) throw new AppError("User not found", 404);

  return {
    user: sanitizeUser(user),
    shop: user.shop,
  };
}

// ── PIN management ──────────────────────────────────────────

export async function setPin(userId, shopId, pin, reqMeta = {}, currentPassword) {
  const user = await db.user.findFirst({ where: { id: userId, shopId, disabledAt: null } });
  if (!user) throw new AppError("User not found", 404);
  if (user.role !== "owner") throw new AppError("Only owner can set a PIN", 403);
  if (typeof currentPassword !== "string" || !currentPassword || !await bcrypt.compare(currentPassword, user.passwordHash)) {
    throw new AppError("Current login password is incorrect", 403, "OWNER_REAUTH_FAILED");
  }

  const pinHash = await bcrypt.hash(pin, 10);
  const credentialsChanged = () => new AppError("Owner credentials changed. Try again.", 409, "OWNER_CREDENTIALS_CHANGED");
  try {
    await serializableTransaction(async (tx) => {
      // Password resets, disabled owners and simultaneous PIN changes revoke
      // an older check. Check the credential versions inside the write transaction.
      const changed = await tx.user.updateMany({
        where: { id: userId, shopId, role: "owner", disabledAt: null, passwordHash: user.passwordHash, pinHash: user.pinHash },
        data: { pinHash },
      });
      if (changed.count !== 1) throw credentialsChanged();
      await writeRequiredAuthAudit(tx, {
        shopId,
        userId,
        action: user.pinHash ? "PIN_CHANGED" : "PIN_SET",
        entityType: "user",
        entityId: userId,
        metadata: { previouslyConfigured: Boolean(user.pinHash) },
        req: auditReqShim(reqMeta),
      });
    });
  } catch (error) {
    // SQLite serializes writers, so the losing change reaches the guarded
    // update and matches no row. PostgreSQL instead aborts the losing
    // Serializable transaction (P2034); the retry then reaches the same
    // guard, still holding the credential version read above. A conflict that
    // outlasts the retries is treated the same way: this request checked a
    // credential version that is no longer safe to rely on.
    if (isWriteConflict(error)) throw credentialsChanged();
    throw error;
  }
  return { success: true, message: "PIN set successfully" };
}

export async function hasPin(shopId) {
  const owner = await db.user.findFirst({ where: { shopId, role: "owner", disabledAt: null }, select: { pinHash: true } });
  return { hasPin: !!owner?.pinHash };
}

// ── Staff management ────────────────────────────────────────

export async function listStaff(shopId) {
  const users = await db.user.findMany({
    where: { shopId, disabledAt: null },
    select: {
      id: true, name: true, mobile: true, email: true, role: true, disabledAt: true, createdAt: true, updatedAt: true,
      _count: { select: { locationAccess: { where: { active: true } } } },
    },
    orderBy: { createdAt: "asc" },
  });
  return users;
}

async function requireManageableStaff(shopId, staffId, client = db) {
  const staff = await client.user.findFirst({
    where: { id: staffId, shopId, disabledAt: null },
    select: { id: true, name: true, mobile: true, email: true, role: true },
  });
  if (!staff) throw new AppError("Staff member not found", 404, "STAFF_NOT_FOUND");
  if (staff.role === "owner") throw new AppError("Owner location access cannot be restricted", 403, "OWNER_LOCATION_ACCESS_UNRESTRICTED");
  return staff;
}

async function writeRequiredStaffAudit(entry, client) {
  const audit = await createAuditLog({ ...entry, client });
  if (!audit) {
    throw new AppError(
      "Staff access was not changed because its audit record could not be saved",
      503,
      "STAFF_AUDIT_WRITE_FAILED",
    );
  }
  return audit;
}

export async function getStaffLocationAssignments(shopId, staffId) {
  const [staff, locations, assignments] = await Promise.all([
    requireManageableStaff(shopId, staffId),
    db.storeLocation.findMany({ where: { shopId, active: true }, orderBy: [{ isPrimary: "desc" }, { name: "asc" }] }),
    db.userLocationAccess.findMany({ where: { shopId, userId: staffId, active: true } }),
  ]);
  const byLocation = new Map(assignments.map((assignment) => [assignment.locationId, assignment]));
  return {
    staff,
    explicitScope: assignments.length > 0,
    locations: locations.map((location) => {
      const assignment = byLocation.get(location.id);
      return {
        id: location.id,
        code: location.code,
        name: location.name,
        city: location.city,
        isPrimary: location.isPrimary,
        assigned: Boolean(assignment),
        canSell: assignment?.canSell ?? true,
        canPurchase: assignment?.canPurchase ?? false,
        canManageInventory: assignment?.canManageInventory ?? false,
        canTransfer: assignment?.canTransfer ?? false,
      };
    }),
  };
}

export async function setStaffLocationAssignments(shopId, staffId, locations, requestingUserId, reqMeta = {}) {
  await requireFeatureAccess(shopId, "role_based_access");
  const result = await db.$transaction(async (tx) => {
    const staff = await requireManageableStaff(shopId, staffId, tx);
    const locationIds = locations.map((location) => location.locationId);
    const validLocations = await tx.storeLocation.findMany({
      where: { shopId, id: { in: locationIds }, active: true },
      select: { id: true },
    });
    if (validLocations.length !== locationIds.length) {
      throw new AppError("One or more store locations are invalid or inactive", 400, "INVALID_STORE_LOCATION");
    }
    await tx.userLocationAccess.deleteMany({ where: { shopId, userId: staffId } });
    await tx.userLocationAccess.createMany({
      data: locations.map((location) => ({ shopId, userId: staffId, ...location, active: true })),
    });
    await writeRequiredStaffAudit({
      shopId,
      userId: requestingUserId,
      action: "STAFF_LOCATION_ACCESS_UPDATED",
      entityType: "User",
      entityId: staffId,
      metadata: { locations },
      req: reqMeta.req,
    }, tx);
    return { staff, assignedLocationCount: locations.length };
  });
  return { ...result, assignments: await getStaffLocationAssignments(shopId, staffId) };
}

export async function inviteStaff(shopId, { name, mobile, email, password, role = "staff" }, requestingUserId, reqMeta = {}) {
  if (role === "owner") {
    const err = new AppError("Owner role cannot be invited through staff management", 400);
    err.code = "OWNER_ROLE_NOT_INVITABLE";
    throw err;
  }

  const normalizedEmail = normalizeEmail(email);
  const passwordHash = await bcrypt.hash(password, 10);
  const user = await withStaffInviteTransaction(shopId, async (tx) => {
    await requireFeatureAccess(shopId, "staff_login", tx);
    const limit = await canAddStaff(shopId, tx);
    if (!limit.allowed) {
      const err = new AppError("Staff limit exceeded for current plan", 403);
      err.code = "STAFF_LIMIT_EXCEEDED";
      err.meta = limit;
      throw err;
    }

    const existing = await tx.user.findFirst({
      where: {
        shopId,
        disabledAt: null,
        OR: [mobile ? { mobile } : null, normalizedEmail ? { email: normalizedEmail } : null].filter(Boolean),
      },
    });
    if (existing) throw new AppError("A user with this mobile or email already exists in your shop", 409, "STAFF_IDENTITY_EXISTS");
    await assertPasswordSuits({ shopId, name, mobile, email: normalizedEmail }, password, tx);

    const created = await tx.user.create({
      data: { shopId, name, mobile, email: normalizedEmail, passwordHash, role },
    });
    await writeRequiredStaffAudit({
      shopId,
      userId: requestingUserId,
      action: "STAFF_CREATED",
      entityType: "User",
      entityId: created.id,
      metadata: { name: created.name, mobile: created.mobile, email: created.email, role: created.role },
      req: reqMeta.req,
    }, tx);
    return created;
  });
  return sanitizeUser(user);
}

export async function updateStaff(shopId, staffId, input, requestingUserId, reqMeta = {}) {
  await requireFeatureAccess(shopId, "staff_login");
  if (input.role !== undefined) await requireFeatureAccess(shopId, "role_based_access");

  const normalizedEmail = input.email === undefined ? undefined : normalizeEmail(input.email);
  const passwordChanged = input.password !== undefined;
  const data = {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.mobile !== undefined ? { mobile: input.mobile } : {}),
    ...(input.email !== undefined ? { email: normalizedEmail } : {}),
    ...(input.role !== undefined ? { role: input.role } : {}),
    ...(passwordChanged ? { passwordHash: await bcrypt.hash(input.password, 10) } : {}),
  };
  const updated = await db.$transaction(async (tx) => {
    const current = await tx.user.findFirst({ where: { id: staffId, shopId, disabledAt: null } });
    if (!current) throw new AppError("Staff member not found", 404, "STAFF_NOT_FOUND");
    if (current.role === "owner") throw new AppError("Owner account cannot be edited from staff management", 403, "OWNER_NOT_EDITABLE");

    const identityConditions = [
      input.mobile ? { mobile: input.mobile } : null,
      normalizedEmail ? { email: normalizedEmail } : null,
    ].filter(Boolean);
    if (identityConditions.length > 0) {
      const duplicate = await tx.user.findFirst({
        where: { shopId, id: { not: staffId }, disabledAt: null, OR: identityConditions },
        select: { id: true },
      });
      if (duplicate) throw new AppError("A user with this mobile or email already exists in your shop", 409, "STAFF_IDENTITY_EXISTS");
    }

    if (passwordChanged) await assertPasswordSuits({ ...current, ...data }, input.password, tx);

    const changed = await tx.user.update({ where: { id: staffId }, data });
    if (passwordChanged) {
      await tx.session.updateMany({
        where: { userId: staffId, shopId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: "STAFF_PASSWORD_CHANGED" },
      });
    }
    await writeRequiredStaffAudit({
      shopId,
      userId: requestingUserId,
      action: "STAFF_UPDATED",
      entityType: "User",
      entityId: staffId,
      before: { name: current.name, mobile: current.mobile, email: current.email, role: current.role },
      after: { name: changed.name, mobile: changed.mobile, email: changed.email, role: changed.role },
      metadata: { passwordChanged, sessionsRevoked: passwordChanged },
      req: reqMeta.req,
    }, tx);
    return changed;
  });
  return sanitizeUser(updated);
}

export async function updateStaffRole(shopId, staffId, role, requestingUserId, reqMeta = {}) {
  await requireFeatureAccess(shopId, "role_based_access");
  if (role === "owner") {
    const err = new AppError("Owner role changes require a separate owner-transfer flow", 400);
    err.code = "OWNER_ROLE_TRANSFER_REQUIRED";
    throw err;
  }

  const updated = await db.$transaction(async (tx) => {
    const user = await tx.user.findFirst({ where: { id: staffId, shopId, disabledAt: null } });
    if (!user) throw new AppError("Staff member not found", 404);
    if (user.role === "owner") throw new AppError("Owner role cannot be changed from staff management", 403);
    const changed = await tx.user.update({ where: { id: staffId }, data: { role } });
    await writeRequiredStaffAudit({
      shopId,
      userId: requestingUserId,
      action: "STAFF_ROLE_UPDATED",
      entityType: "User",
      entityId: staffId,
      before: { role: user.role },
      after: { role: changed.role },
      req: reqMeta.req,
    }, tx);
    return changed;
  });
  return sanitizeUser(updated);
}

export async function removeStaff(shopId, staffId, requestingUserId, reqMeta = {}) {
  const disabledAt = new Date();
  return db.$transaction(async (tx) => {
    await requireFeatureAccess(shopId, "staff_login", tx);
    const user = await tx.user.findFirst({ where: { id: staffId, shopId, disabledAt: null } });
    if (!user) throw new AppError("Staff member not found", 404);
    if (user.id === requestingUserId) throw new AppError("Cannot remove yourself", 400);
    if (user.role === "owner") throw new AppError("Cannot remove the owner", 403);

    await tx.session.updateMany({
      where: { userId: staffId, shopId, revokedAt: null },
      data: { revokedAt: disabledAt, revokedReason: "STAFF_DISABLED" },
    });
    await tx.user.update({
      where: { id: staffId },
      data: {
        disabledAt,
        // Free mobile/email unique slots so the shop can invite the same person
        // again later without breaking historical audit references to userId.
        mobile: null,
        email: null,
      },
    });
    await writeRequiredStaffAudit({
      shopId,
      userId: requestingUserId,
      action: "STAFF_DISABLED",
      entityType: "User",
      entityId: staffId,
      metadata: { removedRole: user.role, removedAt: disabledAt.toISOString() },
      req: reqMeta.req,
    }, tx);
    return { success: true, disabledAt };
  });
}

export async function changePassword(userId, shopId, { currentPassword, newPassword }, reqMeta = {}) {
  const user = await db.user.findFirst({ where: { id: userId, shopId, disabledAt: null } });
  if (!user) throw new AppError("User not found", 404);

  const ok = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!ok) throw new AppError("Current password is incorrect", 401);
  await assertPasswordSuits(user, newPassword);

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await serializableTransaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { passwordHash } });
    const revoked = await tx.session.updateMany({
      where: { userId, shopId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: "PASSWORD_CHANGED" },
    });
    await writeRequiredAuthAudit(tx, {
      shopId,
      userId,
      action: "PASSWORD_CHANGED",
      entityType: "user",
      entityId: userId,
      metadata: { sessionsRevoked: revoked.count },
      req: auditReqShim(reqMeta),
    });
  });
  return { success: true, sessionsRevoked: true };
}

// ── Helpers ─────────────────────────────────────────────────

/** Refuse a new password that is common, or built from this person's or shop's own details. */
async function assertPasswordSuits(user, password, client = db) {
  const shop = await client.shop.findUnique({ where: { id: user.shopId }, select: { name: true, ownerName: true, phone: true } });
  assertNewPasswordAllowed(password, [user.name, user.mobile, user.email, shop?.name, shop?.ownerName, shop?.phone]);
}

async function issueAuthResponse(user, shop, reqMeta = {}) {
  // §2 requires a duration on every event. Sign-in cost is also a real support
  // signal — bcrypt plus device-binding is the slowest thing on this path.
  const startedAt = Date.now();
  const deviceId = normalizeDeviceId(reqMeta.deviceId);
  // Fail closed in production: without a device id the per-plan device cap can't be
  // enforced (a null-device session isn't counted), so a client could bypass the limit
  // simply by omitting the header. The app always sends x-device-id, so requiring it in
  // production only blocks unsupported/bypassing clients. Dev/test stay lenient.
  if (!deviceId && env.NODE_ENV === "production") {
    throw new AppError("A device id is required to sign in. Please reload the app and try again.", 400, "DEVICE_ID_REQUIRED");
  }
  const refreshSecret = createRefreshSecret();
  const refreshTokenHash = await bcrypt.hash(refreshSecret, 10);
  const tokenFamily = crypto.randomUUID();
  const sessionData = {
    refreshTokenHash,
    tokenFamily,
    userAgent: reqMeta.userAgent,
    ipAddress: reqMeta.ipAddress,
    expiresAt: refreshExpiryDate(),
  };
  const bound = deviceId
    ? await createDeviceBoundLoginSession({ user, reqMeta, sessionData })
    : await serializableTransaction(async (tx) => {
        const session = await tx.session.create({ data: { ...sessionData, userId: user.id, shopId: user.shopId } });
        await writeRequiredAuthAudit(tx, {
          shopId: user.shopId,
          userId: user.id,
          deviceId: null,
          action: "LOGIN",
          entityType: "user",
          entityId: user.id,
          metadata: { role: user.role, method: reqMeta.loginMethod ?? "password", sessionId: session.id },
          durationMs: Date.now() - startedAt,
          req: auditReqShim(reqMeta),
        });
        return { device: null, session };
      });
  const { device, session } = bound;
  const accessToken = signDeviceAccessToken(user, session, device);

  // §2 audit: every sign-in lands on the timeline regardless of which door it
  // came through (password, Google, shop-selection retry) — this is the single
  // choke point all of them funnel into.
  return {
    accessToken,
    token: accessToken, // Backward compatibility for existing frontend/API clients.
    refreshToken: formatRefreshToken(session.id, refreshSecret),
    shop,
    user: sanitizeUser(user),
  };
}

/**
 * Auth services receive a flattened `reqMeta` rather than the Express request,
 * so shape it back into the minimal object `createAuditLog` reads for the
 * spec's IP / user-agent / device columns.
 */
function auditReqShim(reqMeta = {}) {
  return {
    ip: reqMeta.ipAddress ?? null,
    headers: {
      "user-agent": reqMeta.userAgent ?? undefined,
      "x-device-id": reqMeta.deviceId ?? undefined,
    },
  };
}

function signDeviceAccessToken(user, session, device) {
  return signToken({
    userId: user.id,
    shopId: user.shopId,
    role: user.role,
    sessionId: session.id,
    deviceRecordId: device?.id ?? session.deviceRecordId ?? null,
    deviceId: device?.deviceId ?? session.deviceId ?? null,
    sessionVersion: device?.sessionVersion ?? session.deviceSessionVersion ?? null,
    tokenType: "ACCESS",
  });
}

function normalizeDeviceId(deviceId) {
  if (typeof deviceId !== "string" || !deviceId.trim()) return null;
  const normalized = deviceId.trim();
  if (normalized.length < 3 || normalized.length > 128) {
    throw new AppError("Device id must be between 3 and 128 characters.", 400, "DEVICE_ID_INVALID");
  }
  return normalized;
}

function normalizeEmail(email) {
  return typeof email === "string" && email.trim() ? email.trim().toLowerCase() : null;
}

function normalizeLoginIdentifier({ mobile, email, identifier }) {
  const normalizedEmail = normalizeEmail(email);
  if (normalizedEmail) return { kind: "email", value: normalizedEmail };
  if (typeof mobile === "string" && mobile.trim()) return { kind: "mobile", value: mobile.trim() };
  if (typeof identifier !== "string" || !identifier.trim()) return null;
  const raw = identifier.trim();
  if (raw.includes("@")) return { kind: "email", value: raw.toLowerCase() };
  const uaeMobile = normalizeUaeMobile(raw);
  if (uaeMobile) return { kind: "mobile", value: uaeMobile };
  const normalizedMobile = raw.replace(/[\s\-()]/g, "").replace(/^\+91/, "").replace(/^91(?=\d{10}$)/, "");
  if (/^[6-9]\d{9}$/.test(normalizedMobile)) return { kind: "mobile", value: normalizedMobile };
  return null;
}

async function findUserForAccountEmail(input = {}) {
  const loginId = normalizeLoginIdentifier(input);
  if (!loginId) return null;
  const users = await db.user.findMany({
    where: {
      [loginId.kind]: loginId.value,
      disabledAt: null,
      ...(input.shopId ? { shopId: input.shopId } : {}),
    },
    include: { shop: true },
    orderBy: { createdAt: "asc" },
  });
  if (users.length !== 1) return null;
  return users[0];
}

async function createAndSendAuthToken({ user, shop, type, ttlMs }) {
  if (!user.email) return { sent: false, reason: "missing_email" };
  const rawToken = crypto.randomBytes(AUTH_TOKEN_BYTES).toString("base64url");
  const tokenHash = hashAuthToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMs);
  await db.$transaction(async (tx) => {
    await tx.authToken.updateMany({
      where: { userId: user.id, type, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    await tx.authToken.create({
      data: {
        userId: user.id,
        shopId: shop.id,
        type,
        tokenHash,
        sentToEmail: user.email,
        expiresAt,
      },
    });
  });

  const emailResult = type === "password_reset"
    ? await sendPasswordResetEmail({ to: user.email, name: user.name, token: rawToken })
    : await sendVerificationEmail({ to: user.email, name: user.name, token: rawToken });

  return {
    sent: !!emailResult.delivered,
    provider: emailResult.provider,
    ...(env.NODE_ENV !== "production" && emailResult.devLink ? { devLink: emailResult.devLink } : {}),
  };
}

async function consumeAuthToken(rawToken, type, client = db) {
  const tokenHash = hashAuthToken(rawToken);
  const authToken = await client.authToken.findFirst({
    where: {
      tokenHash,
      type,
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  if (!authToken) {
    const err = new AppError("This link is invalid or expired. Please request a new one.", 400);
    err.code = "AUTH_TOKEN_INVALID_OR_EXPIRED";
    throw err;
  }
  await client.authToken.update({
    where: { id: authToken.id },
    data: { consumedAt: new Date() },
  });
  return authToken;
}

function hashAuthToken(token) {
  return crypto.createHash("sha256").update(String(token || ""), "utf8").digest("hex");
}

function genericEmailSecurityResponse() {
  return {
    success: true,
    message: "If an account with a verified email exists, we sent a secure link.",
  };
}

function createRefreshSecret() {
  return crypto.randomBytes(REFRESH_TOKEN_BYTES).toString("base64url");
}

function formatRefreshToken(sessionId, secret) {
  return `${sessionId}.${secret}`;
}

async function revokeSession(sessionId, reason) {
  await db.session.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
}

async function revokeSessionFamily(session, reason) {
  const where = session.tokenFamily
    ? { shopId: session.shopId, tokenFamily: session.tokenFamily, revokedAt: null }
    : { id: session.id, revokedAt: null };
  await db.session.updateMany({ where, data: { revokedAt: new Date(), revokedReason: reason } });
}

function parseRefreshToken(refreshToken) {
  if (!refreshToken || typeof refreshToken !== "string") return null;
  const [sessionId, ...secretParts] = refreshToken.split(".");
  const secret = secretParts.join(".");
  if (!sessionId || !secret) return null;
  return { sessionId, secret };
}

function refreshExpiryDate() {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + REFRESH_TOKEN_TTL_DAYS);
  return expiresAt;
}

function sanitizeUser(user) {
  const { passwordHash, pinHash, shop, sessions, ...safe } = user;
  // What this login may do, from the role catalogue. The till reads this rather
  // than its own copy, so a shop on an older build still shows what the server
  // will actually allow.
  return { ...safe, permissions: permissionsForRole(user.role) };
}
