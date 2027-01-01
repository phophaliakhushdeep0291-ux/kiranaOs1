import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildId } from "@/lib/build-id";

const viteConfig = readFileSync("vite.config.ts", "utf8");
const sourceFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === "tests" ? [] : sourceFiles(path);
  return /\.tsx?$/.test(entry.name) ? [path] : [];
});

afterEach(() => vi.unstubAllGlobals());

describe("the offline download changes only when the code does", () => {
  it("reads the release from the page", () => {
    expect(buildId()).toBe("dev");
    vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "8e818932a820" }) });
    expect(buildId()).toBe("8e818932a820");
    expect(readFileSync("index.html", "utf8")).toContain('<meta name="artha-build" content="__KIRANA_BUILD_ID__" />');
  });

  it("never compiles the release into the app", () => {
    // One chunk carrying it is renamed by every release, and so is every chunk
    // that imports that one: shops then download files that did not change.
    expect(viteConfig).not.toMatch(/\bdefine:/);
    expect(sourceFiles("src").filter((file) => readFileSync(file, "utf8").includes("__KIRANA_BUILD_ID__"))).toEqual([]);
  });

  it("keeps startup code out of the shared small file", () => {
    const listed = [...(/"shared-small": \[([^\]]+)\]/.exec(viteConfig)?.[1] ?? "").matchAll(/"\.\/(src\/[^"]+)"/g)].map((match) => match[1]);
    expect(listed.length).toBeGreaterThan(10);
    for (const module of listed) {
      const file = [".ts", ".tsx"].map((ext) => module + ext).find(existsSync);
      expect(file, `${module} is missing`).toBeDefined();
      const ours = [...readFileSync(file!, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"(@\/|\.)([^"]+)"/gm)].map((match) => `src/${match[2]}`);
      // The build moves whatever a listed module imports along with it.
      expect(ours.filter((path) => !listed.includes(path)), file).toEqual([]);
    }
  });
});
