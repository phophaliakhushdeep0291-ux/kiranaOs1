import * as React from "react";
import { QueryClient, QueryClientContext } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingDraft, HeldBill } from "@/features/core/billing/pages/billing-types";

/**
 * A cleared cart must not lend its bill id to the next customer.
 *
 * The server treats `clientBillId` as the bill: a second save under the same id
 * gets the first bill back. That is what makes a retry safe, and it is why a
 * DIFFERENT sale under an old id is lost — the till says "saved" and shows the
 * previous customer's number. It took one lost reply, one "Clear cart" and one
 * more customer.
 *
 * This drives the real BillingPage rather than reading its source. The repo has
 * no DOM library, so the page is called as a function under a small hook runtime
 * and the test presses the same props its buttons are given. Its children are
 * not rendered. TanStack's mutation is the real one, because what a late answer
 * is allowed to touch depends on how it hands callbacks to a superseded save.
 */

const world = vi.hoisted(() => {
  const target = new EventTarget();
  const windowStub = Object.assign(target, {
    location: { search: "", pathname: "/billing", href: "http://localhost/billing", origin: "http://localhost" },
    innerWidth: 1280,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    open: () => null,
  });
  (globalThis as Record<string, unknown>).window = windowStub;
  (globalThis as Record<string, unknown>).document = { documentElement: { dataset: {} }, body: { style: {}, setAttribute: () => undefined, removeAttribute: () => undefined } };
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  } });
  return {
    settings: new Map<string, unknown>(),
    toasts: [] as Array<{ title?: string; description?: string }>,
    createBill: vi.fn(),
    createBillLocalFirst: vi.fn(),
    products: { data: [] as unknown[], isLoading: false, isFetching: false, isPlaceholderData: false, isError: false, refetch: () => undefined },
    customers: { data: [] as unknown[] },
    idle: { data: undefined, isLoading: false },
    allowed: { allowed: true, reason: "" },
    session: { shop: { id: "shop-1" }, user: { id: "user-1" } },
    online: { isOnline: true },
    rules: { rules: [] as unknown[] },
    t: (key: string) => key,
  };
});

vi.mock("@/lib/offline/db", () => {
  // Structured-clone on the way in and out, as IndexedDB does: a draft that only
  // survives by sharing an object with the page has not been saved.
  const read = (key: string) => (world.settings.has(key) ? structuredClone(world.settings.get(key)) : null);
  const write = (key: string, value: unknown) => { world.settings.set(key, structuredClone(value)); };
  const offlineDB = {
    getSetting: vi.fn(async (key: string) => read(key)),
    setSetting: vi.fn(async (key: string, value: unknown) => write(key, value)),
    delete: vi.fn(async (_store: string, key: string) => { world.settings.delete(key); }),
    getAll: vi.fn(async () => []),
    transaction: vi.fn(async (_stores: string[], run: (tx: unknown) => Promise<unknown>) =>
      run({ setSetting: async (key: string, value: unknown) => write(key, value) })),
  };
  // What sync walks when it swaps a till's id for the server's.
  const table = (name: string) => ({
    toArray: async () => (name === "settings" ? [...world.settings.keys()].map((key) => ({ key, value: read(key) })) : []),
    put: async (row: { key: string; value: unknown }) => write(row.key, row.value),
  });
  const dexieDB = { table, transaction: async (_mode: string, _tables: unknown[], run: () => Promise<unknown>) => run() };
  return { offlineDB, dexieDB, rowMatchesCurrentScope: () => true };
});
vi.mock("@/features/core/billing/api", () => ({ createBill: world.createBill, listBills: vi.fn() }));
vi.mock("@/features/core/billing/local-actions", () => ({ createBillLocalFirst: world.createBillLocalFirst }));
vi.mock("@/features/core/products/queries", () => ({ useListProducts: () => world.products }));
vi.mock("@/features/core/products/local-actions", () => ({ bindProductBarcodeLocalFirst: vi.fn(), createProductLocalFirst: vi.fn() }));
vi.mock("@/lib/api/client", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("@/types/api")),
  useConfirmBill: (await import("@/features/core/billing/queries")).useConfirmBill,
  useListCustomers: () => world.customers,
  getListBillsQueryKey: () => ["bills"],
}));
vi.mock("@/features/core/auth/useAuth", () => ({ useAuth: () => world.session }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: (entry: { title?: string }) => { world.toasts.push(entry); } }) }));
vi.mock("@/features/core/sync", () => ({ useOfflineStatus: () => world.online }));
vi.mock("@/features/core/subscription", () => ({ useFeature: () => world.allowed }));
vi.mock("@/features/core/staff/permissions", () => ({ usePermission: () => world.allowed }));
vi.mock("@/features/core/pricing/pricing-rules-cache", () => ({ useShopPricingRules: () => world.rules }));
vi.mock("@/features/core/settings/i18n", () => ({ useAppLanguage: () => ({ t: world.t, language: "en" }) }));
vi.mock("wouter", () => ({ useLocation: () => ["/billing", () => undefined], Link: () => null }));
vi.mock("@/lib/activity", () => ({
  ACTIVITY_EVENTS: {}, trackEvent: vi.fn(), usePersonalization: () => world.idle,
  matchSearchSuggestions: () => [], preferredFilterFor: () => null, trendingProductIds: () => [],
  suggestNextProducts: () => ({ reason: null, productIds: [] }),
}));
vi.mock("@tanstack/react-query", async (original) => ({ ...(await original<object>()), useQuery: () => world.idle, useQueryClient: () => queryClient }));

