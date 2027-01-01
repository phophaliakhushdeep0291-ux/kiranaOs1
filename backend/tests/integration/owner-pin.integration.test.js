import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { createIntegrationContext, resetDatabase, assertFailure, assertSuccess } from "./setup.js";
import { createTenant, login, uniqueMobile } from "./factories.js";

const ctx = await createIntegrationContext();
if (ctx.skip) {
  test("owner PIN integration unavailable", { skip: ctx.reason }, () => {});
} else {
  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(ctx.db));

  describe("owner PIN is not the login password", () => {
    test("changing the PIN changes only pinHash and records an audit", async () => {
      const tenant = await createTenant(ctx.db);
      const auth = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
      const before = await ctx.db.user.findUniqueOrThrow({ where: { id: tenant.owner.id } });
      const credentials = { token: auth.accessToken };
      assertSuccess(await ctx.post("/api/auth/pin/set", { pin: "5678", currentPassword: tenant.ownerPassword }, credentials));
      const afterPin = await ctx.db.user.findUniqueOrThrow({ where: { id: tenant.owner.id } });
      assert.notEqual(afterPin.pinHash, before.pinHash);
      assert.equal(afterPin.passwordHash, before.passwordHash);
      assertSuccess(await ctx.post("/api/auth/pin/verify", { pin: "5678" }, credentials));
      assertFailure(await ctx.post("/api/auth/pin/verify", { pin: tenant.ownerPin }, credentials), 403);
      assert.equal((await login(ctx, tenant.ownerMobile, tenant.ownerPassword)).user.id, tenant.owner.id);
      assertFailure(await ctx.post("/api/auth/login", { mobile: tenant.ownerMobile, password: "5678" }), 401);
      const audits = await ctx.db.auditLog.findMany({ where: { shopId: tenant.shop.id, action: "PIN_CHANGED" } });
      assert.equal(audits.length, 1);
      assert.equal(audits[0].userId, tenant.owner.id);
      assert.ok(!JSON.stringify(audits).includes(tenant.ownerPassword));
      assert.ok(!JSON.stringify(audits).includes('"5678"'));
    });

    test("missing, wrong or PIN-as-password approval cannot change either credential", async () => {
      const tenant = await createTenant(ctx.db);
      const auth = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
      const before = await ctx.db.user.findUniqueOrThrow({ where: { id: tenant.owner.id } });
      assertFailure(await ctx.post("/api/auth/pin/set", { pin: "5678" }, { token: auth.accessToken }), 400);
      for (const currentPassword of ["not-the-password", tenant.ownerPin]) {
        const result = assertFailure(await ctx.post("/api/auth/pin/set", { pin: "5678", currentPassword }, { token: auth.accessToken }), 403);
        assert.equal(result.code, "OWNER_REAUTH_FAILED");
      }
      const current = await ctx.db.user.findUniqueOrThrow({ where: { id: tenant.owner.id } });
      assert.equal(current.pinHash, before.pinHash);
      assert.equal(current.passwordHash, before.passwordHash);
      assert.equal(await ctx.db.auditLog.count({ where: { shopId: tenant.shop.id, action: "PIN_CHANGED" } }), 0);
    });

    test("first PIN setup still verifies the owner's password", async () => {
      const tenant = await createTenant(ctx.db);
      await ctx.db.user.update({ where: { id: tenant.owner.id }, data: { pinHash: null } });
      const auth = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
      assertFailure(await ctx.post("/api/auth/pin/set", { pin: "1234", currentPassword: "wrong" }, { token: auth.accessToken }), 403);
      assertSuccess(await ctx.post("/api/auth/pin/set", { pin: "1234", currentPassword: tenant.ownerPassword }, { token: auth.accessToken }));
      assert.equal(await ctx.db.auditLog.count({ where: { shopId: tenant.shop.id, action: "PIN_SET" } }), 1);
    });

    test("staff cannot change the owner PIN even with the owner's password", async () => {
      const tenant = await createTenant(ctx.db);
      const staff = await ctx.db.user.create({ data: { shopId: tenant.shop.id, name: "QA Staff", mobile: uniqueMobile(), role: "staff", passwordHash: tenant.owner.passwordHash } });
      const auth = await login(ctx, staff.mobile, tenant.ownerPassword);
      assertFailure(await ctx.post("/api/auth/pin/set", { pin: "5678", currentPassword: tenant.ownerPassword }, { token: auth.accessToken }), 403);
      assert.equal((await ctx.db.user.findUniqueOrThrow({ where: { id: tenant.owner.id } })).pinHash, tenant.owner.pinHash);
    });

    test("guesses at the PIN check count toward the same lockout as protected actions", async () => {
      const tenant = await createTenant(ctx.db);
      const auth = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
      const credentials = { token: auth.accessToken };
      const verify = (pin) => ctx.post("/api/auth/pin/verify", { pin }, credentials);
      const failures = () => ctx.db.auditLog.count({ where: { shopId: tenant.shop.id, action: "OWNER_PIN_VERIFICATION_FAILED" } });

      // A mistype and then the right PIN is an ordinary morning, not an attack.
      assertFailure(await verify("9999"), 403);
      assertSuccess(await verify(tenant.ownerPin));
      assert.equal(await failures(), 1);

      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const refused = await verify("9999");
        assert.equal(refused.status, attempt < 5 ? 403 : 429, JSON.stringify(refused.body));
        assert.equal(refused.body?.code, attempt < 5 ? "OWNER_PIN_INVALID" : "OWNER_PIN_LOCKED");
      }
      const locked = await verify(tenant.ownerPin);
      assert.equal(locked.status, 429);
      assert.equal(locked.body?.code, "OWNER_PIN_LOCKED");
      assert.equal(await failures(), 6, "a locked-out attempt is not another guess");
      const protectedAction = await ctx.delete("/api/customers/missing-customer", { ...credentials, ownerPin: tenant.ownerPin });
      assert.equal(protectedAction.body?.code, "OWNER_PIN_LOCKED", "one lockout covers the check and the actions");
      const audits = await ctx.db.auditLog.findMany({ where: { shopId: tenant.shop.id, action: "OWNER_PIN_VERIFICATION_FAILED" } });
      assert.ok(!JSON.stringify(audits).includes("9999"), "a rejected PIN must never be written to the audit log");
    });

    test("competing PIN changes cannot both use the same credential version", async (t) => {
      const tenant = await createTenant(ctx.db);
      const auth = await login(ctx, tenant.ownerMobile, tenant.ownerPassword);
      // Simultaneous HTTP sends can still reach the service sequentially. Hold
      // after real password verification until both requests have read the old
      // credentials; then let the transaction and guarded update race.
      const compare = bcrypt.compare.bind(bcrypt);
      let checks = 0;
      let release;
      const bothChecked = new Promise((resolve) => { release = resolve; });
      const verification = t.mock.method(bcrypt, "compare", async (password, hash) => {
        const valid = await compare(password, hash);
        if (password === tenant.ownerPassword && hash === tenant.owner.passwordHash) {
          if (++checks === 2) release();
          await bothChecked;
        }
        return valid;
      });
      let responses;
      try {
        responses = await Promise.all(["5678", "6789"].map((pin) => ctx.post("/api/auth/pin/set", {
          pin, currentPassword: tenant.ownerPassword,
        }, { token: auth.accessToken })));
      } finally { verification.mock.restore(); }
      assert.equal(checks, 2);
      assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
      assert.equal(await ctx.db.auditLog.count({ where: { shopId: tenant.shop.id, action: "PIN_CHANGED" } }), 1);
      assert.equal((await ctx.db.user.findUniqueOrThrow({ where: { id: tenant.owner.id } })).passwordHash, tenant.owner.passwordHash);
    });
  });
}
