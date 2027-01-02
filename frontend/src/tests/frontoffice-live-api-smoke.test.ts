import "fake-indexeddb/auto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setApiBaseUrl, setAuthTokenGetter, apiRequest, ApiClientError } from "@/lib/api/http";
import { saveAuthSession, clearAuthStorage } from "@/lib/storage/auth-storage";
import { register, login, setOwnerPin } from "@/features/core/auth/api";
import { hydrateDeviceIdentity } from "@/lib/device-identity";
import { activateDevice } from "@/features/core/devices/api";
import { createProduct, listProducts } from "@/features/core/products/api";
import { createCustomer, getCustomerKhata } from "@/features/core/customers/api";
import { createBill, listBills } from "@/features/core/billing/api";
import { recordUdharPayment } from "@/features/core/payments/api";
import { getUdharSummary } from "@/features/core/ledger/api";
import { recordPurchase, getInventory, getStockLedger } from "@/features/core/inventory/api";
import { getPaymentSummary } from "@/features/core/reports/api";
import { BillInputBillType, BillPaymentMode, type AuthResponse, type Customer, type Product } from "@/types/api";

const runLiveSmoke = process.env.RUN_FRONTEND_LIVE_API_SMOKE === "true";
const describeLive = runLiveSmoke ? describe : describe.skip;

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: vi.fn(() => data.clear()),
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    key: vi.fn((index: number) => Array.from(data.keys())[index] ?? null),
    removeItem: vi.fn((key: string) => {
      data.delete(key);
    }),
    setItem: vi.fn((key: string, value: string) => {
      data.set(key, String(value));
    }),
  };
}

function asNumber(value: unknown) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function suffix() {
  return `${Date.now()}${Math.floor(Math.random() * 1000)}`;
}

function mobileFromSuffix(id: string) {
  return `9${id.replace(/\D/g, "").slice(-9).padStart(9, "0")}`;
}

function storeSession(session: AuthResponse) {
  saveAuthSession({
    accessToken: session.accessToken || session.token,
    refreshToken: session.refreshToken,
    user: session.user,
    shop: session.shop ?? null,
  });
  setAuthTokenGetter(() => session.accessToken || session.token || null);
}

