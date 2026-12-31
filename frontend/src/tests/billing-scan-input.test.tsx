import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/types/api";
import { BillingSearch } from "@/features/core/billing/pages/components/BillingSearch";
import { mount, type Host } from "./support/mount-and-type";

vi.mock("@/features/core/settings/i18n", async (load) => ({
  ...await load<typeof import("@/features/core/settings/i18n")>(),
  useAppLanguage: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/activity", () => ({
  ACTIVITY_EVENTS: { BARCODE_SCANNED: "barcode" }, trackEvent: vi.fn(),
  useSearchTracking: () => ({ notifySelection: vi.fn() }),
}));
vi.mock("@/features/core/products/product-knowledge", () => ({ lookupKnownProduct: async () => null }));

const soap = { id: "soap", name: "Soap", stockBaseQty: 10, defaultPricePerRateUnit: 50 } as Product;
const rice = { ...soap, id: "rice", name: "Rice", barcode: "21103" };
const input = ({ props }: Host) => props["data-testid"] === "input-product-search";
const noop = () => {};

function till() {
  const add = vi.fn();
  function Counter() {
    // Hold the grid at its previous result while the scanner types and presses Enter.
    const [search, setSearch] = useState("soap");
    const props: ComponentProps<typeof BillingSearch> = {
      isOnline: false, draftRestored: false, cartLength: 0, onHideDraftRestored: noop,
      search, onSearchChange: setSearch, searchInputRef: { current: null },
      productsLoading: false, counter: { key: null } as ComponentProps<typeof BillingSearch>["counter"],
      pins: [], catalogue: new Map([[soap.id, soap], [rice.id, rice]]),
      searchSettled: search === "soap", filteredProducts: [soap], allProducts: [soap, rice], onAddProduct: add,
      onBindBarcode: async () => {}, onCreateProductWithBarcode: noop, categories: [],
      selectedCategory: "all", onSelectedCategoryChange: noop, recentProducts: [],
      voiceVisible: false, onToggleVoice: noop, onHoldBill: noop, onApplyDiscount: noop,
      onApplyCoupon: noop, onChooseCustomer: noop,
    };
    return <BillingSearch {...props} />;
  }
  const view = mount(<Counter />);
  const scan = (code: string) => {
    view.retype(input, code);
    view.get(input).props.onKeyDown({ key: "Enter", preventDefault: noop });
  };
  return { view, scan, add };
}

describe("scanner input during the billing search debounce", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {
      innerWidth: 1280, addEventListener: noop, removeEventListener: noop,
      matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("opens the bind sheet without adding the previous item for an unknown barcode", async () => {
    const { scan, view, add } = till();
    scan("8909999999999");
    await view.settle();
    expect(add).not.toHaveBeenCalled();
    expect(view.all(({ props }) => props["data-testid"] === "barcode-bind-skip")).toHaveLength(1);
  });

  it("ignores a short unrecognised code while the grid is stale", () => {
    const { scan, add } = till();
    scan("21109");
    expect(add).not.toHaveBeenCalled();
  });

  it("accepts repeat exact codes even when the grid is stale", () => {
    const { scan, add } = till();
    scan("21103");
    scan("21103");
    expect(add.mock.calls.map(([p]) => p.id)).toEqual(["rice", "rice"]);
  });

  it("keeps Enter on a matching typed name", () => {
    const { scan, add } = till();
    scan("soap");
    expect(add).toHaveBeenCalledWith(soap, undefined);
  });
});
