import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DishRecipeComponent, MenuAddonGroupInput } from "@/types/api";
import { mount, type Host } from "./support/mount-and-type";

// Regression: a recipe amount could not be typed as a decimal. The box was drawn
// from the stored number, so "0." became 0, the dot vanished, and "0.2" was saved
// as 2 — ten times the stock taken off the shelf for every dish sold. The same
// loss hid in number boxes that only show it for ".5", "0.05" or "1.05".

const server = vi.hoisted(() => ({
  recipe: [] as unknown[],
  addons: [] as unknown[],
  invoice: null as unknown,
}));

const passthrough = vi.hoisted(() => ({ children }: { children?: ReactNode }) => children ?? null);
vi.mock("@/components/ui/dialog", () => ({
  Dialog: passthrough, DialogContent: passthrough, DialogFooter: passthrough,
  DialogHeader: passthrough, DialogTitle: passthrough, DialogDescription: passthrough,
}));
vi.mock("@/components/ui/switch", () => ({ Switch: () => null }));
vi.mock("@/components/ui/label", () => ({ Field: passthrough, Label: passthrough, useFieldId: () => undefined }));
vi.mock("@/components/shared/PageHeader", () => ({ PageHeader: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: () => undefined }) }));
vi.mock("wouter", () => ({ useLocation: () => ["/", () => undefined] }));
vi.mock("@/features/core/settings/i18n", () => {
  const t = (key: string) => key;
  return { useAppLanguage: () => ({ t }) };
});
vi.mock("@/features/verticals/restaurant/service/restaurant-api", () => {
  const dish = { id: "dal", name: "Dal", price: 120 };
  return {
    getKitchenStock: async () => ({ ingredients: [], dishes: [], summary: {} }),
    getMenuBoard: async () => ({ courses: [{ dishes: [dish] }] }),
    readCatalogueProducts: async () => [{ id: "ghee", name: "Ghee", baseUnit: "kg" }],
    getRecipe: async () => ({ components: structuredClone(server.recipe), ingredientCost: 0 }),
    saveRecipe: async (_dishId: string, rows: DishRecipeComponent[]) => {
      // Through JSON, as the request is: what comes back is what was really sent.
      server.recipe = JSON.parse(JSON.stringify(rows.map(({ ingredientProductId, qtyBase, wastagePct, optional }) =>
        ({ ingredientProductId, ingredientName: "Ghee", baseUnit: "kg", qtyBase, wastagePct, optional }))));
    },
    deleteRecipe: async () => undefined,
    saveAddonGroup: async (_id: string | null, group: MenuAddonGroupInput) => {
      server.addons.push(structuredClone(group));
      return { ...group, id: "extras" };
    },
    removeAddonGroup: async () => undefined,
  };
});
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: server.invoice, isPending: false, isFetching: false, error: null }),
  useMutation: ({ mutationFn }: { mutationFn: () => Promise<unknown> }) =>
    ({ mutate: () => void mutationFn(), isPending: false, error: null }),
}));
const createInvoice = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/features/verticals/furniture-home/orders/api", () => ({
  createFurnitureInvoice: createInvoice, previewFurnitureInvoice: vi.fn(),
}));

import KitchenStockPage from "@/features/verticals/restaurant/pages/KitchenStockPage";
import { AddonManagerDialog } from "@/features/verticals/restaurant/pages/components/AddonManagerDialog";
import { InvoiceDeliveryDialog } from "@/features/verticals/furniture-home/orders/components/InvoiceDeliveryDialog";
import { BillingPaymentPanel } from "@/features/core/billing/pages/components/BillingPaymentPanel";
import { ProductAttributesSection } from "@/features/core/products/pages/components/ProductAttributesSection";

const words = (node: any): string => Array.isArray(node) ? node.map(words).join("")
  : typeof node === "string" || typeof node === "number" ? String(node)
    : node?.props ? words(node.props.children) : "";
const button = (label: string) => (host: Host) => host.tag === "button" && words(host.props.children).trim() === label;