const queryClient = new QueryClient();

const { ApiClientError } = await import("@/lib/api/http");
const { BILLING_DRAFT_KEY, HELD_BILLS_KEY } = await import("@/features/core/billing/pages/open-bills");
const { ConfirmDialog } = await import("@/components/shared/ConfirmDialog");
const { BillingSummary } = await import("@/features/core/billing/pages/components/BillingSummary");
const { BillingSearch } = await import("@/features/core/billing/pages/components/BillingSearch");
const { OpenBillsBar } = await import("@/features/core/billing/pages/components/OpenBillsBar");
const { replaceReferencesMany } = await import("@/features/core/sync/sync-id-mapping");
const { default: BillingPage } = await import("@/features/core/billing/pages/BillingPage");

type Props = Record<string, any>;
type Slot = Record<string, any>;

/** Just enough of React to run one component's hooks: state, refs, memo, effects. */
function mountPage() {
  const slots: Slot[] = [];
  let cursor = 0;
  let dirty = true;
  let mounted = true;
  let tree: unknown = null;
  let effects: Slot[] = [];
  const slot = (create: () => Slot) => (slots[cursor] ??= create(), slots[cursor++]);
  const changed = (before: unknown[] | undefined, after: unknown[] | undefined) =>
    !before || !after || before.length !== after.length || after.some((value, index) => !Object.is(value, before[index]));
  const useState = (initial: unknown) => {
    const cell = slot(() => {
      const made: Slot = { value: typeof initial === "function" ? (initial as () => unknown)() : initial };
      made.set = (next: unknown) => {
        if (!mounted) return; // React drops an update to a page that is gone.
        const value = typeof next === "function" ? (next as (previous: unknown) => unknown)(made.value) : next;
        if (!Object.is(value, made.value)) { made.value = value; dirty = true; }
      };
      return made;
    });
    return [cell.value, cell.set];
  };
  const useMemo = (create: () => unknown, deps?: unknown[]) => {
    const cell = slot(() => ({}));
    if (changed(cell.deps, deps)) { cell.value = create(); cell.deps = deps; }
    return cell.value;
  };
  const useEffect = (run: () => unknown, deps?: unknown[]) => {
    const cell = slot(() => ({}));
    if (changed(cell.deps, deps)) { cell.run = run; cell.deps = deps; effects.push(cell); }
  };
  const dispatcher = {
    useState, useMemo, useEffect, useLayoutEffect: useEffect, useInsertionEffect: useEffect,
    useRef: (initial: unknown) => slot(() => ({ current: initial })),
    useCallback: (callback: unknown, deps?: unknown[]) => useMemo(() => callback, deps),
    useContext: (context: { _currentValue: unknown }) => (context === (QueryClientContext as unknown) ? queryClient : context._currentValue),
    useDeferredValue: (value: unknown) => value,
    useDebugValue: () => undefined,
    useSyncExternalStore: (subscribe: (notify: () => void) => () => void, snapshot: () => unknown) => {
      const [, refresh] = useState(null) as [unknown, (value: unknown) => void];
      useEffect(() => subscribe(() => refresh({})), [subscribe]);
      return snapshot();
    },
  };
  const internals = (React as unknown as { __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: { ReactCurrentDispatcher: { current: unknown } } }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
  const flush = () => {
    for (let pass = 0; dirty && mounted; pass += 1) {
      if (pass > 60) throw new Error("BillingPage never stopped rendering");
      dirty = false;
      cursor = 0;
      const previous = internals.ReactCurrentDispatcher.current;
      internals.ReactCurrentDispatcher.current = dispatcher;
      try { tree = (BillingPage as () => unknown)(); } finally { internals.ReactCurrentDispatcher.current = previous; }
      const due = effects;
      effects = [];
      for (const cell of due) { cell.cleanup?.(); const cleanup = cell.run(); cell.cleanup = typeof cleanup === "function" ? cleanup : undefined; }
    }
  };
  const settle = async () => {
    for (let turn = 0; turn < 8; turn += 1) { flush(); await new Promise((resolve) => setTimeout(resolve, 0)); }
    flush();
  };
  const all = (type: unknown): Props[] => {
    const found: Props[] = [];
    const walk = (node: any) => {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (!node || typeof node !== "object" || !("props" in node)) return;
      if (node.type === type) found.push(node.props);
      walk(node.props.children);
    };
    walk(tree);
    return found;
  };
  const only = (type: unknown): Props => {
    const [props] = all(type);
    if (!props) throw new Error(`Not on screen: ${String((type as { name?: string }).name ?? type)}`);
    return props;
  };
  const summary = () => only(BillingSummary);
  const clearDialog = () => all(ConfirmDialog).find((props) => props.title === "billing.page.clearBillTitle")!;
  return {
    settle,
    summary,
    clearDialog,
    cart: () => summary().cart as Array<{ product: { id: string }; quantity: number }>,
    names: () => (summary().cart as Array<{ product: { id: string } }>).map((item) => item.product.id),
    busy: () => only("fieldset").disabled as boolean,
    openBills: () => (all(OpenBillsBar)[0]?.bills ?? []) as Array<{ id: string; active: boolean }>,
    async add(id: string) { only(BillingSearch).onAddProduct(product(id)); await settle(); },
    /** A coupon is one of the things that can only be saved online. */
    async coupon() {
      summary().setDiscount(10);
      summary().setDiscountReason("Festival");
      await settle();
      summary().onCouponApplied("offer-1", 10, "SAVE10");
      await settle();
    },
    async save() { summary().onConfirmBill(); await settle(); },
    async clear() { summary().onClearCart(); await settle(); clearDialog().onConfirm(); await settle(); },
    async removeLine(index = 0) {
      const { cartItemKey } = await import("@/features/core/billing/pages/billing-types");
      summary().onRemoveItem(cartItemKey(summary().cart[index]));
      await settle();
    },
    async resume(id: string) { all(OpenBillsBar)[0].onSwitch(id); await settle(); },
    async hold() { summary().onHoldBill(); await settle(); },
    /** Leave Billing for another screen: effects clean up, later state updates go nowhere. */
    leave() { mounted = false; slots.forEach((cell) => cell.cleanup?.()); },
  };
}

function product(id: string) {
  return { id, name: id, category: "Grocery", defaultPricePerRateUnit: 500, sellingPrice: 500, displayUnit: "piece", rateUnit: "piece", stockTrackingEnabled: false, gstRate: 0 };
}

const open: Array<ReturnType<typeof mountPage>> = [];
async function openBilling() {
  const page = mountPage();
  open.push(page);
  await page.settle();
  return page;
}

/** What each save was sent under, and what it was selling. */
const sent = (save: typeof world.createBill) => save.mock.calls.map(([data]) => ({ id: data.clientBillId as string, items: data.items.map((item: { productId: string }) => item.productId) }));
const draft = () => world.settings.get(BILLING_DRAFT_KEY) as BillingDraft | undefined;
const held = () => (world.settings.get(HELD_BILLS_KEY) ?? []) as HeldBill[];
const lostReply = () => new ApiClientError("Request timed out. Check your connection and try again.", 408, { code: "REQUEST_TIMEOUT" });
const saved = (data: { clientBillId: string }) => ({ id: `server-${data.clientBillId}`, billNumber: "INV-1", items: [] });
function later<T>() {
  let answer!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { answer = resolve; });
  return { promise, answer };
}

