import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Product, ProductSellingUnit } from "@/types/api";
import type { Translate } from "@/features/core/settings/i18n";
import { CounterEditor } from "@/features/core/billing/pages/components/CounterEditor";
import { ProductCard } from "@/features/core/billing/pages/components/BillingSearch";
import { counterGrid, unpinnedProducts, counterKey, parsePrefs, resolvePins, tile, useCounterPrefs } from "@/features/core/billing/pages/counter-favourites";
import { resolveScanOutcome } from "@/features/core/billing/pages/billing-calculations";
import { mergeCartProduct } from "@/features/core/billing/cart-product";
import { mount, type Host } from "./support/mount-and-type";

vi.mock("@/components/ui/dialog", () => ({
  Dialog: "section", DialogContent: "div", DialogTitle: "h1", DialogDescription: "p",
}));
vi.mock("@/features/core/settings/i18n", async importOriginal => ({
  ...await importOriginal<typeof import("@/features/core/settings/i18n")>(),
  useAppLanguage: () => ({ t: (key: string, vars?: { name: string }) => key + (vars?.name ?? "") }),
}));

const medium = { id: "m", name: "M", defaultPrice: 500, isDefault: true, isActive: true } as ProductSellingUnit;
const large = { ...medium, id: "l", name: "L", barcode: "21103", defaultPrice: 600, isDefault: false };
const shirt = { id: "shirt", name: "Indigo", sellingUnits: [medium, large], defaultPricePerRateUnit: 500 } as Product;
const belt = { id: "belt", name: "Belt", defaultPricePerRateUnit: 350 } as Product;
const index = [belt, shirt].map(product => ({ product, searchText: product.name.toLowerCase() }));
const catalogue = new Map(index.map(({ product }) => [product.id, product]));
const pin = tile(shirt, large).key;
const beltKey = tile(belt).key;
const empty = { actions: [], pins: [] };
const byLabel = (label: string) => ({ props }: Host) => props["aria-label"] === label;
const byText = (label: string) => ({ props }: Host) => props.children === label;
const byItem = (name: string) => ({ tag, props }: Host) => tag === "button" && props.children?.[1]?.props?.children === name;

