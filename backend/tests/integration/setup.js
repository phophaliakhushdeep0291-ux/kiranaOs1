import assert from "node:assert/strict";
import http from "node:http";
import process from "node:process";
import {
  buildTestEnv,
  getTestDatabaseUrl,
  isKnownPrismaRuntimeUnavailable,
  maskDatabaseUrl,
  shouldGracefullySkipPrismaRuntime,
} from "../../scripts/test-db-utils.js";
import { formatDateInTimeZone } from "../../src/utils/dates.js";
import { retryDatabaseReset } from "./reset-retry.js";
// Imports nothing itself, so this cannot pull src/db.js in ahead of the
// buildTestEnv() call below. See plan-catalogue-memo.js.
import { forgetVerifiedPlanCatalogue } from "../../src/modules/subscription/plan-catalogue-memo.js";

Object.assign(process.env, buildTestEnv());

export const TEST_DATABASE_URL = getTestDatabaseUrl();

export async function createIntegrationContext() {
  let db;
  let app;

  try {
    ({ default: db } = await import("../../src/db.js"));
    ({ default: app } = await import("../../src/app.js"));
    await db.$connect();
    await db.$queryRaw`SELECT 1`;
  } catch (error) {
    if (isKnownPrismaRuntimeUnavailable(error) && shouldGracefullySkipPrismaRuntime()) {
      return {
        skip: true,
        reason:
          "Prisma query engine/runtime is unavailable in this sandbox. " +
          "Run `npm install`, `npm run setup:test-db`, and `npm run test:db` on a real machine/CI. " +
          `Configured test DB: ${maskDatabaseUrl(TEST_DATABASE_URL)}`,
      };
    }
    throw error;
  }

  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const defaultDeviceByToken = new Map();
  const defaultDevicePromiseByToken = new Map();

  async function rawRequest(method, urlPath, { token, body, headers, ownerPin } = {}) {
    const response = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(ownerPin ? { "x-owner-pin": ownerPin } : {}),
        ...(headers || {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body, jsonReplacer) } : {}),
    });

    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }

    return { status: response.status, ok: response.ok, body: json, text };
  }

  async function ensureDefaultDevice(token) {
    if (!token) return null;
    if (defaultDeviceByToken.has(token)) return defaultDeviceByToken.get(token);
    if (defaultDevicePromiseByToken.has(token)) return defaultDevicePromiseByToken.get(token);

    const promise = (async () => {
      const deviceId = `integration-device-${String(token).slice(-12).replace(/[^a-zA-Z0-9_-]/g, "")}-${Date.now()}`;
      const response = await rawRequest("POST", "/api/devices/activate", {
        token,
        body: {
          deviceId,
          deviceName: "Integration Default Device",
          platform: "test",
          fingerprintHash: `fp-${deviceId}`,
        },
      });

      if (response.status !== 201 && response.status !== 200) {
        throw new Error(`Default device activation failed: ${response.status} ${JSON.stringify(response.body)}`);
      }

      const activatedDeviceId = response.body?.data?.deviceId || deviceId;
      defaultDeviceByToken.set(token, activatedDeviceId);
      return activatedDeviceId;
    })();

    defaultDevicePromiseByToken.set(token, promise);
    try {
      return await promise;
    } finally {
      defaultDevicePromiseByToken.delete(token);
    }
  }

  function shouldAutoAttachDevice(urlPath, headers = {}, autoDevice = true) {
    if (!autoDevice) return false;
    if (headers?.["x-device-id"] || headers?.["X-Device-Id"]) return false;
    // Tests that intentionally assert DEVICE_REQUIRED must be able to omit the header.
    if (urlPath.startsWith("/api/sync")) return false;
    if (urlPath.startsWith("/api/devices/license")) return false;
    return true;
  }

  async function request(method, urlPath, { token, body, headers, ownerPin, autoDevice = true } = {}) {
    const response = await rawRequest(method, urlPath, { token, body, headers, ownerPin });

    // Phase 25: after device enforcement, integration tests should prove real
    // active-device access instead of accidentally failing all protected routes.
    // If a protected route responds DEVICE_REQUIRED, lazily activate one test
    // device for this token and retry exactly once. Device-license/sync tests can
    // disable this by passing autoDevice:false or by targeting /api/sync.
    if (
      token &&
      response.status === 400 &&
      response.body?.code === "DEVICE_REQUIRED" &&
      shouldAutoAttachDevice(urlPath, headers, autoDevice)
    ) {
      const deviceId = await ensureDefaultDevice(token);
      return rawRequest(method, urlPath, {
        token,
        body,
        ownerPin,
        headers: { ...(headers || {}), "x-device-id": deviceId },
      });
    }

    return response;
  }


  const testDb = portableIntegrationDatabase(db);

  return {
    skip: false,
    db: testDb,
    app,
    baseUrl,
    request,
    get: (path, opts) => request("GET", path, opts),
    post: (path, body, opts = {}) => request("POST", path, { ...opts, body }),
    patch: (path, body, opts = {}) => request("PATCH", path, { ...opts, body }),
    delete: (path, opts = {}) => request("DELETE", path, opts),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await db.$disconnect();
    },
  };
}