const MAYBE_SAVED = "billing.page.clearBillMaybeSaved";

beforeEach(async () => {
  world.settings.clear();
  world.toasts.length = 0;
  vi.stubGlobal("navigator", { onLine: true });
  world.online.isOnline = true;
  world.products.data = ["rice", "soap", "tea", "paneer"].map(product);
  world.createBill.mockReset().mockImplementation(async (data) => saved(data));
  world.createBillLocalFirst.mockReset().mockImplementation(async (data) => saved(data));
  // A fresh app start. The page keeps a module-level copy of the draft, and only
  // reading a stored one replaces it, so load an empty bill and walk away.
  world.settings.set(BILLING_DRAFT_KEY, { cart: [] });
  const blank = await openBilling();
  blank.leave();
  world.settings.clear();
});

afterEach(() => {
  open.splice(0).forEach((page) => page.leave());
  vi.unstubAllGlobals();
});

describe("the bill id after the cart is cleared", () => {
  it("rings up the next customer under a new id when the first reply was lost", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(lostReply());
    await page.save();
    expect(page.names()).toEqual(["rice"]); // still open: the till heard nothing

    await page.clear();
    expect(page.names()).toEqual([]);
    await page.add("soap");
    await page.coupon();
    await page.save();

    const [first, next] = sent(world.createBill);
    expect(first.items).toEqual(["rice"]);
    expect(next.items).toEqual(["soap"]);
    expect(next.id).not.toBe(first.id);
  });

  it("does the same when the next sale is an ordinary one, saved on the till first", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(lostReply());
    await page.save();
    await page.clear();
    await page.add("soap");
    await page.save();

    expect(sent(world.createBillLocalFirst)[0].items).toEqual(["soap"]);
    expect(sent(world.createBillLocalFirst)[0].id).not.toBe(sent(world.createBill)[0].id);
  });

  it("keeps the new id through a reload", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(lostReply());
    await page.save();
    await page.clear();
    await page.add("soap");
    const nextId = draft()?.activeBillId;
    page.leave();

    const reloaded = await openBilling();
    expect(reloaded.names()).toEqual(["soap"]);
    await reloaded.save();
    expect(sent(world.createBillLocalFirst)[0].id).toBe(nextId);
    expect(nextId).not.toBe(sent(world.createBill)[0].id);
  });
});

