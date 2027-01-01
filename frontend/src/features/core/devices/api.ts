import { apiRequest } from "@/lib/api/http";
import { getOfflineScope } from "@/lib/offline/context";
import { describeCurrentDevice } from "@/lib/device-identity";
import { licenseMatchesScope, parseOfflineLicenseToken, type OfflineLicenseToken } from "@/features/core/devices/license";
import type { DeviceHealthPayload } from "@/lib/device-health/collectDeviceHealth";

export interface DeviceDto {
  id: string;
  device_id?: string;
  deviceId?: string;
  device_name?: string;
  deviceName?: string;
  status?: string;
  last_active_at?: string;
  lastActiveAt?: string;
  sync_status?: string;
  deviceType?: string | null;
  platform?: string | null;
  operatingSystem?: string | null;
  browser?: string | null;
  registeredAt?: string;
  lastLoginAt?: string | null;
  lastSeenAt?: string | null;
  lastSyncAt?: string | null;
  lastUserName?: string | null;
  isCurrentDevice?: boolean;
  isOnline?: boolean;
  activity?: "online" | "recent" | "offline";
  /**
   * Someone has a live login session on this device right now.
   *
   * Not the same as `status: "active"`, which only means the device still holds
   * a licence slot — a device whose user logged out weeks ago is still "active".
   */
  signedIn?: boolean;
  /**
   * Signed in AND used within the day.
   *
   * `signedIn` alone spans a month: the refresh token lives 30 days, so every
   * browser anyone opened in that time still holds a live session. This is the
   * one the screen leads with.
   */
  signedInRecently?: boolean;
  signedInUsers?: SignedInUser[];
  signedInSessionCount?: number;
  sessionLastUsedAt?: string | null;
}

export interface DeviceManagementSnapshot {
  plan: { code: string; name?: string; deviceLimit: number };
  devicesUsed: number;
  remainingSlots: number;
  overLimit: boolean;
  /** Devices with a live login session right now. */
  signedInCount?: number;
  signedInRecentlyCount?: number;
  devices: DeviceDto[];
}

/** Who is signed in on a device, as the server derives it from live sessions. */
export interface SignedInUser {
  id: string;
  name?: string | null;
  role?: string | null;
}

export interface ActiveDeviceDto {
  deviceId: string;
  deviceName?: string | null;
  platform?: string | null;
  lastSeenAt?: string | null;
  current?: boolean;
  userId?: string | null;
  userName?: string | null;
  userRole?: string | null;
  sessionCount?: number;
}

/**
 * The license issuer keeps camelCase fields for its signed server payload while
 * older clients persisted the normalized snake_case token. Keep the transport
 * DTO honest and normalize it at the cache boundary before granting access.
 */
export type OfflineLicenseDto = Partial<OfflineLicenseToken> & {
  shopId?: string;
  deviceId?: string;
  planCode?: string;
  maxDevices?: number;
  validUntil?: string;
  offlineGraceUntil?: string;
  issuedAt?: string;
  signature?: string | null;
};

function platformName() {
  if (typeof navigator === "undefined") return "web";
  const userAgent = navigator.userAgent || "web";
  if (/Windows/i.test(userAgent)) return "windows-web";
  if (/Android/i.test(userAgent)) return "android-web";
  if (/iPhone|iPad|iPod/i.test(userAgent)) return "ios-web";
  if (/Mac/i.test(userAgent)) return "mac-web";
  return "web";
}

export function listDevices() {
  return apiRequest<DeviceManagementSnapshot>("/devices");
}

export function listActiveDevices(currentDeviceId = getOfflineScope().device_id) {
  return apiRequest<{ activeDevices: ActiveDeviceDto[] }>(
    `/devices/active?currentDeviceId=${encodeURIComponent(currentDeviceId)}`,
  );
}

type ActivationResponse = (DeviceDto | { device: DeviceDto }) & {
  license?: OfflineLicenseDto | null;
};

