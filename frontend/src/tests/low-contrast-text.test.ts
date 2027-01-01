import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ACCENT_COLORS, applyAccent, type AccentColor } from "@/features/core/settings/theme";
import { collectSourceFiles, toPosixPath } from "./i18n-hardcoded-strings";
import { LOW_CONTRAST_ALLOWLIST } from "./low-contrast-allowlist";
import { AA_TEXT, contrastRatio, findLowContrastText, loadPalette } from "./low-contrast-text";

/**
 * A third of this app's fixed text colours were once too faint for WCAG AA, the
 * accessibility level most countries' rules point to. Nobody chose that: each grey
 * looked fine on the screen it was written on, and nothing measured it. A counter has
 * bright light, cheap screens and older eyes, so this measures every one of them.
 *
 * It reads source, so it cannot see everything. Colours that only exist at runtime are
 * what the axe run in `scripts/capture-mobile-core-matrix-v1.mjs` is for.
 */
const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const palette = loadPalette();
const scan = (code: string) => findLowContrastText(code, palette);

describe("text contrast", () => {
  const files = [...collectSourceFiles(sourceRoot, ["features", "components", "app"]), fileURLToPath(new URL("../lib/chip-tones.ts", import.meta.url))];
  const findings = new Map(files.map((file) => [toPosixPath(sourceRoot, file), findLowContrastText(readFileSync(file, "utf8"), palette, file)]));

  it("scans a plausible number of components", () => {
    expect(files.length).toBeGreaterThan(200);
  });

  it("finds no text or icon too faint for WCAG AA beyond what the allowlist records", () => {
    const offenders: string[] = [];
    for (const [path, hits] of findings) {
      const budget = LOW_CONTRAST_ALLOWLIST[path] ?? 0;
      if (hits.length <= budget) continue;
      const hit = hits[budget];
      offenders.push(`${path}:${hit.line} ${hit.className} is ${hit.ratio}:1 on ${hit.background}, needs ${hit.required}:1 (${hit.kind})`);
    }
    expect(
      offenders,
      "Use a shared ink from index.css: text-ink-muted or text-ink-warm for secondary text, text-success-ink, text-warning-ink, text-danger-ink or text-info-ink for status, text-ink-icon for an icon.",
    ).toEqual([]);
  });

  it("keeps the allowlist honest: every entry still exists and still needs its count", () => {
    const stale = Object.entries(LOW_CONTRAST_ALLOWLIST)
      .filter(([path, budget]) => findings.get(path)?.length !== budget && (findings.get(path)?.length ?? 0) < budget)
      .map(([path, budget]) => `${path}: down to ${findings.get(path)?.length ?? "a file that no longer exists"}; lower the count from ${budget}`);
    expect(stale).toEqual([]);
    expect(Object.keys(LOW_CONTRAST_ALLOWLIST)).toEqual(Object.keys(LOW_CONTRAST_ALLOWLIST).sort());
  });

  it("keeps the stylesheet's own text colours readable on white", () => {
    // Pale colours here belong to the dark sidebar and lock screen, as in the scanner.
    const css = readFileSync("src/index.css", "utf8");
    const local = new Map([...css.matchAll(/(--(?:kirana-mobile|mobile)-[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [`var(${name})`, value]));
    const faint: string[] = [];
    for (const [index, line] of css.split("\n").entries()) {
      for (const [, value] of line.matchAll(/(?:^|[;{\s])color:\s*([^;!}]+)/g)) {
        const colour = palette.resolve(local.get(value.trim()) ?? value);
        if (!colour) continue;
        const ratio = contrastRatio(colour, [255, 255, 255]);
        const needed = value.includes("--ink-icon") ? 3 : AA_TEXT;
        if (ratio < needed && ratio > 1.6) faint.push(`index.css:${index + 1} ${value.trim()} is ${ratio.toFixed(2)}:1`);
      }
    }
    // A rule can also set its colour with the same utilities a component would.
    const applied = [...css.matchAll(/@apply\s+([^;]+);/g)];
    expect(applied.length).toBeGreaterThan(50);
    for (const { index, 1: utilities } of applied) {
      for (const hit of scan(`<p className="${utilities.replace(/\s+/g, " ")}">Due</p>`)) {
        faint.push(`index.css:${css.slice(0, index).split("\n").length} ${hit.className} is ${hit.ratio}:1 on ${hit.background}`);
      }
    }
    expect(faint).toEqual([]);
  });

  it("keeps every accent readable both as text and behind white button labels", () => {
    // The accent is painted from these swatches at runtime, over the stylesheet, and a
    // shop can open on one without choosing it: each trade has a default.
    const tokens = new Map<string, string>();
    vi.stubGlobal("document", {
      documentElement: { setAttribute: () => {}, style: { setProperty: (name: string, value: string) => tokens.set(name, value) } },
    });
    try {
      for (const accent of Object.keys(ACCENT_COLORS) as AccentColor[]) {
        applyAccent(accent);
        const read = (name: string) => palette.resolve(tokens.get(name)!.includes("(") ? tokens.get(name)! : `hsl(${tokens.get(name)})`)!;
        const pairs: Array<[string, string, string]> = [
          [`${accent} text on white`, "--brand", "white"],
          [`${accent} text on its own pale fill`, "--brand", "--brand-soft"],
          [`${accent} button label`, "--primary-foreground", "--primary"],
          [`${accent} selected menu item`, "--sidebar-primary-foreground", "--sidebar-primary"],
        ];
        for (const [label, over, under] of pairs) {
          const ratio = contrastRatio(read(over), under === "white" ? [255, 255, 255] : read(under));
          expect(ratio, `${label} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(AA_TEXT);
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the contrast scanner", () => {
  // A broken detector would leave the suite green and the rule meaningless.
  const ratios = (code: string) => scan(code).map((hit) => [hit.className, hit.background, hit.kind]);

  it("flags faint text on white, on its own fill and inside a tinted parent", () => {
    expect(scan('<p className="text-[#94a3b8]">Due</p>')).toHaveLength(1);
    expect(ratios('<b className="bg-[#eaf9ef] text-[#169447]">Paid</b>')).toEqual([["text-[#169447]", "#eaf9ef", "text"]]);
    expect(ratios('<div className="bg-[#eef2f8]"><p className="text-[#64748b]">Due</p></div>')).toEqual([["text-[#64748b]", "#eef2f8", "text"]]);
    expect(scan('<p className="text-emerald-600">Paid</p>')).toHaveLength(1);
    expect(scan('<button className="bg-[#16a34a] text-white">Save</button>')).toHaveLength(1);
  });

  it("reads conditional classes, placeholders and colours kept in a lookup", () => {
    expect(scan('<p className={cn("text-xs", late ? "text-[#ff8a00]" : "text-ink-muted")}>Due</p>')).toHaveLength(1);
    expect(scan('<input className="bg-white placeholder:text-[#9aa6bb]" />')).toHaveLength(1);
    expect(scan('const TONES = { red: "bg-[#fdebeb] text-[#ef4444]" };')).toHaveLength(1);
  });

  it("allows the same grey on a dark surface", () => {
    expect(scan('<div className="bg-[#0b1424]"><p className="text-[#94a3b8]">Due</p></div>')).toEqual([]);
    expect(scan('<p className="text-white/80">Sidebar</p>')).toEqual([]);
    // ...but pale text inside a card this file paints white is simply invisible.
    expect(scan('<div className="bg-white"><p className="text-[#cbd5e1]">Due</p></div>')).toHaveLength(1);
  });

  it("asks less of icons and large text, and nothing of disabled controls", () => {
    const icon = 'import { Search } from "lucide-react"; export const A = () => <Search className="text-[#7887a0]" />;';
    expect(scan(icon)).toEqual([]);
    expect(scan(icon.replace("#7887a0", "#9aa6bb"))).toEqual([expect.objectContaining({ kind: "icon", required: 3 })]);
    expect(scan('<h1 className="text-[28px] text-[#7887a0]">₹574</h1>')).toEqual([]);
    expect(scan('<h1 className="text-[28px]"><b className="text-[#7887a0]">₹574</b></h1>')).toEqual([]);
    expect(scan('<button className="disabled:text-[#cbd5e1]">Save</button>')).toEqual([]);
  });
});