describe("an honest retry keeps its id", () => {
  it("saves the same open bill again under the same id", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(lostReply());
    await page.save();
    await page.save();

    const [first, retry] = sent(world.createBill);
    expect(retry).toEqual(first);
    expect(page.names()).toEqual([]);
  });

  it("and after a reload, and after being parked and resumed", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValue(lostReply());
    await page.save();
    page.leave();

    const reloaded = await openBilling();
    expect(reloaded.names()).toEqual(["rice"]);
    await reloaded.save();
    const { id } = sent(world.createBill)[0];
    await reloaded.hold();
    expect(held().map((bill) => bill.id)).toEqual([id]);
    await reloaded.resume(id);
    await reloaded.save();

    expect(sent(world.createBill).map((bill) => bill.id)).toEqual([id, id, id]);
  });
});

describe("when sync brings the bill back before the retry", () => {
  /** The reply was lost but the bill was saved, so the next pull maps the till's id to the server's. */
  async function lostThenSynced() {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(lostReply());
    await page.save();
    const { id } = sent(world.createBill)[0];
    return { page, id, sync: () => replaceReferencesMany(new Map([[id, "server-bill-1"]])) };
  }

  it("still retries the open bill under its own id after a reload", async () => {
    const { page, id, sync } = await lostThenSynced();
    await sync();
    page.leave();
    const reloaded = await openBilling();
    expect(reloaded.names()).toEqual(["rice"]);
    await reloaded.save();
    expect(sent(world.createBill).map((bill) => bill.id)).toEqual([id, id]);
  });

  it("and after being parked and resumed", async () => {
    const { page, id, sync } = await lostThenSynced();
    await page.hold();
    await sync();
    page.leave();
    const reloaded = await openBilling();
    await reloaded.resume(id);
    await reloaded.save();
    expect(sent(world.createBill).map((bill) => bill.id)).toEqual([id, id]);
  });
});

