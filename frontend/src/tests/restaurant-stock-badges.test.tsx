import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProductCard } from "@/features/core/billing/pages/components/BillingSearch";
import type { Translate } from "@/features/core/settings/i18n";
import type { Product } from "@/types/api";

const render = (fields: Partial<Product>) => renderToStaticMarkup(<ProductCard
  product={{ id: "dish", name: "Dal Fry", defaultPricePerRateUnit: 180, ...fields } as Product}
  onAdd={() => undefined} t={((key: string) => key) as Translate} />);

describe("restaurant billing stock badges", () => {
  it("does not label untracked dishes as empty or low, including old negative counts", () => {
    for (const stockBaseQty of [-12, 0, 2]) {
      const html = render({ stockBaseQty, stockTrackingEnabled: false });
      expect(html).toContain("Dal Fry");
      expect(html).not.toContain("billing.search.stockOut");
      expect(html).not.toContain("billing.search.stockLow");
    }
  });
  it("retains stock warnings for bottled goods and ingredients", () => {
    expect(render({ stockBaseQty: 0, stockTrackingEnabled: true })).toContain("billing.search.stockOut");
    expect(render({ stockBaseQty: 2, stockTrackingEnabled: true })).toContain("billing.search.stockLow");
  });
});

describe("checkout product tiles", () => {
  it.each([["Floral Dress", "FD"], ["Classic Jeans", "CJ"], ["Paneer Sandwich", "PS"]])(
    "uses the name for %s when no photo exists", (name, initials) => {
      const html = render({ name });
      expect(html).toContain(`>${initials}</span>`);
      expect(html).toContain("₹180</span>");
    },
  );
  it("preserves the actual photo and paise", () => {
    const html = render({ imageUrl: "/dish.png", defaultPricePerRateUnit: 149.5 });
    expect(html).toContain('src="/dish.png"');
    expect(html).not.toContain(">DF</span>");
    expect(html).toContain("₹149.50");
  });
});
