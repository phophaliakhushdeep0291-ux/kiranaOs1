import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";

const routes = readFileSync(new URL("../app/routes.tsx", import.meta.url), "utf8");
const viteConfig = readFileSync(new URL("../../vite.config.ts", import.meta.url), "utf8");
const criticalEntries = viteConfig.match(/const criticalEntries = \[([\s\S]*?)\n\s*\];/)?.[1] ?? "";

describe("offline route capability contract", () => {
  it("keeps an offline operator on cloud-managed routes with an explicit explanation", () => {
    expect(routes).toContain('data-testid="internet-required-route"');
    expect(routes).toContain('t("chrome.route.internetRequired")');
    expect(routes).toContain('setLocation("/sync-status")');
    expect(routes).toContain("onlineOnly && !routeConnection");
    expect(routes).toContain('window.addEventListener("kirana:backend-status-changed"');
    expect(routes).toContain("snapshot.browserOnline && snapshot.backendReachable");
  });

  it("labels sensitive cloud-only routes instead of mounting their network loaders offline", () => {
    for (const page of [
      "Loyalty", "GiftCards", "ChannelSettlements", "NotificationsSettings",
      "IntegrationsSettings", "PlansPage", "SubscriptionPage", "DevicesPage",
      "PlatformAdminPage", "RemoteSupportConsolePage", "AskArthaPage",
      "ActivityInsightsPage", "AssuranceDashboardPage", "AssuranceFindingDetailPage",
    ]) {
      expect(routes).toMatch(new RegExp(`ProtectedRoute component=\\{${page}\\}[^>]*onlineOnly`));
    }
  });

  it("does not precache cloud-only page chunks that the offline route guard never mounts", () => {
    for (const page of [
      "LoyaltyPage.tsx", "GiftCardsPage.tsx", "ChannelSettlementsPage.tsx",
      "DevicesSettingsPage.tsx", "NotificationsSettingsPage.tsx",
      "IntegrationsSettingsPage.tsx", "PlansPage.tsx", "SubscriptionPage.tsx",
      "DevicesPage.tsx", "PlatformAdminPage.tsx", "RemoteSupportConsolePage.tsx",
      "AskArthaPage.tsx", "ActivityInsightsPage.tsx", "AssuranceDashboardPage.tsx",
      "FindingsPage.tsx", "FindingDetailPage.tsx", "EvidenceRequestsPage.tsx",
      "AuditRunsPage.tsx", "AuditRulesPage.tsx", "ReviewQueuePage.tsx",
      "AssuranceReportPage.tsx", "CasesPage.tsx",
    ]) {
      expect(criticalEntries).not.toContain(page);
    }
  });

  it("pairs every cloudPage() import with an onlineOnly route", () => {
    // cloudPage() loads the translation tier that is deliberately NOT precached
    // (see english-cloud.ts). The safety of leaving it out rests entirely on the
    // page being unreachable offline, which is what onlineOnly enforces — so a
    // page wrapped here and not marked there would render raw keys on an offline
    // till, and nothing else in the suite would notice.
    const wrapped = [...routes.matchAll(/const (\w+) = lazy\(cloudPage\(/g)].map((match) => match[1]);
    expect(wrapped.length).toBeGreaterThan(0);
    for (const page of wrapped) {
      expect(routes, `${page} is a cloudPage but not onlineOnly`)
        .toMatch(new RegExp(`ProtectedRoute component=\\{${page}\\}[^>]*onlineOnly`));
    }
  });

  it("wraps a page that frames a cloudPage in cloudPage() too", () => {
    // /settings/devices frames DevicesPage inside the Settings shell. Its own
    // import was not wrapped, so opening it before any other cloud screen drew
    // every `devices.*` label as a raw key.
    const pages = [...routes.matchAll(/const (\w+) = lazy\((cloudPage\()?\(\) => import\("@\/([^"]+)"\)/g)]
      .map(([, name, wrapped, path]) => ({ name, wrapped: Boolean(wrapped), path }));
    const cloudPaths = pages.filter((page) => page.wrapped).map((page) => page.path);
    expect(cloudPaths).toContain("features/core/devices/pages/DevicesPage");
    const unwrapped = pages.filter((page) => {
      if (page.wrapped) return false;
      // A folder import names its barrel. Following it here is what lets the app
      // layout be loaded that way, which it has to be: see shop-type-wiring.test.ts.
      const file = ["tsx", "ts"].flatMap((ext) => [`../${page.path}.${ext}`, `../${page.path}/index.${ext}`])
        .map((path) => new URL(path, import.meta.url)).find((url) => existsSync(url));
      const source = readFileSync(file!, "utf8");
      return cloudPaths.some((path) => source.includes(`"@/${path}"`));
    });
    expect(unwrapped.map((page) => page.name)).toEqual([]);
  });

  it("precaches the background refresh bridge needed for reload-free offline updates", () => {
    expect(criticalEntries).toContain("src/features/core/sync/BackgroundRuntime.tsx");
  });

  it("does not classify local counter work as internet-only", () => {
    for (const page of ["Billing", "Products", "Customers", "CustomerDetailPage", "Inventory", "BillsPage", "PurchaseBillsPage", "Suppliers", "Expenses", "Reports", "DailyClosingPage", "RecycleBinPage", "RecoveryModePage"]) {
      expect(routes).not.toMatch(new RegExp(`ProtectedRoute component=\\{${page}\\}[^>]*onlineOnly`));
    }
  });
});