describe("what the clear dialog says", () => {
  async function dialogAfter(error: unknown) {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(error);
    await page.save();
    page.summary().onClearCart();
    await page.settle();
    return String(page.clearDialog().description);
  }

  it.each([
    ["the request timed out", lostReply()],
    ["the connection dropped", new TypeError("Failed to fetch")],
    ["the server or a proxy failed", new ApiClientError("Bad gateway", 502)],
  ])("warns that the bill may be saved when %s", async (_case, error) => {
    expect(await dialogAfter(error)).toContain(MAYBE_SAVED);
  });

  it("does not warn when the server refused it", async () => {
    expect(await dialogAfter(new ApiClientError("Coupon expired", 422))).not.toContain(MAYBE_SAVED);
  });

  it("does not warn when the till was offline and never sent it", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    expect(await dialogAfter(lostReply())).not.toContain(MAYBE_SAVED);
    expect(world.createBill).not.toHaveBeenCalled();
  });

  it("does not warn about an ordinary bill, even one the till could not save", async () => {
    const page = await openBilling();
    await page.add("rice");
    page.summary().onClearCart();
    await page.settle();
    expect(page.clearDialog().description).not.toContain(MAYBE_SAVED);
    page.clearDialog().onCancel();
    world.createBillLocalFirst.mockRejectedValueOnce(new Error("Storage is full"));
    await page.save();
    page.summary().onClearCart();
    await page.settle();
    expect(page.clearDialog().description).not.toContain(MAYBE_SAVED);
  });

  it("still warns when a later try is refused: that says nothing about the first one", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(lostReply()).mockRejectedValueOnce(new ApiClientError("Owner approval needed", 403));
    await page.save();
    await page.save();
    page.summary().onClearCart();
    await page.settle();
    expect(page.clearDialog().description).toContain(MAYBE_SAVED);
  });

  it("still warns when the coupon is dropped and the till itself then refuses the bill", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(lostReply());
    await page.save();
    page.summary().onCouponApplied("", 0, "");
    await page.settle();
    world.createBillLocalFirst.mockRejectedValueOnce(new ApiClientError("Not enough stock", 422));
    await page.save();
    expect(world.createBillLocalFirst).toHaveBeenCalledTimes(1);
    page.summary().onClearCart();
    await page.settle();
    expect(page.clearDialog().description).toContain(MAYBE_SAVED);
  });

  it("remembers across a reload, even one in the middle of the save, and across parking", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockReturnValueOnce(new Promise(() => undefined));
    await page.save();
    page.leave();

    const reloaded = await openBilling();
    const id = draft()!.activeBillId!;
    await reloaded.hold();
    reloaded.summary().onClearCart();
    await reloaded.add("soap");
    reloaded.summary().onClearCart();
    await reloaded.settle();
    expect(reloaded.clearDialog().description).not.toContain(MAYBE_SAVED); // another bill
    reloaded.clearDialog().onCancel();
    await reloaded.resume(id);
    reloaded.summary().onClearCart();
    await reloaded.settle();
    expect(reloaded.clearDialog().description).toContain(MAYBE_SAVED);
  });
});

