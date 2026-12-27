import * as authService from "./auth.service.js";
import { verifyOwnerPinProof } from "../../middleware/permissions.js";

export function requestMeta(req) {
  const bodyDevice = req.body?.device && typeof req.body.device === "object" ? req.body.device : {};
  const deviceId = getRequestDeviceId(req);
  return {
    userAgent: req.get("user-agent") || null,
    ipAddress: req.ip || req.socket?.remoteAddress || null,
    deviceId,
    device: {
      ...bodyDevice,
      // The request header identifies the browser installation making the
      // request. Keeping it canonical prevents a body/header mismatch from
      // creating tokens for a different device than subsequent API calls use.
      deviceId,
      deviceName: bodyDevice.deviceName || req.get("x-device-name") || undefined,
      deviceType: bodyDevice.deviceType || req.get("x-device-type") || undefined,
      operatingSystem: bodyDevice.operatingSystem || req.get("x-device-os") || undefined,
      browser: bodyDevice.browser || req.get("x-device-browser") || undefined,
      platform: bodyDevice.platform || req.get("x-device-platform") || undefined,
      appVersion: bodyDevice.appVersion || req.get("x-app-version") || undefined,
    },
  };
}

function getRequestDeviceId(req) {
  const raw = req.get("x-device-id") || req.body?.device?.deviceId || req.body?.deviceId || req.query?.deviceId || null;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export async function register(req, res, next) {
  try { res.status(201).json({ success: true, data: await authService.registerShop(req.body, requestMeta(req)) }); }
  catch (err) { next(err); }
}

export async function login(req, res, next) {
  try { res.json({ success: true, data: await authService.login(req.body, requestMeta(req)) }); }
  catch (err) { next(err); }
}

export async function googleLogin(req, res, next) {
  try { res.json({ success: true, data: await authService.googleLogin(req.body, requestMeta(req)) }); }
  catch (err) { next(err); }
}

export async function verifyEmail(req, res, next) {
  try { res.json({ success: true, data: await authService.verifyEmail(req.body.token, requestMeta(req)) }); }
  catch (err) { next(err); }
}

export async function resendVerification(req, res, next) {
  try { res.json({ success: true, data: await authService.resendEmailVerification(req.body) }); }
  catch (err) { next(err); }
}

export async function forgotPassword(req, res, next) {
  try { res.json({ success: true, data: await authService.requestPasswordReset(req.body) }); }
  catch (err) { next(err); }
}

export async function resetPassword(req, res, next) {
  try { res.json({ success: true, data: await authService.resetPassword(req.body, requestMeta(req)) }); }
  catch (err) { next(err); }
}

export async function refresh(req, res, next) {
  try { res.json({ success: true, data: await authService.refreshSession(req.body.refreshToken, requestMeta(req)) }); }
  catch (err) { next(err); }
}

export async function logout(req, res, next) {
  try { res.json({ success: true, data: await authService.logout(req.body.refreshToken, req.user ?? null) }); }
  catch (err) { next(err); }
}

export async function completeDeviceReplacement(req, res, next) {
  try { res.json({ success: true, data: await authService.replaceDeviceDuringLogin(req.body, requestMeta(req)) }); }
  catch (err) { next(err); }
}

export async function me(req, res, next) {
  try { res.json({ success: true, data: await authService.getMe(req.user.userId, req.user.shopId) }); }
  catch (err) { next(err); }
}

export async function setPin(req, res, next) {
  try {
    const data = await authService.setPin(req.user.userId, req.user.shopId, req.body.pin, requestMeta(req), req.body.currentPassword);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function verifyPin(req, res, next) {
  try {
    // The till asks here before every protected action, so guesses have to count
    // toward the same lockout as the actions themselves.
    await verifyOwnerPinProof({ shopId: req.user.shopId, user: req.user, ownerPin: req.body.pin, req, res, alwaysCheck: true });
    res.json({ success: true, data: { valid: true } });
  } catch (err) { next(err); }
}

export async function checkPin(req, res, next) {
  try {
    const data = await authService.hasPin(req.user.shopId);
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function listStaff(req, res, next) {
  try { res.json({ success: true, data: await authService.listStaff(req.user.shopId) }); }
  catch (err) { next(err); }
}

export async function inviteStaff(req, res, next) {
  try {
    const data = await authService.inviteStaff(req.user.shopId, req.body, req.user.userId, { req });
    res.status(201).json({ success: true, data });
  } catch (err) { next(err); }
}

export async function updateStaff(req, res, next) {
  try {
    const data = await authService.updateStaff(req.user.shopId, req.params.id, req.body, req.user.userId, { req });
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function updateStaffRole(req, res, next) {
  try {
    const data = await authService.updateStaffRole(req.user.shopId, req.params.id, req.body.role, req.user.userId, { req });
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function removeStaff(req, res, next) {
  try {
    const data = await authService.removeStaff(req.user.shopId, req.params.id, req.user.userId, { req });
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function getStaffLocations(req, res, next) {
  try { res.json({ success: true, data: await authService.getStaffLocationAssignments(req.user.shopId, req.params.id) }); }
  catch (err) { next(err); }
}

export async function updateStaffLocations(req, res, next) {
  try {
    const data = await authService.setStaffLocationAssignments(
      req.user.shopId,
      req.params.id,
      req.body.locations,
      req.user.userId,
      { req },
    );
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function changePassword(req, res, next) {
  try {
    const data = await authService.changePassword(req.user.userId, req.user.shopId, req.body, requestMeta(req));
    res.json({ success: true, data });
  } catch (err) { next(err); }
}
