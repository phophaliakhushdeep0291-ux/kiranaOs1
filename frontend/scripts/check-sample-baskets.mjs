import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createServer } from "vite";

// Import from the counter itself, but calculate expected values separately in paise.
const vite = await createServer({
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true },
  resolve: { alias: { "@": resolve("src") } },
  optimizeDeps: { noDiscovery: true, include: [] },
});
try {
  const { calculateGrandTotal, calculateCartSubtotal, computeChangeDue } = await vite.ssrLoadModule(
    "/src/features/core/billing/pages/billing-calculations.ts",
  );
  const prices = Array.from({ length: 10_000 }, (_, i) => 500 + ((i * 157) % 99_000));
  const days = Array.from({ length: 30 }, () => ({ bills: 0, sales: 0, expected: 0 }));
  for (let n = 0; n < 100_000; n++) {
    const day = days[n % 30];
    const cart = [];
    let subtotal = 0;
    for (let j = 0; j < 1 + (n % 4); j++) {
      const price = prices[(n + 193 * j) % prices.length];
      const quantity = 1 + ((n + j) % 4);
      const extra = (n + j) % 7 === 0 ? 1350 : 0;
      const discount = (n + 3 * j) % 5 === 0 ? 755 : 0;
      subtotal += Math.max(0, quantity * (price + extra) - discount);
      cart.push({
        quantity,
        rate: price / 100,
        lineDiscount: discount / 100,
        addons: extra ? [{ price: 6.75, quantity: 2 }] : [],
      });
    }
    const billDiscount = n % 8 === 0 ? 1510 : 0;
    const expected = Math.max(0, subtotal - billDiscount);
    const tender = Math.ceil(expected / 10000) * 10000;
    const total = calculateGrandTotal(calculateCartSubtotal(cart), billDiscount / 100);
    const observed = Math.round(total * 100);
    const change = Math.round(computeChangeDue(tender / 100, total) * 100);
    assert.equal(observed, expected, "Total for basket " + n);
    assert.equal(change, tender - expected, "Change for basket " + n);
    day.bills++;
    day.sales += observed;
    day.expected += expected;
  }
  for (const day of days) assert.equal(day.sales, day.expected);
  const salesPaise = days.reduce((sum, day) => sum + day.sales, 0);
  assert.equal(salesPaise, 29836084965);
  console.log({ baskets: days.reduce((sum, day) => sum + day.bills, 0), salesPaise, daysMatching: days.length });
} finally {
  await vite.close();
}
