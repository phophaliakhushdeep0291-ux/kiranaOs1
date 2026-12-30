import { useMemo, useState } from "react";
import type { Product, ProductSellingUnit } from "@/types/api";
import { activeSellingUnits, defaultSellingUnit } from "../cart-product";

export const PIN_LIMIT = 8;
export const actionKeys = ["discount", "coupon", "customer", "hold"] as const;
export type CounterAction = typeof actionKeys[number];
export type CounterPrefs = { pins: string[]; actions: CounterAction[] };
export type Tile = { product: Product; unit?: ProductSellingUnit; key: string };

export function counterKey(shop?: string, user?: string) {
  return shop && user ? "artha:counter:v1:" + JSON.stringify([shop, user]) : null;
}

export function parsePrefs(raw: string | null): CounterPrefs {
  try {
    const data = JSON.parse(raw || "{}");
    const pins: string[] = Array.isArray(data.pins)
      ? data.pins.filter((x: unknown) => typeof x === "string") : [];
    return {
      pins: [...new Set(pins)].slice(0, PIN_LIMIT),
      actions: actionKeys.filter(k => Array.isArray(data.actions) && data.actions.includes(k)),
    };
  } catch {
    return { pins: [], actions: [] };
  }
}

export function useCounterPrefs(key: string | null) {
  const [revision, refresh] = useState(0);
  const prefs = useMemo(() => {
    try { return parsePrefs(key && localStorage.getItem(key)); }
    catch { return parsePrefs(null); }
  }, [key, revision]);
  function save(next: CounterPrefs) {
    if (!key) return false;
    try {
      localStorage.setItem(key, JSON.stringify(next));
      refresh(v => v + 1);
      return true;
    } catch { return false; }
  }
  return { key, prefs, save };
}

export function tile(product: Product, unit?: ProductSellingUnit): Tile {
  return { product, unit, key: JSON.stringify([product.id, unit?.id ?? null]) };
}

// With defined sizes or packs only a stable, active unit can be pinned.
// Never replace a retired size with the current default.
export function pinChoices(product: Product): Tile[] {
  if (product.deletedAt || product.isActive === false || product.status === "inactive") return [];
  if (!product.sellingUnits?.length) return [tile(product)];
  return activeSellingUnits(product).filter(unit => unit.id).map(unit => tile(product, unit));
}

// Resolve from the current catalogue so no price or stock is cached.
export function resolvePins(pins: string[], catalogue: Map<string, Product>): Tile[] {
  return pins.flatMap(key => {
    try {
      const product = catalogue.get(JSON.parse(key)[0]);
      return product ? pinChoices(product).filter(entry => entry.key === key) : [];
    } catch { return []; }
  });
}

export function counterGrid(products: Product[], pinned: Tile[]) {
  const seen = new Set(pinned.map(p => p.key));
  const rest = products.map(p => tile(p, defaultSellingUnit(p))).filter(p => !seen.has(p.key));
  return [...pinned, ...rest];
}

// Generic shortcuts add the default pack. Keep the labelled size choices
// unambiguous when the cashier has pinned that product to the grid.
export function unpinnedProducts(products: Product[], pins: Tile[]) {
  return pins.length ? products.filter(p => !pins.some(t => t.product.id === p.id)) : products;
}