describe("emptying the cart by hand", () => {
  it("asks first when the last line comes off a bill that may be saved", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.add("tea");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(lostReply());
    await page.save();
    await page.removeLine();
    expect(page.names()).toEqual(["tea"]); // correcting a bill is still correcting it
    expect(page.clearDialog().open).toBe(false);

    await page.removeLine();
    expect(page.names()).toEqual(["tea"]);
    expect(page.clearDialog().open).toBe(true);
    page.clearDialog().onConfirm();
    await page.settle();
    await page.add("soap");
    await page.save();
    expect(sent(world.createBillLocalFirst)[0].id).not.toBe(sent(world.createBill)[0].id);
  });

  it("asks the same when the last line's quantity is set to nothing", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    world.createBill.mockRejectedValueOnce(lostReply());
    await page.save();
    const { cartItemKey } = await import("@/features/core/billing/pages/billing-types");
    page.summary().onUpdateQty(cartItemKey(page.summary().cart[0]), 0);
    await page.settle();
    expect(page.names()).toEqual(["rice"]);
    expect(page.clearDialog().open).toBe(true);
  });

  it("stays the same bill, with no question, when nothing was sent under its id", async () => {
    const page = await openBilling();
    await page.add("rice");
    const { activeBillId } = draft()!;
    await page.removeLine();
    expect(page.names()).toEqual([]);
    expect(page.clearDialog().open).toBe(false);
    expect(draft()!.activeBillId).toBe(activeBillId);
  });
});

describe("a table's bill", () => {
  const TABLE: HeldBill = {
    id: "bill-table-3", label: "T3", createdAt: new Date().toISOString(), tableId: "table-3", customerName: "T3",
    cart: [{ product: product("paneer") as never, quantity: 2, rate: 500, unit: "piece" }],
  };
  /** As `openTableInBilling` leaves it: loaded in the workspace AND still parked. */
  function seat() {
    const { id, label: _label, createdAt: _createdAt, ...rest } = TABLE;
    world.settings.set(HELD_BILLS_KEY, [TABLE]);
    world.settings.set(BILLING_DRAFT_KEY, { ...rest, activeBillId: id });
  }

  it("stays open when its cart is cleared and a walk-in is billed next", async () => {
    seat();
    const page = await openBilling();
    expect(page.names()).toEqual(["paneer"]);
    await page.clear();
    expect(draft()).toMatchObject({ cart: [] });
    expect(draft()!.activeBillId).not.toBe(TABLE.id);

    await page.add("soap");
    await page.save();
    expect(sent(world.createBillLocalFirst)[0].id).not.toBe(TABLE.id);
    expect(held()).toEqual([TABLE]);
  });

  it("is still freed when it is the bill that was paid", async () => {
    seat();
    const page = await openBilling();
    await page.save();
    expect(sent(world.createBillLocalFirst)[0].id).toBe(TABLE.id);
    expect(held()).toEqual([]);
  });
});

