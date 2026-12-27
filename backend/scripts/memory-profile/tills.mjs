// A made-up shop and its two counters, talking to the backend over HTTP as the till does.
import { createCustomer, createTenant, productData } from "../../tests/integration/factories.js";

export const SHOP = { products: 500, customers: 100, salesADay: 100, days: 90 };
/** What one round does. The same every time, so that rounds can be compared. */
export const ROUND = { onlineCheckouts: 30, singleSyncedSales: 30, reconnects: 2, queuedSales: 25 };

/** One shop with stock and customers, written straight to a scratch database. */
export async function createShop(db) {
  const tenant = await createTenant(db, { shopName: "Made-up shop", ownerPin: "1234" });
  const shopId = tenant.shop.id;
  await db.product.createMany({ data: Array.from({ length: SHOP.products }, (_, i) => ({ ...productData(shopId, { name: `Product ${String(i + 1).padStart(4, "0")}`, stockBaseQty: 1_000_000, costPerRateUnit: 10 + (i % 40), defaultPricePerRateUnit: 20 + (i % 80), minPricePerRateUnit: 5, gstRate: [0, 5, 12, 18][i % 4] }) })) });
  for (let i = 0; i < SHOP.customers; i += 1) await createCustomer(db, shopId, { name: `Customer ${String(i + 1).padStart(3, "0")}` });
  const list = (model) => db[model].findMany({ where: { shopId }, orderBy: { name: "asc" }, select: { id: true, name: true, ...(model === "product" ? { defaultPricePerRateUnit: true, gstRate: true } : {}) } });
  return { shopId, mobile: tenant.ownerMobile, password: tenant.ownerPassword, products: await list("product"), customers: await list("customer") };
}

/**
 * Ninety days of trade before the measurement starts: one day of sales is made through the API, then
 * the database copies it to each earlier day, so that a report has rows to read. The feed triggers
 * are off while it copies, as if every till had already read those days.
 */
export async function fillHistory(db, till) {
  await till.push("history", Array.from({ length: SHOP.salesADay }, (_, i) => 800_000 + i));
  if (till.errors.length) throw new Error(`The first day could not be made: ${till.errors[0]}`);
  const newId = (column) => `'c' || substr(md5(${column} || k), 1, 24)`;
  const earlier = (...columns) => columns.map((c) => `'${c}', t."${c}" - k * interval '1 day'`).join(", ");
  const tables = {
    Bill: `'id', ${newId("t.id")}, 'billNo', t."billNo" || '-' || k, 'clientBillId', t."clientBillId" || '-' || k, 'idempotencyKey', t."idempotencyKey" || '-' || k, ${earlier("businessDate", "createdAt", "updatedAt")}`,
    BillItem: `'id', ${newId("t.id")}, 'billId', ${newId('t."billId"')}`,
    Payment: `'id', ${newId("t.id")}, 'billId', ${newId('t."billId"')}, 'idempotencyKey', t."idempotencyKey" || '-' || k, ${earlier("createdAt")}`,
    FinancialLedger: `'id', ${newId("t.id")}, 'billId', ${newId('t."billId"')}, 'paymentId', ${newId('t."paymentId"')}, 'sourceId', ${newId('t."sourceId"')}, 'idempotencyKey', t."idempotencyKey" || '-' || k, ${earlier("businessDate", "createdAt")}`,
  };
  for (const [table, changes] of Object.entries(tables)) {
    await db.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER USER`);
    await db.$executeRawUnsafe(`INSERT INTO "${table}" SELECT (jsonb_populate_record(t, jsonb_build_object(${changes}))).* FROM "${table}" t CROSS JOIN generate_series(1, ${SHOP.days - 1}) k`);
    await db.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER USER`);
  }
  await db.$executeRawUnsafe("ANALYZE");
}

