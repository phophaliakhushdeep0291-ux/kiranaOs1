import { apiRequest, getStoredRefreshToken, refreshStoredAuthSession } from "@/lib/api/http";
import type { AuthResponse, Shop, User } from "@/types/api";
import { getDeviceMetadata, hydrateDeviceIdentity } from "@/lib/device-identity";
import { clearDeviceUnlock } from "@/lib/storage/device-unlock-storage";
import { rememberCounterPin } from "@/lib/storage/counter-pin-offline";
import { forgetOwnerPinCheck } from "@/features/core/settings/owner-pin-check";
import type { Translate } from "@/features/core/settings/i18n";

/**
 * For passwords being chosen, never for signing in. The server enforces the same
 * number (backend/src/modules/auth/password-policy.js) and also refuses common
 * ones; that list stays there so it does not add to the offline install.
 */
export const MIN_NEW_PASSWORD_LENGTH = 12;

/** The server's two password refusals, in the shopkeeper's language. Null for anything else. */
export function passwordProblem(error: unknown, t: Translate): string | null {
  const data = (error as { data?: { code?: unknown; retryAfterSeconds?: unknown } } | null)?.data;
  if (data?.code === "PASSWORD_TOO_COMMON") return t("auth.passwordTooCommon");
  if (data?.code === "SIGN_IN_PAUSED") {
    return t("auth.signInPaused", { minutes: Math.max(1, Math.ceil(Number(data.retryAfterSeconds) / 60) || 15) });
  }
  return null;
}

export interface LoginRequest {
  mobile?: string;
  email?: string;
  identifier?: string;
  password: string;
  shopId?: string;
}

export type RegisterRequest = Record<string, unknown>;

export interface SetOwnerPinRequest {
  pin: string;
  currentPassword: string;
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

export interface ForgotPasswordRequest {
  identifier: string;
  shopId?: string;
}

export interface ResetPasswordRequest {
  token: string;
  newPassword: string;
}

export interface VerifyEmailRequest {
  token: string;
}

export async function login(data: LoginRequest) {
  await hydrateDeviceIdentity();
  return apiRequest<AuthResponse>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ ...data, device: getDeviceMetadata() }),
    skipAuth: true,
    skipRefresh: true,
  });
}

export interface GoogleLoginRequest {
  /** GIS ID token from the "Continue with Google" button. */
  credential: string;
  shopId?: string;
}

export async function googleLogin(data: GoogleLoginRequest) {
  await hydrateDeviceIdentity();
  return apiRequest<AuthResponse>("/auth/google", {
    method: "POST",
    body: JSON.stringify({ ...data, device: getDeviceMetadata() }),
    skipAuth: true,
    skipRefresh: true,
  });
}

export async function register(data: RegisterRequest) {
  await hydrateDeviceIdentity();
  return apiRequest<AuthResponse>("/auth/register", {
    method: "POST",
    body: JSON.stringify({ ...data, device: getDeviceMetadata() }),
    skipAuth: true,
    skipRefresh: true,
  });
}

export function verifyEmail(data: VerifyEmailRequest) {
  return apiRequest<{ success?: boolean; message?: string }>("/auth/verify-email", {
    method: "POST",
    body: JSON.stringify(data),
    skipAuth: true,
    skipRefresh: true,
  });
}

export function resendVerification(data: ForgotPasswordRequest) {
  return apiRequest<{ success?: boolean; message?: string }>("/auth/resend-verification", {
    method: "POST",
    body: JSON.stringify(data),
    skipAuth: true,
    skipRefresh: true,
  });
}

export function forgotPassword(data: ForgotPasswordRequest) {
  return apiRequest<{ success?: boolean; message?: string }>("/auth/password/forgot", {
    method: "POST",
    body: JSON.stringify(data),
    skipAuth: true,
    skipRefresh: true,
  });
}

export function resetPassword(data: ResetPasswordRequest) {
  return apiRequest<{ success?: boolean; message?: string }>("/auth/password/reset", {
    method: "POST",
    body: JSON.stringify(data),
    skipAuth: true,
    skipRefresh: true,
  });
}

export function refreshAccessToken(refreshToken = getStoredRefreshToken()) {
  return refreshStoredAuthSession(refreshToken);
}

export function logoutSession(refreshToken = getStoredRefreshToken()) {
  if (!refreshToken) return Promise.resolve({ success: true });
  return apiRequest<{ success: boolean; message?: string }>("/auth/logout", {
    method: "POST",
    body: JSON.stringify({ refreshToken }),
    skipAuth: true,
    skipRefresh: true,
  });
}

export function getMe() {
  return apiRequest<{ user: User; shop?: Shop }>("/auth/me");
}

export async function setOwnerPin(pin: string, currentPassword: string) {
  const result = await apiRequest<{ success: boolean; message?: string }>("/auth/pin/set", {
    method: "POST",
    body: JSON.stringify({ pin, currentPassword } satisfies SetOwnerPinRequest),
    cache: "no-store",
  });
  if (result?.success !== true) throw new Error("The server did not confirm the PIN change.");
  clearDeviceUnlock();
  forgetOwnerPinCheck();
  // The server has just accepted this PIN, so this counter can check it offline.
  void rememberCounterPin(pin);
  return result;
}

export function changePassword(data: ChangePasswordRequest) {
  return apiRequest<{ success?: boolean; message?: string }>("/auth/change-password", {
    method: "POST",
    body: JSON.stringify(data),
  });
}
