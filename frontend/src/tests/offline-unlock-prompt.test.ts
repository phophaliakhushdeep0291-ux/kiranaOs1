/**
 * A till signed in and then cut off from the internet locked and refused even the
 * right PIN. The strip asks for that PIN while there is still a connection, so it
 * has to show exactly when the counter would otherwise be stranded.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { OfflineUnlockPrompt } from "@/features/core/settings/OfflineUnlockPrompt";
import { AppLanguageProvider } from "@/features/core/settings/i18n";
import type { SecurityPolicy } from "@/features/core/settings/security-policy";

const state = vi.hoisted(() => ({ armed: false, enrolled: false, policy: {} as Partial<SecurityPolicy>, dismissed: null as string | null }));
vi.mock("@/lib/storage/counter-pin-offline", () => ({ canVerifyCounterPinOffline: () => state.armed, rememberCounterPin: vi.fn(), verifyCounterPinOffline: vi.fn() }));
vi.mock("@/features/core/settings/biometric-unlock", () => ({ isBiometricEnrolled: () => state.enrolled }));
vi.mock("@/features/core/settings/security-policy", () => ({ getSecurityPolicySync: () => state.policy }));
vi.mock("@/lib/storage/auth-storage", async (original) => ({ ...(await original<object>()), authSessionIdentity: () => "owner-a" }));

function render(hasPin: boolean | "unknown" = true): string {
  vi.stubGlobal("sessionStorage", { getItem: () => state.dismissed });
  const client = new QueryClient();
  if (hasPin !== "unknown") client.setQueryData(["owner-pin-status"], { hasPin });
  return renderToStaticMarkup(createElement(AppLanguageProvider, null, createElement(QueryClientProvider, { client }, createElement(OfflineUnlockPrompt))));
}

beforeEach(() => {
  Object.assign(state, { armed: false, enrolled: false, dismissed: null, policy: { autoLock: true, requireLoginOnStart: true, biometric: false } });
});

it("asks when the counter will lock and could not open again without internet", () => {
  expect(render()).toContain("be unlocked without internet yet");
  state.policy = { ...state.policy, autoLock: false };
  expect(render()).toContain("offline-unlock-prompt");
});

it.each<[string, () => string]>([
  ["the owner PIN already works offline", () => { state.armed = true; return render(); }],
  ["fingerprint / face already works offline", () => { state.enrolled = true; state.policy = { ...state.policy, biometric: true }; return render(); }],
  ["the counter never locks", () => { state.policy = { autoLock: false, requireLoginOnStart: false }; return render(); }],
  ["the shop has no PIN to enter", () => render(false)],
  ["the server has not said whether there is a PIN", () => render("unknown")],
  ["this person said later", () => { state.dismissed = "owner-a"; return render(); }],
])("stays away when %s", (_case, html) => {
  expect(html()).toBe("");
});

it("asks the next person who signs in, whoever said later before", () => {
  state.dismissed = "owner-b";
  expect(render()).toContain("offline-unlock-prompt");
});