/**
 * SQLite can reject an insert with a compact `BEGIN SELECT RAISE(...) END`
 * trigger, optionally narrowed by `WHEN NEW.<column> ...`. PostgreSQL requires
 * a trigger function for the same proof. Much of the integration suite
 * deliberately installs those short-lived SQLite triggers to prove that a
 * business write rolls back when one of its rows (usually the required audit)
 * cannot be stored. Translate only that test-only shape on PostgreSQL so the
 * exact same atomicity proof runs against both production database engines.
 */
function portableIntegrationDatabase(rawDb) {
  if (!/^postgres(?:ql)?:\/\//i.test(process.env.DATABASE_URL || "")) return rawDb;

  const originalExecuteRawUnsafe = rawDb.$executeRawUnsafe.bind(rawDb);
  // trigger name -> { table, triggerFunction }; PostgreSQL drops a trigger by
  // table, while the SQLite statement being translated names only the trigger.
  const failureTriggers = new Map();

  async function executePortableRaw(sql, ...values) {
    if (typeof sql !== "string") return originalExecuteRawUnsafe(sql, ...values);
    const statement = sql.trim();
    const create = statement.match(
      /^CREATE\s+TRIGGER\s+"?([A-Za-z0-9_]+)"?\s+BEFORE\s+INSERT\s+ON\s+"?([A-Za-z0-9_]+)"?\s+(?:WHEN\s+NEW\."?([A-Za-z0-9_]+)"?\s+(=\s*'[^']+'|IN\s*\([^)]*\))\s+)?BEGIN\s+SELECT\s+RAISE\s*\([\s\S]*?\)\s*;?\s*END\s*;?$/i,
    );
    if (create) {
      const [, triggerName, table, column, condition] = create;
      const triggerFunction = `${triggerName}_fn`;
      const guard = column ? `IF NEW."${column}" ${condition} THEN` : "IF TRUE THEN";
      await originalExecuteRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON "${table}"`);
      await originalExecuteRawUnsafe(`
        CREATE OR REPLACE FUNCTION "${triggerFunction}"() RETURNS trigger AS $forced_failure$
        BEGIN
          ${guard}
            RAISE EXCEPTION 'forced ${table} failure';
          END IF;
          RETURN NEW;
        END;
        $forced_failure$ LANGUAGE plpgsql
      `);
      await originalExecuteRawUnsafe(`
        CREATE TRIGGER "${triggerName}"
        BEFORE INSERT ON "${table}"
        FOR EACH ROW EXECUTE FUNCTION "${triggerFunction}"()
      `);
      failureTriggers.set(triggerName, { table, triggerFunction });
      return 0;
    }

    const drop = statement.match(/^DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?\s*;?$/i);
    const installed = drop ? failureTriggers.get(drop[1]) : null;
    if (drop && installed) {
      await originalExecuteRawUnsafe(`DROP TRIGGER IF EXISTS "${drop[1]}" ON "${installed.table}"`);
      await originalExecuteRawUnsafe(`DROP FUNCTION IF EXISTS "${installed.triggerFunction}"()`);
      failureTriggers.delete(drop[1]);
      return 0;
    }

    return originalExecuteRawUnsafe(sql, ...values);
  }

  return new Proxy(rawDb, {
    get(target, property) {
      if (property === "$executeRawUnsafe") return executePortableRaw;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function jsonReplacer(_key, value) {
  if (typeof value !== "bigint") return value;
  const asNumber = Number(value);
  return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
}

export async function resetDatabase(db) {
  // Creating a bill through the API queues a post-commit assurance evaluation
  // that drains on a timer. Let it finish before deleting rows, otherwise the
  // background audit write races this delete transaction (on SQLite that
  // surfaces as a locking error on whichever statement gets there first).
  try {
    const { flushAuditQueue } = await import("../../src/modules/assurance/assurance.hooks.js");
    await flushAuditQueue({ timeoutMs: 10000 });
  } catch {
    // The assurance module is optional for a reset; never block cleanup on it.
  }

  await retryDatabaseReset(() => db.$transaction([
    // Assurance tables first: they reference findings/runs which reference shops.
    db.auditCaseFinding.deleteMany(),
    db.auditCase.deleteMany(),
    db.auditReview.deleteMany(),
    db.auditFindingStatusHistory.deleteMany(),
    db.auditEvidence.deleteMany(),
    db.auditEvidenceRequirement.deleteMany(),
    db.auditFindingRule.deleteMany(),
    db.auditFinding.deleteMany(),
    db.auditEvaluation.deleteMany(),
    db.auditRun.deleteMany(),
    db.auditBaseline.deleteMany(),
    db.auditRule.deleteMany(),
    db.pricingDecisionEvent.deleteMany(),
    db.billItemAddon.deleteMany(),
    db.billItemLotAllocation.deleteMany(),
    db.stockTransferLotAllocation.deleteMany(),
    db.inventoryLot.deleteMany(),
    db.purchaseReturnItem.deleteMany(),
    db.purchaseReturn.deleteMany(),
    db.channelSettlementEvent.deleteMany(),
    db.channelSettlementRow.deleteMany(),
    db.channelSettlementImport.deleteMany(),
    db.customerOrder.deleteMany(),
    db.giftCardTransaction.deleteMany(),
    db.giftCard.deleteMany(),
    db.stockCountLine.deleteMany(),
    db.stockCountSession.deleteMany(),
    db.purchaseReceiptItem.deleteMany(),
    db.purchaseReceipt.deleteMany(),
    db.purchaseOrderItem.deleteMany(),
    db.purchaseOrder.deleteMany(),
    db.complianceDocument.deleteMany(),
    db.retailPaymentIntent.deleteMany(),
    db.loyaltyTransaction.deleteMany(),
    db.loyaltyAccount.deleteMany(),
    db.loyaltyProgram.deleteMany(),
    db.stockTransferItem.deleteMany(),
    db.stockTransfer.deleteMany(),
    db.kitchenTicket.deleteMany(),
    db.restaurantTable.deleteMany(),
    db.pricingRule.deleteMany(),
    db.locationStock.deleteMany(),
    db.userLocationAccess.deleteMany(),
    db.drawerSession.deleteMany(),
    db.storeLocation.deleteMany(),
    db.webhookDelivery.deleteMany(),
    db.webhookEndpoint.deleteMany(),
    db.integrationApiKey.deleteMany(),
    db.deviceReplacementChallenge.deleteMany(),
    db.deviceLicense.deleteMany(),
    db.device.deleteMany(),
    db.backupArtifact.deleteMany(),
    db.reportExportJob.deleteMany(),
    db.reminderDeliveryEvent.deleteMany(),
    db.reminderLog.deleteMany(),
    db.reminderTemplate.deleteMany(),
    db.dailyClosingSnapshot.deleteMany(),
    db.paymentProviderEvent.deleteMany(),
    db.paymentTransaction.deleteMany(),
    db.onboardingPurchase.deleteMany(),
    db.subscription.deleteMany(),
    db.plan.deleteMany(),
    db.offlineSyncEvent.deleteMany(),
    db.syncIdMapping.deleteMany(),
    db.syncCommand.deleteMany(),
    db.changeLog.deleteMany(),
    db.bankReconciliationEvent.deleteMany(),
    db.bankReconciliationAllocation.deleteMany(),
    db.bankStatementTransaction.deleteMany(),
    db.bankStatementImport.deleteMany(),
    db.financialLedger.deleteMany(),
    db.auditLog.deleteMany(),
    db.aiActionLog.deleteMany(),
    db.offer.deleteMany(),
    db.expense.deleteMany(),
    db.purchaseHistory.deleteMany(),
    db.stockLedger.deleteMany(),
    db.udharLedger.deleteMany(),
    db.payment.deleteMany(),
    db.billItem.deleteMany(),
    db.productSellingUnit.deleteMany(),
    db.bill.deleteMany(),
    db.billCounter.deleteMany(),
    db.supplier.deleteMany(),
    db.productAddonGroup.deleteMany(),
    db.menuAddonOption.deleteMany(),
    db.menuAddonGroup.deleteMany(),
    db.dishRecipeComponent.deleteMany(),
    db.product.deleteMany(),
    db.customer.deleteMany(),
    db.accountantAccess.deleteMany(),
    db.authToken.deleteMany(),
    db.signInThrottle.deleteMany(),
    db.session.deleteMany(),
    db.user.deleteMany(),
    // Database sync triggers intentionally log hard deletes. Clear those fresh
    // tombstones only in the test reset, after every sync-visible root is gone.
    db.changeLog.deleteMany(),
    db.shop.deleteMany(),
  ]));

  // Plan rows have just been deleted, and subscription.service.js only checks the
  // catalogue until it has seen it once per process — otherwise every gated read
  // re-reads the whole table. Tell it to look again; without this the next test
  // runs against a catalogue the memo still believes in.
  forgetVerifiedPlanCatalogue();
}

export function assertSuccess(response, expectedStatus = 200) {
  assert.equal(response.status, expectedStatus, JSON.stringify(response.body));
  assert.equal(response.body?.success, true, JSON.stringify(response.body));
  return response.body.data;
}

export function assertFailure(response, expectedStatus) {
  assert.equal(response.status, expectedStatus, JSON.stringify(response.body));
  assert.equal(response.body?.success, false, JSON.stringify(response.body));
  return response.body;
}

export function todayRangeQuery(now = new Date(), timeZone = process.env.DAILY_CLOSING_TIMEZONE || "Asia/Kolkata") {
  const dateKey = formatDateInTimeZone(now, timeZone);
  return `from=${encodeURIComponent(dateKey)}&to=${encodeURIComponent(dateKey)}`;
}
