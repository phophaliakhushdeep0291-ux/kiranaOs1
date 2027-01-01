import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import bcrypt from "bcryptjs";
import { createTenant, uniqueMobile } from "./factories.js";
import { assertFailure, assertSuccess, createIntegrationContext, resetDatabase } from "./setup.js";

process.env.AUTH_RATE_LIMIT_MAX = "10000";

const { MIN_NEW_PASSWORD_LENGTH } = await import("../../src/modules/auth/password-policy.js");

const GOOD = "mango-lassi-tuesday-47";
const TOO_SHORT = "blue-kettle-river".slice(0, MIN_NEW_PASSWORD_LENGTH - 1);
const COMMON = "Password@12345678";

test("new passwords", async (t) => {
  const ctx = await createIntegrationContext();
  t.after(() => ctx.close());
  t.beforeEach(() => resetDatabase(ctx.db));

  const registration = (password, extra = {}) => ({
    shopName: "Sunrise Traders", ownerName: "Asha Verma", city: "Jaipur", address: "12 Test Street",
    mobile: uniqueMobile(), ownerPin: "1234", password, ...extra,
  });
  const signIn = async (tenant) => {
    const auth = assertSuccess(await ctx.post("/api/auth/login", { mobile: tenant.ownerMobile, password: tenant.ownerPassword }));
    return { token: auth.accessToken };
  };
  const expectShort = (response) => {
    assertFailure(response, 400);
    assert.match(JSON.stringify(response.body.details), new RegExp(`at least ${MIN_NEW_PASSWORD_LENGTH} characters`));
  };
  const expectCommon = (response) => assert.equal(assertFailure(response, 400).code, "PASSWORD_TOO_COMMON");

  await t.test("a password chosen before the rules still signs in", async () => {
    for (const ownerPassword of ["123456", "Password123"]) {
      const tenant = await createTenant(ctx.db, { ownerMobile: uniqueMobile(), password: ownerPassword });
      assertSuccess(await ctx.post("/api/auth/login", { mobile: tenant.ownerMobile, password: ownerPassword }));
    }
  });

  await t.test("registration", async () => {
    expectShort(await ctx.post("/api/auth/register", registration(TOO_SHORT)));
    expectCommon(await ctx.post("/api/auth/register", registration(COMMON)));
    expectCommon(await ctx.post("/api/auth/register", registration("SunriseTraders@123")));
    const mobile = uniqueMobile();
    expectCommon(await ctx.post("/api/auth/register", registration(`+91 ${mobile}`, { mobile })));
    assert.equal(await ctx.db.shop.count(), 0, "a refused password must not leave a shop behind");
    assertSuccess(await ctx.post("/api/auth/register", registration(GOOD)), 201);
  });

  await t.test("a refused password does not use up the emailed reset link", async () => {
    const tenant = await createTenant(ctx.db, { shopName: "Moonlight Stores" });
    const token = "reset-token-long-enough-for-the-schema";
    await ctx.db.authToken.create({
      data: {
        shopId: tenant.shop.id, userId: tenant.owner.id, type: "password_reset", tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
        sentToEmail: "owner@example.com", expiresAt: new Date(Date.now() + 60_000),
      },
    });
    expectShort(await ctx.post("/api/auth/password/reset", { token, newPassword: TOO_SHORT }));
    expectCommon(await ctx.post("/api/auth/password/reset", { token, newPassword: COMMON }));
    expectCommon(await ctx.post("/api/auth/password/reset", { token, newPassword: "moonlight stores 99" }));
    assertSuccess(await ctx.post("/api/auth/password/reset", { token, newPassword: GOOD }));
  });

  await t.test("changing your own password", async () => {
    const tenant = await createTenant(ctx.db);
    const owner = await signIn(tenant);
    const change = (newPassword) => ctx.post("/api/auth/change-password", { currentPassword: tenant.ownerPassword, newPassword }, owner);
    expectShort(await change(TOO_SHORT));
    expectCommon(await change(COMMON));
    const { passwordHash } = await ctx.db.user.findUnique({ where: { id: tenant.owner.id } });
    assert.ok(await bcrypt.compare(tenant.ownerPassword, passwordHash), "a refused password must change nothing");
    assertSuccess(await change(GOOD));
  });

  await t.test("adding staff and giving staff a new password", async () => {
    const tenant = await createTenant(ctx.db);
    const owner = { ...(await signIn(tenant)), ownerPin: tenant.ownerPin };
    const invite = (password) => ctx.post("/api/auth/staff", { name: "Gopal Yadav", mobile: "9812345670", password, role: "staff" }, owner);
    expectShort(await invite(TOO_SHORT));
    expectCommon(await invite(COMMON));
    expectCommon(await invite("gopal-9812345670"));
    const staff = assertSuccess(await invite(GOOD), 201);

    const edit = (body) => ctx.request("PATCH", `/api/auth/staff/${staff.id}`, { body, ...owner });
    expectShort(await edit({ password: TOO_SHORT }));
    expectCommon(await edit({ password: "Gopal@Yadav#2026" }));
    // The name being saved in the same request counts too.
    expectCommon(await edit({ name: "Chandrakant Joshi", password: "chandrakant.joshi1" }));
    assertSuccess(await edit({ password: "seven-green-parrots" }));
    // Editing anything else never asks about the password.
    assertSuccess(await edit({ name: "Gopal Y" }));
  });
});
