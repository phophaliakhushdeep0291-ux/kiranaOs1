import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { AA_LARGE_TEXT_OR_ICON, AA_TEXT, contrastRatio, loadPalette } from "./low-contrast-text";

/**
 * The ground is warm on purpose, and warmth costs contrast.
 *
 * A till is read at arm's length under a shop's tube light, so the page is
 * unbleached paper rather than screen white. But every hardcoded grey in this
 * app was chosen against white, and moving the ground down moves all of them
 * closer to the floor at once — silently, because nothing renders a contrast
 * check.
 *
 * It has already happened once. The ground shipped at #faf8f4, which put
 * `#64748b` — the most used text colour in the codebase, 307 occurrences — at
 * 4.486:1, just under the 4.5 required for normal text. It reads fine and fails
 * the standard, which is the worst combination.
 *
 * The greys have since become shared inks (`--ink-muted` and its siblings), which
 * is what makes this guard complete: it can now check every colour secondary text
 * is painted with, on paper and on each pale fill the app puts behind text, rather
 * than one literal standing in for the rest. Which file uses which colour is
 * `low-contrast-text.test.ts`'s job.
 */

const css = readFileSync("src/index.css", "utf8");
const palette = loadPalette();

function colour(value: string) {
  const resolved = palette.resolve(value);
  if (!resolved) throw new Error(`${value} does not resolve to a colour; update this guard`);
  return resolved;
}

const contrast = (a: string, b: string) => contrastRatio(colour(a), colour(b));

/** The mobile ground, read from the stylesheet rather than restated here. */
function mobileGround(): string {
  const match = /--kirana-mobile-bg:\s*(#[0-9a-fA-F]{6})/.exec(css);
  if (!match) throw new Error("--kirana-mobile-bg is not a plain hex any more; update this guard");
  return match[1];
}

/** Tailwind's slate-500, near enough: index.css still sets labels in it. */
const BODY_GREY = "#64748b";

/**
 * The pale fills each ink is set on, darkest first. Taken from the class names in
 * use, so an ink that clears these clears the lighter ones too.
 */
const INK_GROUNDS: Record<string, string[]> = {
  "--ink-muted": ["#e6ecf4", "#eaf2ff", "#eef2f8", "#f1f5f9"],
  "--ink-warm": ["#f5f3f0", "#faf7f0"],
  "--success-ink": ["#dcfce7", "#e6f7ee", "#eaf9ef"],
  "--warning-ink": ["#ffedd5", "#fef3c6", "#fff2df"],
  "--danger-ink": ["#fee2e2", "#ffecef", "#fff1f2"],
  "--info-ink": ["#d9f8fd", "#e6f7ff"],
};

describe("the warm ground keeps body text legible", () => {
  it("leaves the most-used grey above the AA floor", () => {
    const ratio = contrast(BODY_GREY, mobileGround());
    expect(
      ratio,
      `#64748b measures ${ratio.toFixed(3)}:1 on ${mobileGround()}. Warming the ground further moves every hardcoded grey with it.`,
    ).toBeGreaterThanOrEqual(AA_TEXT);
  });

  it.each(Object.entries(INK_GROUNDS))("keeps %s readable on paper, on white and on its own pale fills", (ink, fills) => {
    for (const ground of ["#ffffff", mobileGround(), ...fills]) {
      const ratio = contrast(`var(${ink})`, ground);
      expect(ratio, `${ink} measures ${ratio.toFixed(2)}:1 on ${ground}`).toBeGreaterThanOrEqual(AA_TEXT);
    }
  });

  it("keeps the icon grey visible, and muted text readable on the muted fill", () => {
    for (const ground of ["#ffffff", mobileGround(), ...INK_GROUNDS["--ink-muted"]]) {
      expect(contrast("var(--ink-icon)", ground), `--ink-icon on ${ground}`).toBeGreaterThanOrEqual(AA_LARGE_TEXT_OR_ICON);
    }
    expect(contrast("hsl(var(--muted-foreground))", "hsl(var(--muted))")).toBeGreaterThanOrEqual(AA_TEXT);
  });

  it("is still warm rather than white", () => {
    // The guard must not be satisfiable by giving up and painting the app white.
    const ground = mobileGround().replace("#", "");
    const [r, , b] = [ground.slice(0, 2), ground.slice(2, 4), ground.slice(4, 6)].map((p) => Number.parseInt(p, 16));
    expect(ground.toLowerCase(), "the ground should not be pure white").not.toBe("ffffff");
    expect(r, "paper is warm: red should sit above blue").toBeGreaterThan(b);
  });

  it("keeps the token and the mobile value telling the same story", () => {
    // --background is HSL tokens and --kirana-mobile-bg is a hex; they describe
    // the same paper and drifting apart is how one surface ends up cooler.
    expect(css).toContain("--background: 36 44% 98%;");
    expect(mobileGround().toLowerCase()).toBe("#fcfaf7");
  });
});