describe("an answer that arrives late", () => {
  it("cannot meet the next cart while the till waits for it: the counter is locked", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    const reply = later<unknown>();
    world.createBill.mockReturnValueOnce(reply.promise);
    await page.save();
    expect(page.busy()).toBe(true);
    await page.clear(); // even if the press got through
    expect(page.names()).toEqual(["rice"]);

    reply.answer(saved(world.createBill.mock.calls[0][0]));
    await page.settle();
    expect(page.busy()).toBe(false);
    expect(page.names()).toEqual([]);
  });

  it("leaves the next customer's saved draft alone when Billing was left and reopened meanwhile", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    const reply = later<unknown>();
    world.createBill.mockReturnValueOnce(reply.promise);
    await page.save();
    page.leave();

    const reopened = await openBilling();
    await reopened.clear();
    await reopened.add("soap");
    reply.answer(saved(world.createBill.mock.calls[0][0]));
    await reopened.settle();
    expect(reopened.names()).toEqual(["soap"]);
    expect(draft()?.cart?.map((item) => item.product.id)).toEqual(["soap"]);
    reopened.leave();

    expect((await openBilling()).names()).toEqual(["soap"]);
  });

  it("takes only its own table out of the open bills, not the ones parked since", async () => {
    const table: HeldBill = { id: "bill-table-3", label: "T3", createdAt: new Date().toISOString(), tableId: "table-3", cart: [{ product: product("paneer") as never, quantity: 2, rate: 500, unit: "piece" }] };
    world.settings.set(HELD_BILLS_KEY, [table]);
    world.settings.set(BILLING_DRAFT_KEY, { activeBillId: table.id, tableId: table.tableId, cart: table.cart });
    const page = await openBilling();
    await page.coupon();
    const reply = later<unknown>();
    world.createBill.mockReturnValueOnce(reply.promise);
    await page.save();
    page.leave();

    const reopened = await openBilling();
    await reopened.hold();
    const walkIn = draft()!.activeBillId!;
    await reopened.add("soap");
    await reopened.hold();
    expect(held().map((bill) => bill.id)).toEqual([walkIn, table.id]);
    reply.answer(saved(world.createBill.mock.calls[0][0]));
    await reopened.settle();
    expect(held().map((bill) => bill.id)).toEqual([walkIn]);
  });

  it("does not empty the next cart when a second try freed the counter first", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.coupon();
    const reply = later<unknown>();
    world.createBill.mockReturnValueOnce(reply.promise).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await page.save();
    // The save lock gives up after 15 seconds and lets another try through.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 16_000);
    await page.save();
    clock.mockRestore();
    expect(sent(world.createBill)).toHaveLength(2);

    await page.clear();
    await page.add("soap");
    const nextId = draft()!.activeBillId;
    reply.answer(saved(world.createBill.mock.calls[0][0]));
    await page.settle();
    expect(page.names()).toEqual(["soap"]);
    expect(draft()).toMatchObject({ activeBillId: nextId });
  });
});

describe("ordinary bills", () => {
  it("are saved once each, under their own ids, with an empty cart in between", async () => {
    const page = await openBilling();
    await page.add("rice");
    await page.save();
    expect(page.names()).toEqual([]);
    await page.add("soap");
    await page.save();
    const bills = sent(world.createBillLocalFirst);
    expect(bills.map((bill) => bill.items)).toEqual([["rice"], ["soap"]]);
    expect(new Set(bills.map((bill) => bill.id)).size).toBe(2);
    expect(world.createBill).not.toHaveBeenCalled();
  });

  it("park and resume under one id when New bill is pressed", async () => {
    const page = await openBilling();
    await page.add("rice");
    const { activeBillId } = draft()!;
    await page.hold();
    expect(draft()!.activeBillId).not.toBe(activeBillId);
    expect(page.openBills().map((bill) => bill.id)).toEqual([draft()!.activeBillId, activeBillId]);
  });
});
