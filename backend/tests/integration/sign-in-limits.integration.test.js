import test, { after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { createIntegrationContext, resetDatabase, assertFailure, assertSuccess } from "./setup.js";
import { createTenant, uniqueMobile } from "./factories.js";

const MAX_FAILURES = 10;

const ctx = await createIntegrationContext();
if (ctx.skip) {
  test("sign-in limit integration unavailable", { skip: ctx.reason }, () => {});
} else {
  after(async () => ctx.close());
  beforeEach(async () => resetDatabase(ctx.db));

  // Every request comes from its own address. Guessing from many addresses is what
  // the per-address limiter cannot see, and it must not be what stops these tests.
  let address = 0;
  const elsewhere = (headers = {}) => {
    address += 1;
    return { ...headers, "x-forwarded-for": `10.0.${address >> 8}.${address & 255}` };
  };
  const attempt = (body, deviceId) => ctx.post("/api/auth/login", body, { headers: elsewhere({ "x-device-id": deviceId }) });
  // Every wrong guess is different, as a real one would be.
  const wrong = (extra) => ({ ...extra, password: `wrong-${crypto.randomUUID()}` });
  async function fail(times, body, deviceId) {
    const statuses = [];
    for (let i = 0; i < times; i += 1) statuses.push((await attempt(wrong(body), deviceId)).status);
    return statuses;
  }
  const expectPaused = (response) => {
    assertFailure(response, 429);
    assert.equal(response.body.code, "SIGN_IN_PAUSED", JSON.stringify(response.body));
    assert.ok(response.body.retryAfterSeconds > 0 && response.body.retryAfterSeconds <= 15 * 60, JSON.stringify(response.body));
  };
  const resetThrottle = () => ctx.db.signInThrottle.deleteMany();
  const endPauses = () => ctx.db.signInThrottle.updateMany({ data: { windowEndsAt: new Date(Date.now() - 1000) } });

  describe("wrong passwords are limited per account", () => {
    test("ten wrong passwords pause the account even when each comes from a new device, and the pause ends", async () => {
      const tenant = await createTenant(ctx.db);
      const statuses = [];
      for (let i = 0; i < MAX_FAILURES; i += 1) {
        statuses.push((await attempt(wrong({ mobile: tenant.ownerMobile }), `stranger-device-${i}`)).status);
      }
      assert.deepEqual(statuses, [...Array(MAX_FAILURES - 1).fill(401), 429]);
      expectPaused(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, "stranger-device-new"));

      // However the number is written, and whichever shop is named, it is one account.
      expectPaused(await attempt(wrong({ identifier: `+91 ${tenant.ownerMobile}` }), "stranger-device-new"));
      expectPaused(await attempt(wrong({ mobile: tenant.ownerMobile, shopId: tenant.shop.id }), "stranger-device-new"));

      await endPauses();
      assertSuccess(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, "owner-new-phone"));
    });

    test("asking again during a pause does not make it longer", async () => {
      const tenant = await createTenant(ctx.db);
      await fail(MAX_FAILURES, { mobile: tenant.ownerMobile }, "stranger-device");
      const [before] = await ctx.db.signInThrottle.findMany();
      await fail(3, { mobile: tenant.ownerMobile }, "stranger-device");
      const [later] = await ctx.db.signInThrottle.findMany();
      assert.equal(later.windowEndsAt.getTime(), before.windowEndsAt.getTime());
    });

    test("a stranger cannot lock the owner out of a till the owner already uses", async () => {
      const tenant = await createTenant(ctx.db);
      const till = "owner-till-device";
      assertSuccess(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, till));

      await fail(MAX_FAILURES, { mobile: tenant.ownerMobile }, "stranger-device");
      expectPaused(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, "stranger-device"));
      assertSuccess(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, till));

      // The till is not a way around the limit: it has its own, of the same size.
      const atTheTill = await fail(MAX_FAILURES, { mobile: tenant.ownerMobile }, till);
      assert.deepEqual(atTheTill, [...Array(MAX_FAILURES - 1).fill(401), 429]);
      expectPaused(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, till));
    });

    test("a device the owner removed is a stranger again", async () => {
      const tenant = await createTenant(ctx.db);
      const phone = "former-cashier-phone";
      assertSuccess(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, phone));
      await ctx.db.device.updateMany({ where: { deviceId: phone }, data: { status: "revoked" } });
      await fail(MAX_FAILURES, { mobile: tenant.ownerMobile }, "stranger-device");
      expectPaused(await attempt(wrong({ mobile: tenant.ownerMobile }), phone));
    });

    test("an ordinary mistype followed by the right password starts the count again", async () => {
      const tenant = await createTenant(ctx.db);
      const till = "owner-till-device";
      assertSuccess(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, till));
      for (let morning = 0; morning < 3; morning += 1) {
        assert.deepEqual(await fail(5, { mobile: tenant.ownerMobile }, till), Array(5).fill(401));
        assertSuccess(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, till));
      }
    });

    test("an account that does not exist answers exactly like one that does", async () => {
      const tenant = await createTenant(ctx.db);
      const strip = ({ status, body }) => ({ status, body: { ...body, requestId: null, retryAfterSeconds: body.retryAfterSeconds ? "some" : undefined } });
      const real = [];
      const missing = [];
      const missingMobile = uniqueMobile();
      for (let i = 0; i <= MAX_FAILURES; i += 1) {
        real.push(strip(await attempt(wrong({ mobile: tenant.ownerMobile }), "stranger-device")));
        missing.push(strip(await attempt(wrong({ mobile: missingMobile }), "stranger-device")));
      }
      assert.deepEqual(missing, real);
      assert.equal(real.at(-1).status, 429);
    });

    test("a missing account costs a password check too, so timing does not give it away", async (t) => {
      const compare = t.mock.method(bcrypt, "compare");
      assertFailure(await attempt(wrong({ mobile: uniqueMobile() }), "stranger-device"), 401);
      assert.equal(compare.mock.callCount(), 1);
    });

    test("registering another shop on the victim's number does not reset the count", async () => {
      const victim = await createTenant(ctx.db);
      const attacker = await createTenant(ctx.db, { ownerMobile: victim.ownerMobile, password: "AttackerOwnPassword" });
      const own = { mobile: victim.ownerMobile, password: attacker.ownerPassword, shopId: attacker.shop.id };

      // The attacker signs in to their own shop between guesses at the victim's.
      const statuses = [];
      for (let i = 0; i <= MAX_FAILURES; i += 1) {
        assert.ok([200, 429].includes((await attempt(own, "attacker-laptop")).status));
        statuses.push((await attempt(wrong({ mobile: victim.ownerMobile, shopId: victim.shop.id }), "attacker-laptop")).status);
      }
      assert.equal(statuses.at(-1), 429, JSON.stringify(statuses));

      // Nor does making their own password match each guess, which would otherwise
      // turn every guess at the victim into a successful sign-in.
      await resetThrottle();
      const guesses = [];
      for (let i = 0; i <= MAX_FAILURES; i += 1) {
        const guess = `guess-number-${i}`;
        await ctx.db.user.update({ where: { id: attacker.owner.id }, data: { passwordHash: await bcrypt.hash(guess, 4) } });
        await attempt({ mobile: victim.ownerMobile, password: guess }, "attacker-laptop");
        guesses.push((await ctx.db.signInThrottle.findMany()).some((row) => row.failures >= MAX_FAILURES));
      }
      assert.equal(guesses.at(-1), true, "guesses that also sign the attacker in must still count against the victim");
      expectPaused(await attempt({ mobile: victim.ownerMobile, password: victim.ownerPassword, shopId: victim.shop.id }, "attacker-laptop"));
    });

    test("guesses sent at the same moment cannot slip past the limit", async (t) => {
      const tenant = await createTenant(ctx.db);
      const compare = t.mock.method(bcrypt, "compare");
      const answers = await Promise.all(Array.from({ length: 30 }, () => attempt(wrong({ mobile: tenant.ownerMobile }), "stranger-device")));
      assert.ok(answers.every(({ status }) => status === 401 || status === 429), JSON.stringify(answers.map(({ status }) => status)));
      assert.ok(compare.mock.callCount() <= MAX_FAILURES, `${compare.mock.callCount()} passwords were checked`);
    });

    test("resetting the password by email opens the account again", async () => {
      const tenant = await createTenant(ctx.db);
      const email = `owner-${crypto.randomUUID()}@example.com`;
      const till = "owner-till-device";
      await ctx.db.user.update({ where: { id: tenant.owner.id }, data: { email } });
      assertSuccess(await attempt({ email, password: tenant.ownerPassword }, till));
      await fail(MAX_FAILURES, { email }, "owner-new-phone");
      await fail(MAX_FAILURES, { mobile: tenant.ownerMobile }, till);

      const token = `reset-${crypto.randomUUID()}`;
      await ctx.db.authToken.create({
        data: {
          userId: tenant.owner.id, shopId: tenant.shop.id, type: "password_reset", sentToEmail: email,
          tokenHash: crypto.createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const newPassword = "mango-lassi-tuesday-47";
      assertSuccess(await ctx.post("/api/auth/password/reset", { token, newPassword }, { headers: elsewhere() }));
      assertSuccess(await attempt({ email, password: newPassword }, "owner-new-phone"));
      assertSuccess(await attempt({ mobile: tenant.ownerMobile, password: newPassword }, till));
    });

    test("the two signed-in screens that ask for the password share one limit", async () => {
      const tenant = await createTenant(ctx.db);
      const auth = assertSuccess(await attempt({ mobile: tenant.ownerMobile, password: tenant.ownerPassword }, "owner-till-device"));
      const asOwner = (path, body) => ctx.post(path, body, { token: auth.accessToken, headers: elsewhere({ "x-device-id": "owner-till-device" }) });
      const statuses = [];
      for (let i = 0; i < MAX_FAILURES; i += 1) {
        const guess = `wrong-${crypto.randomUUID()}`;
        statuses.push((i % 2
          ? await asOwner("/api/auth/pin/set", { pin: "4321", currentPassword: guess })
          : await asOwner("/api/auth/change-password", { currentPassword: guess, newPassword: "mango-lassi-tuesday-47" })).status);
      }
      assert.deepEqual(statuses, [401, 403, 401, 403, 401, 403, 401, 403, 401, 429]);
      expectPaused(await asOwner("/api/auth/pin/set", { pin: "4321", currentPassword: tenant.ownerPassword }));
      expectPaused(await asOwner("/api/auth/change-password", { currentPassword: tenant.ownerPassword, newPassword: "mango-lassi-tuesday-47" }));
      await endPauses();
      assertSuccess(await asOwner("/api/auth/pin/set", { pin: "4321", currentPassword: tenant.ownerPassword }));
    });

    test("the table keeps no phone number, email or password, and drops what has ended", async () => {
      const tenant = await createTenant(ctx.db);
      await attempt({ mobile: tenant.ownerMobile, password: "plainly-visible-guess" }, "stranger-device");
      const stored = JSON.stringify(await ctx.db.signInThrottle.findMany());
      assert.ok(!stored.includes(tenant.ownerMobile) && !stored.includes("plainly-visible-guess"), stored);
      // A plain hash of a ten-digit number is reversed by trying them all.
      assert.ok(!stored.includes(crypto.createHash("sha256").update(tenant.ownerMobile).digest("hex")));

      await endPauses();
      await attempt(wrong({ mobile: uniqueMobile() }), "stranger-device");
      assert.equal(await ctx.db.signInThrottle.count(), 1);
    });
  });
}
