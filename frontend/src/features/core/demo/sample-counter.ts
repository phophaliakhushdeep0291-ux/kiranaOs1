import {
  calculateCartSubtotal,
  calculateGrandTotal,
  computeChangeDue,
} from "../billing/pages/billing-calculations";
import type { CartItem } from "../billing/pages/billing-types";

// This practice counter intentionally has no persistence, credentials or network.
export const inventory = {
  clothing: [
    { en: "Indigo shirt", hi: "इंडिगो शर्ट", size: "M", price: 500, stock: 5 },
    { en: "Indigo shirt", hi: "इंडिगो शर्ट", size: "L", price: 600, stock: 4 },
    { en: "Linen kurta", hi: "लिनन कुर्ता", size: "M", price: 850, stock: 6 },
    { en: "Cotton tee", hi: "कॉटन टीशर्ट", size: "S", price: 399, stock: 8 },
  ],
  cafe: [
    { en: "Masala chai", hi: "मसाला चाय", size: "", price: 30, stock: 24 },
    { en: "Cold coffee", hi: "कोल्ड कॉफी", size: "", price: 120, stock: 10 },
    { en: "Veg sandwich", hi: "वेज सैंडविच", size: "", price: 110, stock: 8 },
    { en: "Butter toast", hi: "बटर टोस्ट", size: "", price: 60, stock: 6 },
  ],
} as const;

export type Trade = keyof typeof inventory;
export interface Receipt {
  id: number;
  lines: number[];
  total: number;
  tender: number;
  change: number;
}

export function newCounter(trade: Trade) {
  const products = inventory[trade];
  return {
    trade,
    online: true,
    stock: products.map((p) => Number(p.stock)),
    cart: products.map(() => 0),
    sales: [] as Receipt[],
    received: new Map<number, Receipt>(),
    retried: false,
  };
}
export type Counter = ReturnType<typeof newCounter>;
export type Action =
  | { type: "edit"; index: number; delta: 1 | -1 }
  | { type: "save"; tender: number }
  | { type: "connection" | "retry" | "reset" };

export function billTotal(s: Counter) {
  const cart: CartItem[] = s.cart.map((quantity, i) => {
    const item = inventory[s.trade][i];
    return {
      product: { id: s.trade + i, name: item.en } as CartItem["product"],
      quantity,
      rate: item.price,
      unit: "piece",
    };
  });
  return calculateGrandTotal(calculateCartSubtotal(cart), 0);
}

// Simulate a receiving till keyed by receipt ID. Stock is deducted only on save.
function receive(s: Counter, rows: Receipt[]) {
  const received = new Map(s.received);
  for (const row of rows) if (!received.has(row.id)) received.set(row.id, row);
  return received;
}

export function updateCounter(s: Counter, action: Action): Counter {
  switch (action.type) {
    case "edit": {
      const { index, delta } = action;
      const next = s.cart[index] + delta;
      if (!Number.isInteger(next) || next < 0 || next > s.stock[index]) return s;
      const cart = s.cart.slice();
      cart[index] = next;
      return { ...s, cart, retried: false };
    }
    case "save": {
      const total = billTotal(s);
      const { tender } = action;
      if (!total || !Number.isSafeInteger(tender) || tender < total) return s;
      const row = {
        id: s.sales.length + 1,
        lines: s.cart.slice(),
        total,
        tender,
        change: computeChangeDue(tender, total),
      };
      return {
        ...s,
        sales: [...s.sales, row],
        cart: s.cart.map(() => 0),
        stock: s.stock.map((q, i) => q - s.cart[i]),
        retried: false,
        received: s.online ? receive(s, [row]) : s.received,
      };
    }
    case "connection":
      return { ...s, online: !s.online, retried: false, received: s.online ? s.received : receive(s, s.sales) };
    case "retry": {
      const last = s.sales.at(-1);
      return last && s.online ? { ...s, received: receive(s, [last]), retried: true } : s;
    }
    case "reset":
      return newCounter(s.trade);
  }
}

export function ledger(s: Counter) {
  const sum = (rows: Receipt[]) => rows.reduce((n, r) => n + r.total, 0);
  const local = sum(s.sales);
  const server = sum([...s.received.values()]);
  return { local, server, pending: local - server, queued: s.sales.length - s.received.size };
}
