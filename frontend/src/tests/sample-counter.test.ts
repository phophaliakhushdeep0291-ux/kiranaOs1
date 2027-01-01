import { describe, expect, it } from "vitest";
import { billTotal, ledger, newCounter, updateCounter, type Counter } from "@/features/core/demo/sample-counter";

function add(s: Counter, index: number) {
  return updateCounter(s, { type: "edit", index, delta: 1 });
}

describe("sample counter", () => {
  it("separates sizes, calculates change, and ignores double submission", () => {
    const start = newCounter("clothing");
    const cart = add(add(add(start, 0), 1), 1);
    expect(billTotal(cart)).toBe(1700);
    const paid = updateCounter(cart, { type: "save", tender: 2000 });
    expect(paid.sales[0]).toEqual({ id: 1, lines: [1, 2, 0, 0], total: 1700, tender: 2000, change: 300 });
    expect(paid.stock).toEqual([4, 2, 6, 8]);
    expect(updateCounter(paid, { type: "save", tender: 2000 })).toBe(paid);
    expect(start.stock).toEqual([5, 4, 6, 8]);
  });

  it("reconnects multiple pending receipts once and preserves equal-valued sales", () => {
    let s = updateCounter(newCounter("clothing"), { type: "connection" });
    for (let i = 0; i < 2; i++) s = updateCounter(add(add(s, 0), 1), { type: "save", tender: 1100 });
    expect(ledger(s)).toEqual({ local: 2200, server: 0, pending: 2200, queued: 2 });
    expect(updateCounter(s, { type: "retry" })).toBe(s);
    s = updateCounter(s, { type: "connection" });
    for (let i = 0; i < 80; i++) s = updateCounter(s, { type: "retry" });
    expect(ledger(s)).toEqual({ local: 2200, server: 2200, pending: 0, queued: 0 });
    expect([...s.received.keys()]).toEqual([1, 2]);
    expect(s.stock).toEqual([3, 2, 6, 8]);
  });

  it("rejects short payments and stops at available stock", () => {
    let s = newCounter("cafe");
    for (let i = 0; i < 30; i++) s = add(s, 0);
    expect(billTotal(s)).toBe(720);
    for (const tender of [719, 0, Infinity, NaN]) expect(updateCounter(s, { type: "save", tender })).toBe(s);
    s = updateCounter(s, { type: "save", tender: 1000 });
    expect(add(s, 0)).toBe(s);
    expect(s.sales[0].change).toBe(280);
  });

  it("resets stock, pending receipts and connection for the selected trade", () => {
    const cafe = updateCounter(add(newCounter("cafe"), 1), { type: "save", tender: 120 });
    const offline = updateCounter(newCounter("clothing"), { type: "connection" });
    const clothes = updateCounter(add(offline, 1), { type: "save", tender: 600 });
    expect(updateCounter(clothes, { type: "reset" })).toEqual(newCounter("clothing"));
    expect(ledger(cafe).server).toBe(120);
    expect(cafe.stock[1]).toBe(9);
  });
});