describeLive("frontend live API smoke", () => {
  const apiBaseUrl = process.env.FRONTEND_LIVE_API_BASE_URL || "http://127.0.0.1:3000/api";
  const ownerPin = "1234";
  const password = "blue-kettle-river-47";
  const id = suffix();
  const mobile = mobileFromSuffix(id);
  let product: Product;
  let customer: Customer;

  beforeAll(async () => {
    if (typeof fetch !== "function") throw new Error("Global fetch is required for the frontend live API smoke");

    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", localStorage);
    vi.stubGlobal("sessionStorage", sessionStorage);
    vi.stubGlobal("navigator", { onLine: true, userAgent: "vitest-frontend-live-smoke" });
    vi.stubGlobal("window", {
      localStorage,
      sessionStorage,
      dispatchEvent: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    setApiBaseUrl(apiBaseUrl);
    // Use the same cached identity as login and the API request headers.
    const deviceId = await hydrateDeviceIdentity();

    await fetch(`${apiBaseUrl.replace(/\/api$/, "")}/health/ready`).then((response) => {
      if (!response.ok) throw new Error(`Backend health check failed with ${response.status}`);
    });

    const registered = await register({
      shopName: `Frontend Smoke Store ${id}`,
      ownerName: "Frontend Smoke Owner",
      city: "Jodhpur",
      address: "QA Street, Jodhpur",
      mobile,
      password,
      ownerPin,
    });
    storeSession(registered);

    const loggedIn = await login({ mobile, password });
    storeSession(loggedIn);
    await setOwnerPin(ownerPin, password);
    const { device, license } = await activateDevice("Frontend smoke device");
    expect(device.deviceId ?? device.device_id).toBe(deviceId);
    expect(license).toMatchObject({
      tenant_id: loggedIn.shop?.id, store_id: loggedIn.shop?.id,
      valid_until: expect.any(String), signature: expect.stringMatching(/.+/),
    });
  }, 30_000);

  afterAll(() => {
    setAuthTokenGetter(() => null);
    clearAuthStorage();
    vi.unstubAllGlobals();
  });

  it("creates products, bills, udhar payments/reversal, purchase entries, and reads reports through frontend APIs", async () => {
    product = await createProduct({
      name: `QA Sugar ${id}`,
      category: "QA",
      displayUnit: "kg",
      baseUnit: "kg",
      rateUnit: "kg",
      unit: "kg",
      stockBaseQty: 25,
      costPerRateUnit: 40,
      averageCostPrice: 40,
      minPricePerRateUnit: 35,
      defaultPricePerRateUnit: 50,
      sellingPrice: 50,
      lowStockThreshold: 2,
      gstRate: 0,
      isLooseItem: true,
      ownerPin,
    });
    expect(product.id).toBeTruthy();

    const products = await listProducts({ search: `QA Sugar ${id}` });
    expect(products.some((row) => row.id === product.id)).toBe(true);

    customer = await createCustomer({
      name: `QA Customer ${id}`,
      mobile: mobileFromSuffix(`${Number(id) + 1}`),
      type: "udhar",
    });
    expect(customer.id).toBeTruthy();

    const creditBill = await createBill({
      billType: BillInputBillType.normal_sale,
      customerId: customer.id,
      customerName: customer.name,
      items: [
        {
          productId: product.id,
          name: product.name,
          quantity: 4,
          enteredUnit: "kg",
          ratePerRateUnit: 50,
          gstRate: 0,
        },
      ],
      discount: 0,
      actualAmount: 200,
      buyerPaidAmount: 0,
      payments: [{ mode: BillPaymentMode.credit, amount: 200 }],
    });
    expect(asNumber(creditBill.grandTotal ?? creditBill.totalAmount)).toBe(200);
    expect(asNumber(creditBill.paidAmount ?? creditBill.buyerPaidAmount)).toBe(0);

    let khata = await getCustomerKhata(customer.id);
    expect(asNumber(khata.totalOutstanding ?? khata.customer?.udharAmount)).toBe(200);

    const paymentOne = await recordUdharPayment(customer.id, {
      amount: 100,
      mode: "cash",
      note: "Frontend smoke payment one",
      idempotencyKey: `qa-payment-one-${id}`,
      localLedgerEntryId: `qa-ledger-one-${id}`,
      clientLedgerId: `qa-ledger-one-${id}`,
    } as never) as { ledgerEntryId: string; newBalance: number; amountPaid: number };
    expect(paymentOne).toEqual(expect.objectContaining({ amountPaid: 100, newBalance: 100 }));

    const paymentTwo = await recordUdharPayment(customer.id, {
      amount: 100,
      mode: "cash",
      note: "Frontend smoke payment two",
      idempotencyKey: `qa-payment-two-${id}`,
      localLedgerEntryId: `qa-ledger-two-${id}`,
      clientLedgerId: `qa-ledger-two-${id}`,
    } as never) as { ledgerEntryId: string; newBalance: number; amountPaid: number };
    expect(paymentTwo).toEqual(expect.objectContaining({ amountPaid: 100, newBalance: 0 }));

    await expect(recordUdharPayment(customer.id, {
      amount: 1,
      mode: "cash",
      note: "Expected overpayment rejection",
      idempotencyKey: `qa-overpay-${id}`,
      localLedgerEntryId: `qa-ledger-overpay-${id}`,
      clientLedgerId: `qa-ledger-overpay-${id}`,
    } as never)).rejects.toMatchObject({
      status: 409,
      data: expect.objectContaining({ code: "UDHAR_PAYMENT_EXCEEDS_OUTSTANDING" }),
    } satisfies Partial<ApiClientError>);

    const reversed = await apiRequest<{ newBalance: number; amountReversed: number }>(
      `/customers/${customer.id}/udhar-payment/${paymentTwo.ledgerEntryId}/reverse`,
      {
        method: "POST",
        body: JSON.stringify({ reason: "Frontend smoke reversal" }),
        ownerPin,
      },
    );
    expect(reversed).toEqual(expect.objectContaining({ amountReversed: 100, newBalance: 100 }));

    khata = await getCustomerKhata(customer.id);
    expect(asNumber(khata.totalOutstanding ?? khata.customer?.udharAmount)).toBe(100);

    const summary = await getUdharSummary();
    expect(summary.customers.some((row) => row.customerId === customer.id && row.outstanding === 100)).toBe(true);

    const purchasePayload = {
      productId: product.id,
      supplierName: `QA Supplier ${id}`,
      quantity: 10,
      enteredUnit: "kg",
      billAmount: 500,
      purchasePaymentStatus: "partial",
      purchasePaymentMode: "cash",
      purchasePaidAmount: 200,
      purchaseDueAmount: 300,
      purchaseDueDate: "2026-06-30",
      note: "Frontend smoke purchase",
      updateCost: true,
      ownerPin,
    };

    const purchase = await recordPurchase(purchasePayload as never) as {
      productId: string;
      qtyAdded: number;
      newStock: number;
      purchasePaymentStatus: string;
      purchasePaidAmount: number;
      purchaseDueAmount: number;
      purchaseDueDate: string | null;
    };
    expect(purchase).toEqual(expect.objectContaining({
      productId: product.id,
      qtyAdded: 10,
      newStock: 31,
      purchasePaymentStatus: "partial",
      purchasePaidAmount: 200,
      purchaseDueAmount: 300,
      purchaseDueDate: "2026-06-30",
    }));

    const inventory = await getInventory();
    expect(inventory.find((row) => row.id === product.id)).toEqual(expect.objectContaining({ stockBaseQty: 31 }));

    const purchaseLedger = await getStockLedger({ productId: product.id, action: "purchase", limit: 20 });
    expect(purchaseLedger.entries.length).toBeGreaterThan(0);

    const bills = await listBills({ customerId: customer.id, status: "all", limit: 20 });
    expect(bills.bills.some((row) => row.id === creditBill.id)).toBe(true);

    const payments = await getPaymentSummary();
    expect(asNumber(payments.cash)).toBe(0);
    expect(asNumber(payments.credit)).toBeGreaterThanOrEqual(200);
    expect(asNumber(payments.oldUdharRecovered)).toBeGreaterThanOrEqual(100);
    expect(asNumber(payments.cashInHand)).toBeGreaterThanOrEqual(100);
    expect(asNumber(payments.purchaseCashPaid)).toBeGreaterThanOrEqual(200);
    expect(asNumber(payments.purchaseDue)).toBeGreaterThanOrEqual(300);
  }, 45_000);

  it("retries a cash collection and reversal after the till loses both API replies", async () => {
    const { dexieDB } = await import("@/lib/offline/db");
    const { pullServerChanges } = await import("@/features/core/sync/sync-pull");
    const { recordPaymentLocalFirst, reversePaymentWithOwnerPinLocalFirst } = await import("@/features/core/payments/local-actions");
    const { preparePendingOperations, pushPendingOutboxOperations } = await import("@/features/core/sync/sync-push");
    const { syncPush } = await import("@/features/core/sync/api");
    const { getOfflineScope } = await import("@/lib/offline/context");
    const account = await apiRequest<Customer>("/customers", {
      method: "POST", body: JSON.stringify({ name: "Offline smoke " + id, type: "udhar", udharAmount: 500 }),
    });
    const outstanding = async () => {
      const khata = await getCustomerKhata(account.id);
      return asNumber(khata.totalOutstanding ?? khata.customer?.udharAmount);
    };
    const loseReplyAndRestart = async (balance: number) => {
      vi.stubGlobal("navigator", { onLine: true, userAgent: "vitest-frontend-live-smoke" });
      const { prepared } = await preparePendingOperations();
      const operations = prepared.map(item => item.operation);
      // Let the API commit, but never give the first response to the till.
      await syncPush({ operations, events: operations, device_id: getOfflineScope().device_id });
      expect(await outstanding()).toBe(balance);
      dexieDB.close();
      await dexieDB.open();
      const outcome = await pushPendingOutboxOperations();
      expect(outcome).toMatchObject({ failed: 0, conflicts: 0 });
      expect(outcome.pushed).toBeGreaterThan(0);
      expect(await pullServerChanges()).toMatchObject({ failed: false, conflicts: 0 });
    };
    try {
      await dexieDB.open();
      expect(await pullServerChanges()).toMatchObject({ failed: false, conflicts: 0 });
      expect(await outstanding()).toBe(500);
      vi.stubGlobal("navigator", { onLine: false });
      const collection = await recordPaymentLocalFirst(account.id, { amount: 200, mode: "cash" }, { expectedOutstanding: 500 });
      expect(collection.nextBalance).toBe(300);
      await loseReplyAndRestart(300);
      expect(await outstanding()).toBe(300);
      const mapping = await dexieDB.id_mappings.get(collection.paymentId);
      const paymentId = String(mapping?.server_id ?? "");
      expect(paymentId).toBeTruthy();
      vi.stubGlobal("navigator", { onLine: false });
      const reversal = await reversePaymentWithOwnerPinLocalFirst({ paymentId, ownerPin, reason: "Returned the cash" });
      expect(reversal.nextBalance).toBe(500);
      await loseReplyAndRestart(500);
      expect(await outstanding()).toBe(500);
      expect(await dexieDB.payments.get(paymentId)).toMatchObject({ status: "reversed", sync_status: "synced" });
      const correction = await dexieDB.id_mappings.get(reversal.correctionId);
      expect(correction?.server_id).toBeTruthy();
      expect(correction?.server_id).not.toBe(paymentId);
      const outbox = await dexieDB.sync_outbox.toArray();
      expect(outbox.find(row => row.operation_type === "REVERSE_PAYMENT")).toMatchObject({ status: "SYNCED" });
    } finally {
      vi.stubGlobal("navigator", { onLine: true, userAgent: "vitest-frontend-live-smoke" });
      await dexieDB.delete();
    }
  }, 60_000);

  it("keeps a denied offline reversal out of the balance and permits a fresh owner approval", async () => {
    const { dexieDB } = await import("@/lib/offline/db");
    const { pullServerChanges } = await import("@/features/core/sync/sync-pull");
    const { pushPendingOutboxOperations } = await import("@/features/core/sync/sync-push");
    const { recordPaymentLocalFirst, reversePaymentWithOwnerPinLocalFirst } = await import("@/features/core/payments/local-actions");
    const account = await apiRequest<Customer>("/customers", {
      method: "POST", body: JSON.stringify({ name: "Reversal review " + id, type: "udhar", udharAmount: 500 }),
    });
    const online = (onLine: boolean) => vi.stubGlobal("navigator", { onLine, userAgent: "vitest-frontend-live-smoke" });
    const checkBalance = async (amount: number) => {
      const khata = await getCustomerKhata(account.id);
      expect(asNumber(khata.totalOutstanding ?? khata.customer?.udharAmount)).toBe(amount);
      expect(asNumber((await dexieDB.customers.get(account.id))?.udharAmount)).toBe(amount);
    };
    try {
      await dexieDB.open();
      expect(await pullServerChanges()).toMatchObject({ failed: false, conflicts: 0 });
      online(false);
      const collection = await recordPaymentLocalFirst(account.id, { amount: 200, mode: "cash" }, { expectedOutstanding: 500 });
      online(true);
      expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1, failed: 0 });
      await pullServerChanges();
      const paymentId = String((await dexieDB.id_mappings.get(collection.paymentId))?.server_id ?? "");
      expect(paymentId).toBeTruthy();
      await checkBalance(300);

      online(false);
      const refused = await reversePaymentWithOwnerPinLocalFirst({ paymentId, ownerPin: "9999", reason: "Wrong PIN" });
      online(true);
      expect(await pushPendingOutboxOperations()).toMatchObject({ failed: 1, pushed: 0 });
      dexieDB.close();
      await dexieDB.open();
      expect(await pushPendingOutboxOperations()).toMatchObject({ failed: 0, pushed: 0 });
      await pullServerChanges();
      await checkBalance(300);
      expect(await dexieDB.customer_ledger.get(refused.correctionId)).toBeUndefined();
      expect(await dexieDB.payments.get(paymentId)).toMatchObject({ status: "active", sync_status: "synced" });
      const failure = (await dexieDB.sync_outbox.toArray()).find(row => row.payload.localCorrectionId === refused.correctionId);
      expect(failure).toMatchObject({ status: "FAILED", reversal_rolled_back: true });
      expect(failure?.payload).not.toHaveProperty("ownerPin");

      const fresh = await reversePaymentWithOwnerPinLocalFirst({ paymentId, ownerPin, reason: "Owner confirmed return" });
      expect(fresh.correctionId).not.toEqual(refused.correctionId);
      expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 1, failed: 0, conflicts: 0 });
      await pullServerChanges();
      await checkBalance(500);
      expect(await dexieDB.payments.get(paymentId)).toMatchObject({ status: "reversed", sync_status: "synced" });
      expect(await dexieDB.id_mappings.get(fresh.correctionId)).toBeDefined();
      expect(await dexieDB.sync_outbox.get(failure!.clientEventId)).toBeUndefined();
      const denials = (await dexieDB.local_audit_logs.toArray()).filter(row =>
        row.action === "payment_reversal_rejected" && row.entity_id === paymentId);
      expect(denials).toHaveLength(1);
      expect(JSON.stringify(denials)).not.toContain("9999");
      expect(await pushPendingOutboxOperations()).toMatchObject({ pushed: 0, failed: 0, conflicts: 0 });
      await checkBalance(500);
    } finally {
      online(true);
      await dexieDB.delete();
    }
  }, 60_000);
});