export class Till {
  constructor(baseUrl, shop, deviceId) { Object.assign(this, { baseUrl, shop, deviceId, token: null, seq: "0", timings: {}, errors: [] }); }
  async call(kind, method, url, body) {
    const from = performance.now();
    let status = 0;
    let text = "";
    try {
      const response = await fetch(this.baseUrl + url, { method, headers: { "content-type": "application/json", "x-device-id": this.deviceId, ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      status = response.status;
      text = await response.text();
    } catch (error) { text = error.message; }
    (this.timings[kind] ??= []).push(performance.now() - from);
    if (status < 200 || status >= 300) { this.errors.push(`${kind} ${status} ${text.slice(0, 200)}`); return null; }
    const parsed = JSON.parse(text);
    return parsed.data ?? parsed;
  }
  async signIn() {
    const session = await this.call("sign in", "POST", "/api/auth/login", { mobile: this.shop.mobile, password: this.shop.password });
    if (!session) throw new Error(`Sign-in failed: ${this.errors.at(-1)}`);
    this.token = session.accessToken;
    await this.call("activate", "POST", "/api/devices/activate", { deviceId: this.deviceId, deviceName: this.deviceId, platform: "web", fingerprintHash: `fp-${this.deviceId}` });
    this.seq = String((await this.call("status", "GET", "/api/sync/status"))?.server_version ?? 0);
    return this;
  }
  /** Sale number n: one to five lines, every fifth on credit. The same n is always the same sale. */
  sale(n) {
    const lines = 1 + (n % 5);
    const items = Array.from({ length: lines }, (_, i) => {
      const p = this.shop.products[(n * 7 + i * 131) % this.shop.products.length];
      return { productId: p.id, name: p.name, quantity: 1 + ((n + i) % 3), enteredUnit: "piece", ratePerRateUnit: p.defaultPricePerRateUnit, gstRate: p.gstRate };
    });
    const total = items.reduce((sum, i) => sum + i.quantity * i.ratePerRateUnit, 0);
    const credit = n % 5 === 0;
    const customer = credit ? this.shop.customers[n % this.shop.customers.length] : null;
    const id = `${this.deviceId}-sale-${n}`;
    return { clientBillId: id, idempotencyKey: id, billType: "normal_sale", gstMode: "inclusive", customerName: customer?.name ?? "Walk-in", ...(customer ? { customerId: customer.id } : {}), items, discount: 0,
      actualAmount: total, buyerPaidAmount: credit ? 0 : total, payments: [{ mode: credit ? "credit" : n % 2 ? "cash" : "upi", amount: total }] };
  }
  checkout(n) { return this.call("checkout", "POST", "/api/bills/confirm", this.sale(n)); }
  async push(kind, numbers) {
    const events = numbers.map((n) => ({ clientEventId: `${this.deviceId}-event-${n}`, type: "CREATE_BILL", payload: this.sale(n) }));
    const answer = await this.call(kind, "POST", "/api/sync/push", { events });
    for (const r of answer?.results ?? []) if (!["synced", "duplicate"].includes(r.status)) this.errors.push(`${kind} ${r.status} ${r.code} ${String(r.error).slice(0, 160)}`);
    return answer;
  }
  async pull() {
    for (let page = 0; page < 10; page += 1) {
      const answer = await this.call("pull", "GET", `/api/sync/pull?since=1970-01-01T00%3A00%3A00.000Z&afterSeq=${this.seq}&limit=500`);
      if (!answer) return;
      const seq = answer.sync?.nextServerSeq;
      if (seq === undefined) throw new Error(`No sequence in a pull: ${Object.keys(answer).join(", ")}`);
      this.seq = String(seq);
      await this.call("ack", "POST", "/api/sync/ack", { server_seq: this.seq });
      if (!answer.sync.hasMore) return;
    }
  }
  /** Back on line with sales waiting: probe, status, send them all, then read what the others did. */
  async reconnect(numbers) {
    const from = performance.now();
    await this.call("health", "GET", "/api/health");
    await this.call("status", "GET", "/api/sync/status");
    const answer = await this.push("push of queued sales", numbers);
    await this.pull();
    (this.timings.reconnect ??= []).push(performance.now() - from);
    return answer;
  }
  async report(name, url) { return this.call(`report ${name}`, "GET", url); }
}

const day = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
export const reports = () => [
  ["daily closing", `/api/reports/daily-closing?date=${day()}`], ["sales summary", "/api/reports/sales-summary"], ["profit", "/api/reports/pnl?range=monthly"],
  ["GST", "/api/reports/gst?range=monthly"], ["top products", "/api/reports/top-products"], ["month by month", "/api/reports/monthly-breakdown"],
];

/**
 * Two counters work side by side: one reads, lists and reports while the other sells. Two sales are
 * never saved in the same instant, because the bill counter then refuses one of them after three
 * tries and the errors would say nothing about memory.
 * `next` numbers the sales, so no sale is ever sent twice by accident.
 */
export async function playRound(tills, next, size = ROUND) {
  const take = (count) => Array.from({ length: count }, () => (next.n += 1));
  let last = Promise.resolve();
  const sell = (work) => { const mine = last.then(work); last = mine.catch(() => undefined); return mine; };
  await Promise.all(tills.map(async (till, index) => {
    const share = (count) => Math.ceil(count / tills.length);
    for (let i = 0; i < share(size.onlineCheckouts); i += 1) { await sell(() => till.checkout(...take(1))); if (i % 3 === index) await till.pull(); }
    for (let i = 0; i < share(size.singleSyncedSales); i += 1) { await sell(() => till.push("push of one sale", take(1))); await till.pull(); }
    for (let i = 0; i < share(size.reconnects); i += 1) await sell(() => till.reconnect(take(size.queuedSales)));
    if (index === 0) for (const [name, url] of reports()) await till.report(name, url);
    else for (const url of ["/api/products?limit=500", "/api/customers?limit=200", "/api/bills?limit=100&status=all"]) await till.call("list", "GET", url);
  }));
}

/**
 * A slow hour: both tills are open, one sale every half minute. Each till asks for the server's health
 * every 30 seconds and runs a sync cycle every 45, as its code does when nothing is waiting.
 */
export async function slowHour(tills, next, ms) {
  const from = Date.now();
  const every = async (seconds, offset, work) => {
    for (let at = offset; at < ms; at += seconds * 1000) { await new Promise((done) => setTimeout(done, Math.max(0, from + at - Date.now()))); await work(); }
  };
  await Promise.all([
    every(30, 12_000, () => tills[0].checkout((next.n += 1))),
    ...tills.flatMap((till, i) => [
      every(30, 3000 + i * 7000, () => till.call("health", "GET", "/api/health")),
      every(45, 5000 + i * 20_000, async () => { await till.call("health", "GET", "/api/health"); await till.call("status", "GET", "/api/sync/status"); await till.pull(); }),
    ]),
  ]);
  await new Promise((done) => setTimeout(done, Math.max(0, from + ms - Date.now())));
}

/** The same work one request at a time, so that two servers can be compared answer by answer. */
export async function answers(till, { count = async (_name, work) => work() } = {}) {
  const seen = [];
  const step = async (name, work) => { const result = await count(name, work); const asSent = plain(result); seen.push({ name, asSent, text: JSON.stringify(sortLines(JSON.parse(asSent))) }); };
  const n = 900_000;
  await step("status", () => till.call("status", "GET", "/api/sync/status"));
  await step("sale at the counter, cash", () => till.checkout(n + 1));
  await step("sale at the counter, on credit", () => till.checkout(n + 5));
  await step("the same sale again", () => till.checkout(n + 1));
  await step("one synced sale", () => till.push("push of one sale", [n + 7]));
  await step("25 queued sales", () => till.push("push of queued sales", Array.from({ length: 25 }, (_, i) => n + 10 + i)));
  await step("the same 25 again", () => till.push("push of queued sales", Array.from({ length: 25 }, (_, i) => n + 10 + i)));
  await step("pull and acknowledge", async () => { await till.pull(); return till.seq; });
  await step("products", () => till.call("list", "GET", "/api/products?limit=500"));
  await step("bills", () => till.call("list", "GET", "/api/bills?limit=100&status=all"));
  for (const [name, url] of reports()) await step(`report: ${name}`, () => till.report(name, url));
  await step("an unknown bill", () => fetch(`${till.baseUrl}/api/bills/nothing`, { headers: { authorization: `Bearer ${till.token}`, "x-device-id": till.deviceId } }).then(async (r) => [r.status, await r.json()]));
  await step("no sign-in", () => fetch(`${till.baseUrl}/api/bills`).then(async (r) => [r.status, await r.json()]));
  return seen;
}
/** Everything in an answer except ids and times, which differ on every run. */
function plain(value) {
  return JSON.stringify(value ?? null)
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)/g, "<time>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>").replace(/\bc[a-z0-9]{24}\b/g, "<id>").replace(/[0-9a-f]{32,64}/g, "<hash>")
    .replace(/"(latencyMs|durationMs|uptimeSeconds|ageMs)":\d+/g, '"$1":0');
}

/** The lines of a bill are read without an order, so PostgreSQL may give them in another one each time. */
function sortLines(value) {
  if (Array.isArray(value)) return value.map(sortLines);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => { const sorted = sortLines(inner); return [key, key === "items" && Array.isArray(sorted) ? sorted.map((x) => JSON.stringify(x)).sort() : sorted]; }));
}

export async function totals(db, shopId) {
  const [bills, ledger, stock, dues, feed] = await Promise.all([
    db.bill.aggregate({ where: { shopId }, _count: true, _sum: { grandTotalPaise: true } }),
    db.financialLedger.aggregate({ where: { shopId }, _count: true, _sum: { amountPaise: true } }),
    db.product.aggregate({ where: { shopId }, _sum: { stockBaseQty: true } }),
    db.customer.aggregate({ where: { shopId }, _sum: { udharAmountPaise: true } }),
    db.changeLog.count({ where: { shopId } }),
  ]);
  return { bills: bills._count, billPaise: String(bills._sum.grandTotalPaise), ledgerRows: ledger._count, ledgerPaise: String(ledger._sum.amountPaise), stock: stock._sum.stockBaseQty, duesPaise: String(dues._sum.udharAmountPaise), feedRows: feed };
}