describe("counter favourites", () => {
  it("requires both identities and separates two shops, cashiers and ambiguous keys", () => {
    expect(counterKey("a")).toBeNull();
    expect(counterKey(undefined, "b")).toBeNull();
    expect(new Set([counterKey("a", "b"), counterKey("c", "b"), counterKey("a", "c"),
      counterKey("a:b", "c"), counterKey("a", "b:c")]).size).toBe(5);
  });

  it("restores the layout on remount without exposing it to another cashier or shop", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { setItem: (k: string, v: string) => storage.set(k, v), getItem: (k: string) => storage.get(k) ?? null });
    function Counter({ shop, user }: { shop: string; user: string }) {
      const counter = useCounterPrefs(counterKey(shop, user));
      return <button data-pins={counter.prefs.pins} onClick={() => counter.save({ pins: [pin], actions: ["hold"] })} />;
    }
    const counter = (shop: string, user: string) => mount(<Counter shop={shop} user={user} />);
    const button = ({ tag }: Host) => tag === "button";
    try {
      counter("a", "x").click(button);
      expect(counter("a", "x").get(button).props["data-pins"]).toEqual([pin]);
      expect(counter("a", "y").get(button).props["data-pins"]).toEqual([]);
      expect(counter("b", "x").get(button).props["data-pins"]).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps exact barcode resolution independent of the pinned size", () => {
    const visible = counterGrid([belt], [tile(shirt, medium)]);
    expect(resolveScanOutcome("21103", visible.map(entry => entry.product), [shirt, belt]))
      .toMatchObject({ kind: "match", product: shirt, sellingUnit: large });
  });

  it("discards malformed preferences and unknown actions, and limits pins", () => {
    for (const raw of ["{", "null", null, "[]"]) expect(parsePrefs(raw)).toEqual(empty);
    expect(parsePrefs(JSON.stringify({ actions: ["hold", "charge", "hold"], pins: [1, pin, pin] })))
      .toEqual({ actions: ["hold"], pins: [pin] });
    expect(parsePrefs(JSON.stringify({ pins: Array.from({ length: 11 }, (_, i) => String(i)) })).pins).toHaveLength(8);
  });

  it("omits ambiguous default-size shortcuts while keeping unrelated suggestions", () => {
    const products = [shirt, belt];
    expect(unpinnedProducts(products, [tile(shirt, large)])).toEqual([belt]);
    expect(unpinnedProducts(products, [])).toEqual([shirt, belt]);
    expect(unpinnedProducts(products, [tile(shirt, large), tile(belt)])).toEqual([]);
  });

  it("keeps distinct sizes, lifts favourites from beyond the search limit and avoids duplicates", () => {
    const pinned = resolvePins([pin, beltKey], catalogue);
    expect(counterGrid([belt], pinned).map(row => row.key)).toEqual([pin, beltKey]);
    expect(counterGrid([belt, shirt], pinned).map(row => row.key)).toEqual([pin, beltKey, tile(shirt, medium).key]);
    expect(counterGrid([belt, shirt], []).map(row => row.product)).toEqual([belt, shirt]);
  });

  it("never substitutes a default size for a missing, disabled or deleted favourite", () => {
    for (const product of [{ ...shirt, isActive: false }, { ...shirt, status: "inactive" },
      { ...shirt, sellingUnits: [medium] }, { ...shirt, sellingUnits: [{ ...large, isActive: false }] },
      { ...shirt, deletedAt: "2026-01-01" }]) {
      expect(resolvePins([pin, "bad", tile(shirt).key], new Map([[shirt.id, product]]))).toEqual([]);
    }
    expect(resolvePins([pin], new Map())).toEqual([]);
  });

  it("uses live size price and quantity for the tile and charges the selected size", () => {
    const current = { ...shirt, packagingMode: "per_pack" as const, stockBaseQty: 90,
      sellingUnits: [medium, { ...large, defaultPrice: 610, onHandQty: 2 }] };
    const [row] = resolvePins([pin], new Map([[shirt.id, current]]));
    const html = renderToStaticMarkup(<ProductCard product={row.product} selectedUnit={row.unit} pinned
      t={((k: string) => k) as Translate} onAdd={() => undefined} />);
    expect(html).toContain("₹610");
    expect(html).toContain("billing.search.stockLow");
    const cart = mergeCartProduct([], current, (_, __, u) => ({
      rate: u!.defaultPrice,
      pricing: { explanation: "", appliedRuleType: "base", originalUnitPrice: u!.defaultPrice, confidence: 1, requiresApproval: false },
    }), { sellingUnit: row.unit });
    expect(cart[0]).toMatchObject({ rate: 610, quantity: 1, unit: "L" });
  });

  it("searches by barcode, toggles shortcuts and saves only the chosen IDs in cashier order", () => {
    const save = vi.fn(() => true);
    const ui = mount(<CounterEditor index={index} catalogue={catalogue} prefs={empty} close={vi.fn()} onSave={save} />);
    ui.click(byText("billing.summary.discount"));
    ui.click(byItem("Belt"));
    ui.retype(h => h.tag === "input", "21103");
    expect(ui.all(byItem("Indigo · M"))).toHaveLength(0);
    ui.click(byItem("Indigo · L"));
    ui.click(byLabel("billing.pins.upIndigo · L"));
    expect(save).not.toHaveBeenCalled();
    ui.click(byText("billing.pins.save"));
    expect(save).toHaveBeenCalledWith({ actions: ["discount"], pins: [pin, beltKey] });
  });

  it("leaves unsaved edits out of preferences and reports a storage failure", () => {
    const close = vi.fn();
    const save = vi.fn(() => false);
    const ui = mount(<CounterEditor index={index} catalogue={catalogue} prefs={{ pins: [pin], actions: [] }} close={close} onSave={save} />);
    ui.click(byLabel("billing.cart.removeIndigo · L"));
    ui.click(byText("billing.pins.save"));
    expect(save).toHaveBeenCalledWith(empty);
    expect(ui.get(h => h.props.role === "alert").props.children).toEqual("billing.pins.error");
    expect(close).not.toHaveBeenCalled();
    ui.click(byText("billing.pins.cancel"));
    expect(close).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
  });
});
