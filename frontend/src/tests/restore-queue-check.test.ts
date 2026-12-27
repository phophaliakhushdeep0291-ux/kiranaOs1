import { beforeEach, describe, expect, it, vi } from "vitest";
import { calculateSyncQueueCounts } from "@/features/core/sync/sync-health";

const { read, request, syncing, scope } = vi.hoisted(() => ({
  read: vi.fn(), request: vi.fn(), syncing: vi.fn(), scope: vi.fn(),
}));
vi.mock("@/lib/api/http", () => ({ apiRequest: request }));
vi.mock("@/features/core/sync/sync-status-repair", () => ({ readSyncQueueCounts: read }));
vi.mock("@/features/core/sync/sync-cycle-state", () => ({ isSyncCycleInFlight: syncing }));
vi.mock("@/lib/offline/context", () => ({ getOfflineScope: scope }));

import { restoreShopBackup } from "@/features/core/backups/api";

const current = { tenant_id: "a", store_id: "a", device_id: "till" };
const restore = () => restoreShopBackup("test-artifact", "RESTORE tifact", "1234");

describe("restore approval rechecks unsent work on this till", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    read.mockResolvedValue(calculateSyncQueueCounts([], []));
    request.mockResolvedValue({ restore: { restoredRecords: 1 } });
    syncing.mockReturnValue(false);
    scope.mockReturnValue(current);
  });

  it.each(["PENDING", "SYNCING", "FAILED", "CONFLICT"])("blocks a %s sale added while the PIN dialog was open", async (status) => {
    read.mockResolvedValue(calculateSyncQueueCounts([{ status }], []));
    await expect(restore()).rejects.toMatchObject({ message: "settings.sync.resolveFirst" });
    expect(request).not.toHaveBeenCalled();
  });

  it("blocks an open review without an outbox row", async () => {
    read.mockResolvedValue(calculateSyncQueueCounts([], [{ resolution: "unresolved", id: "review" }]));
    await expect(restore()).rejects.toMatchObject({ message: "settings.sync.resolveFirst" });
    expect(request).not.toHaveBeenCalled();
  });

  it("blocks after a local read error, then allows a verified empty queue", async () => {
    read.mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    await expect(restore()).rejects.toMatchObject({ message: "sync.local.unavailableBody" });
    expect(request).not.toHaveBeenCalled();
    await restore();
    expect(request).toHaveBeenCalledExactlyOnceWith("/jobs/backups/test-artifact/restore", expect.objectContaining({
      ownerPin: "1234", method: "POST", body: JSON.stringify({ confirmation: "RESTORE tifact" }),
    }));
  });

  it("blocks when a sync cycle starts during the check", async () => {
    read.mockImplementationOnce(async () => {
      syncing.mockReturnValue(true);
      return calculateSyncQueueCounts([], []);
    });
    await expect(restore()).rejects.toMatchObject({ message: "settings.sync.waitForSync" });
    expect(request).not.toHaveBeenCalled();
  });

  it("does not use a different shop's empty queue", async () => {
    scope.mockReturnValueOnce(current).mockReturnValue({ ...current, tenant_id: "b", store_id: "b" });
    await expect(restore()).rejects.toMatchObject({ message: "sync.local.unavailableBody" });
    expect(request).not.toHaveBeenCalled();
  });
});
