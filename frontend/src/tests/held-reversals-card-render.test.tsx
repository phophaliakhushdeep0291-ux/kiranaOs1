import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { syncEn } from "@/features/core/settings/translations/sync";
import { syncHi } from "@/features/core/settings/translations/sync.hi";

const words = vi.hoisted(() => ({ language: "en", table: {} as Record<string, string> }));
vi.mock("@/features/core/settings/i18n", () => ({
  useAppLanguage: () => ({
    language: words.language,
    t: (key: string, values: Record<string, unknown> = {}) => (words.table[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(values[name])),
  }),
}));
import { HeldReversalsCard } from "@/features/core/sync/pages/HeldReversalsCard";

const reversal = {
  eventId: "op-1", customerName: "Asha", amount: 150, paidAt: "2026-11-03T06:00:00.000Z", reversedAt: "2026-11-09T06:00:00.000Z",
  adjustments: [{ id: "led-adj", amount: 150, at: "2026-11-12T06:00:00.000Z", note: "payment was reversed" }],
  owedIfRemoved: 500, owedIfSent: 650,
};
const show = (reversals: Array<typeof reversal>) => renderToStaticMarkup(<HeldReversalsCard reversals={reversals} onAnswered={() => undefined} />);

describe("the question about a held reversal", () => {
  it.each([["en", syncEn], ["hi", syncHi]])("gives the owner the facts and what each answer leads to (%s)", (language, table) => {
    Object.assign(words, { language, table });
    const html = show([reversal]);
    for (const text of ["Asha", "₹150", "+₹150", "payment was reversed", "03 Nov 2026", "09 Nov 2026", "12 Nov 2026", "₹500", "₹650", table["sync.held.title"], table["sync.held.remove"], table["sync.held.send"]]) expect(html).toContain(text);
    expect(html).not.toMatch(/sync\.held\.|\{\w+\}|undefined/);
  });

  it("shows nothing when no reversal is held", () => {
    expect(show([])).toBe("");
  });
});
