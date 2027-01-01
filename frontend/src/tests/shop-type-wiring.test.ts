import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/layout/Layout", () => ({ Layout: () => null }));

import * as capabilities from "@/features/core/settings/capabilities";

/**
 * Core asks "does this trade do sizes?" and the vertical packs hold the answer. The
 * layout barrel introduces them, as a side effect of being imported, so importing
 * `Layout` from its own file renders the same shell and every answer becomes no: the
 * clothing product form lost its size and colour grid, and nothing failed.
 */
describe("shop type wiring", () => {
  it("installs the trade's answers when the layout loads", async () => {
    const install = vi.spyOn(capabilities, "setCapabilityResolver");
    await import("@/components/layout");
    expect(install).toHaveBeenCalledOnce();
    const resolve = install.mock.calls[0][0]!;
    expect(resolve("clothing")).toContain("PRODUCT_VARIANTS");
  });

  it("loads the layout through the barrel, and installs that same file offline", () => {
    const routes = readFileSync("src/app/routes.tsx", "utf8");
    expect(routes).toContain('import("@/components/layout")');
    expect(routes).not.toContain('import("@/components/layout/Layout")');
    for (const file of ["vite.config.ts", "scripts/offline-boot-assets.mjs"]) {
      expect(readFileSync(file, "utf8")).toContain('"src/components/layout/index.ts"');
    }
  });
});