describe("typing a decimal into a recipe", () => {
  const decimalBox = (index: number) => (host: Host) => host.props === page.all((item) => item.props.inputMode === "decimal")[index]?.props;
  const amount = decimalBox(0);
  const wastage = decimalBox(1);
  let page: ReturnType<typeof mount>;

  async function openRecipe() {
    page = mount(<KitchenStockPage />);
    await page.settle();
    page.click(button("Dal"));
    await page.settle();
  }
  async function save() {
    page.click(button("Save recipe"));
    await page.settle();
  }
  const saved = () => server.recipe[0] as DishRecipeComponent;

  beforeEach(async () => {
    server.recipe = [{ ingredientProductId: "ghee", ingredientName: "Ghee", baseUnit: "kg", qtyBase: 1, wastagePct: 10, optional: false }];
    await openRecipe();
  });

  it("saves 0.2 as 0.2, and shows 0.2 when the recipe is opened again", async () => {
    page.retype(amount, "0.2");
    expect(page.shown(amount)).toBe("0.2");
    page.retype(wastage, "2.5");
    await save();
    expect(saved()).toMatchObject({ qtyBase: 0.2, wastagePct: 2.5 });

    await openRecipe();
    expect(page.shown(amount)).toBe("0.2");
    expect(page.shown(wastage)).toBe("2.5");
  });

  it.each([["0.05", 0.05], [".5", 0.5], ["1.05", 1.05], ["10.50", 10.5], ["12", 12], ["0", 0]])(
    "keeps %s on screen as it is typed and saves %d", async (typed, value) => {
      page.retype(amount, typed);
      expect(page.shown(amount)).toBe(typed);
      await save();
      expect(saved().qtyBase).toBe(value);
    });

  it("types a decimal into a newly added ingredient, which starts at 0", async () => {
    server.recipe = [];
    await openRecipe();
    page.replace((host) => host.props.placeholder === "restaurant.kitchenStock.ingredientPlaceholder", "ghee");
    page.click((host) => host.tag === "button" && words(host.props.children).startsWith("Ghee"));
    expect(page.shown(amount)).toBe("0");
    // No clearing first: the keys land after the 0 already in the box.
    for (const key of ".2") page.replace(amount, page.shown(amount) + key);
    await save();
    expect(saved().qtyBase).toBe(0.2);
  });

  it("treats a trailing dot as the whole number before it", async () => {
    page.retype(amount, "2.");
    expect(page.shown(amount)).toBe("2.");
    page.blur(amount);
    expect(page.shown(amount)).toBe("2");
    await save();
    expect(saved().qtyBase).toBe(2);
  });

  it("puts the amount back when the box is left empty, and never saves a blank", async () => {
    page.replace(amount, "");
    expect(page.shown(amount)).toBe("");
    page.blur(amount);
    expect(page.shown(amount)).toBe("1");
    await save();
    expect(saved().qtyBase).toBe(1);
  });

  it("reads an emptied wastage box as no wastage", async () => {
    page.replace(wastage, "");
    page.blur(wastage);
    expect(page.shown(wastage)).toBe("0");
    await save();
    expect(saved().wastagePct).toBe(0);
  });

  it("accepts a pasted number with spaces and ignores pasted text", async () => {
    page.replace(amount, " 0.25 ");
    page.blur(amount);
    expect(page.shown(amount)).toBe("0.25");
    page.replace(amount, "200 g");
    page.blur(amount);
    expect(page.shown(amount)).toBe("0.25");
    await save();
    expect(saved().qtyBase).toBe(0.25);
  });

  it("keeps the limits: amount not below 0, wastage 0 to 90", async () => {
    page.replace(amount, "-5");
    page.blur(amount);
    page.retype(wastage, "95");
    page.blur(wastage);
    expect(page.shown(wastage)).toBe("90");
    page.replace(wastage, "-1");
    page.blur(wastage);
    await save();
    expect(saved().qtyBase).toBe(1);
    expect(saved().wastagePct).toBe(90);
  });
});