export async function activateDevice(deviceName: string, deviceId = getOfflineScope().device_id):
  Promise<{ device: DeviceDto; license?: OfflineLicenseToken }> {
  const scope = getOfflineScope();
  const response = await apiRequest<ActivationResponse>("/devices/activate", {
    method: "POST",
    body: JSON.stringify({
      deviceId,
      deviceName: deviceName.trim() || describeCurrentDevice(),
      platform: platformName(),
    }),
  });
  // The API returns the device fields alongside the licence. Older callers
  // expect a nested device and a normalized offline token.
  const device = "device" in response ? response.device : response;
  const active = getOfflineScope();
  if ((device.deviceId ?? device.device_id) !== deviceId || active.device_id !== deviceId ||
      active.tenant_id !== scope.tenant_id || active.store_id !== scope.store_id) {
    throw new Error("The active shop or device changed during activation.");
  }
  const raw = response.license;
  if (!raw) return { device };
  if ((raw.shopId != null && raw.shopId !== scope.tenant_id) ||
      (raw.deviceId != null && raw.deviceId !== deviceId)) {
    throw new Error("The licence belongs to another shop or device.");
  }
  const license = parseOfflineLicenseToken(raw);
  if (license && !licenseMatchesScope(license, scope)) throw new Error("The licence belongs to another shop.");
  return { device, license: license ?? undefined };
}

export function logoutDevice(deviceId: string, ownerPin: string, currentDeviceId = getOfflineScope().device_id) {
  return apiRequest<{ success: boolean; activeDevices?: ActiveDeviceDto[]; revokedSessions?: number }>("/devices/logout-device", {
    method: "POST",
    body: JSON.stringify({
      deviceId,
      currentDeviceId,
    }),
    ownerPin,
  });
}

export function completeDeviceReplacement(input: { replacementToken: string; targetDeviceId: string; ownerPin: string }) {
  return apiRequest<import("@/types/api").AuthResponse>("/auth/device-replacement/complete", {
    method: "POST",
    body: JSON.stringify(input),
    skipAuth: true,
    skipRefresh: true,
  });
}

export function removeDevice(deviceId: string, ownerPin: string, options: { removeCurrentDevice?: boolean } = {}) {
  return apiRequest<DeviceDto & { removedCurrentDevice?: boolean }>(`/devices/${encodeURIComponent(deviceId)}`, {
    method: "DELETE",
    body: JSON.stringify({ removeCurrentDevice: options.removeCurrentDevice === true }),
    ownerPin,
  });
}

export function renameDevice(deviceId: string, deviceName: string) {
  return apiRequest<DeviceDto>(`/devices/${encodeURIComponent(deviceId)}`, {
    method: "PATCH",
    body: JSON.stringify({ deviceName }),
  });
}

export function blockDevice(deviceId: string, ownerPin: string) {
  return apiRequest<DeviceDto>(`/devices/${encodeURIComponent(deviceId)}/block`, { method: "POST", body: "{}", ownerPin });
}

export function reactivateDevice(deviceId: string, ownerPin: string) {
  return apiRequest<DeviceDto>(`/devices/${encodeURIComponent(deviceId)}/reactivate`, { method: "POST", body: "{}", ownerPin });
}

export function getCurrentDevice() {
  return apiRequest<DeviceDto>("/devices/current");
}

export function getOfflineLicense(deviceId = getOfflineScope().device_id) {
  return apiRequest<OfflineLicenseDto>(`/devices/license?deviceId=${encodeURIComponent(deviceId)}`);
}

export function heartbeatDevice(deviceId = getOfflineScope().device_id) {
  return apiRequest<DeviceDto>("/devices/heartbeat", {
    method: "POST",
    body: JSON.stringify({ deviceId }),
  });
}

export interface DeviceHealthDto {
  deviceId: string;
  overallStatus: string;
  healthScore: number | null;
  printerStatus: string | null;
  printerName: string | null;
  scannerStatus: string | null;
  online: boolean | null;
  networkType: string | null;
  dbStatus: string | null;
  storageUsedMb: number | null;
  storageQuotaMb: number | null;
  appVersion: string | null;
  os: string | null;
  browser: string | null;
  batteryLevel: number | null;
  batteryCharging: boolean | null;
  ramUsedMb: number | null;
  ramLimitMb: number | null;
  createdAt: string;
}

export function reportDeviceHealth(payload: DeviceHealthPayload) {
  // Best-effort telemetry: never block the app or trigger a refresh storm on failure.
  return apiRequest("/devices/health", { method: "POST", body: JSON.stringify(payload), skipRefresh: true, background: true });
}

export function getDevicesHealth() {
  return apiRequest<DeviceHealthDto[]>("/devices/health");
}

export function getMyDeviceHealth() {
  return apiRequest<DeviceHealthDto | null>("/devices/health/me");
}