describe("the other boxes that lost the dot", () => {
  it("add-on price and stock used keep .5", async () => {
    server.addons = [];
    const dialog = mount(<AddonManagerDialog open groups={[]} onClose={() => undefined} onChanged={async () => undefined} />);
    await dialog.settle();
    const step = (value: string) => (host: Host) => host.tag === "input" && host.props.step === value;
    dialog.replace((host) => host.props.placeholder === "restaurant.addons.extrasPlaceholder", "Extras");
    dialog.replace((host) => host.props.placeholder === "restaurant.addons.choicePlaceholder", "Butter");
    dialog.retype(step("0.01"), ".5");
    dialog.retype(step("0.001"), ".25");
    dialog.click(button("restaurant.addons.saveGroup"));
    await dialog.settle();
    expect(server.addons).toMatchObject([{ options: [{ name: "Butter", price: 0.5, linkedQtyBase: 0.25 }] }]);
  });

  it("furniture invoice GST rate keeps .25", async () => {
    server.invoice = {
      previewToken: "token", legacyDelivery: false,
      order: { id: "order", orderNumber: "F-1", customerId: "c", customerName: "Asha", grandTotal: 100, paidTotal: 100, balanceDue: 0 },
      lines: [{ lineId: "line", name: "Stool", quantity: 1, enteredUnit: "piece", amount: 100, gstRate: 18, hsn: "9401" }],
      customers: [],
    };
    const dialog = mount(<InvoiceDeliveryDialog order={{ id: "order", status: "ready" } as never} onClose={() => undefined} onSaved={() => undefined} />);
    dialog.replace((host) => host.props.id === "invoice-tax-mode", "inclusive");
    dialog.retype((host) => host.props.id === "invoice-tax-0", ".25");
    dialog.click(button("furniture.invoice.confirm"));
    await dialog.settle();
    expect(createInvoice).toHaveBeenCalledWith("order", expect.objectContaining({ taxes: [{ lineId: "line", gstRate: 0.25, hsn: "9401" }] }), "");
  });

  it("gift card amount keeps 0.05, stops at the card balance, and empties to nothing", () => {
    let used = 200;
    const setGiftCardAmount = (next: number) => { used = next; };
    // A getter, because the amount lives in the billing page above this panel.
    const props = { billType: "normal_sale", paymentMode: "gift_card", grandTotal: 500, giftCardBalance: 200, giftCardCode: "KOS",
      get giftCardAmount() { return used; }, setGiftCardAmount, isOnline: true, paidAmount: "", splitCashAmount: "", splitUpiAmount: "" };
    const Panel = () => <BillingPaymentPanel {...props as never} />;
    const panel = mount(<Panel />);
    const amount = (host: Host) => host.tag === "input" && host.props.type === "number";
    panel.retype(amount, "0.05");
    expect(panel.shown(amount)).toBe("0.05");
    expect(used).toBe(0.05);
    panel.retype(amount, "900");
    panel.blur(amount);
    expect(used).toBe(200);
    expect(panel.shown(amount)).toBe("200");
    panel.replace(amount, "");
    panel.blur(amount);
    expect(used).toBe(0);
  });

  it("product details keep 1.05 and 0.05, and an emptied box is still not a zero", () => {
    let attributes: Record<string, unknown> = {};
    const form = { watch: () => attributes, setValue: (_key: string, next: Record<string, unknown>) => { attributes = next; } };
    const section = mount(<ProductAttributesSection businessType="furniture" form={form as never} />);
    const weight = (host: Host) => host.tag === "input" && host.props["aria-label"] === "Weight";
    section.retype(weight, "1.05");
    expect(attributes.weightKg).toBe(1.05);
    section.retype(weight, "0.05");
    expect(attributes.weightKg).toBe(0.05);
    section.replace(weight, "");
    section.blur(weight);
    expect(attributes).not.toHaveProperty("weightKg");
  });
});
