import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loginSchema, resetPasswordSchema } from "@/features/core/auth/form-schemas";
import { MIN_NEW_PASSWORD_LENGTH, passwordProblem } from "@/features/core/auth/api";
import { interpolate, type Translate } from "@/features/core/settings/i18n";
import { englishTranslations } from "@/features/core/settings/translations/english";
import { hindiTranslations } from "@/features/core/settings/translations/hindi";

const en: Translate = (key, vars) => interpolate(englishTranslations[key], vars);
const hi: Translate = (key, vars) => interpolate(hindiTranslations[key], vars);
const refusal = (code: string, extra = {}) => Object.assign(new Error("server text"), { data: { code, ...extra } });

describe("rules for new passwords", () => {
  it("asks for the same length as the server", () => {
    const server = readFileSync(new URL("../../../backend/src/modules/auth/password-policy.js", import.meta.url), "utf8");
    expect(server).toContain(`export const MIN_NEW_PASSWORD_LENGTH = ${MIN_NEW_PASSWORD_LENGTH};`);
  });

  it("applies to a reset, and never to signing in", () => {
    const short = "a".repeat(MIN_NEW_PASSWORD_LENGTH - 1);
    const reset = resetPasswordSchema.safeParse({ newPassword: short, confirmPassword: short });
    expect(reset.success).toBe(false);
    if (!reset.success) expect(reset.error.issues[0].message).toBe("auth.passwordMin");
    expect(resetPasswordSchema.safeParse({ newPassword: `${short}b`, confirmPassword: `${short}b` }).success).toBe(true);
    expect(loginSchema.safeParse({ identifier: "9876543210", password: "123456" }).success).toBe(true);
  });

  it("says the length in both languages", () => {
    for (const t of [en, hi]) {
      for (const key of ["auth.passwordMin", "auth.resetDescription"] as const) {
        expect(t(key, { min: MIN_NEW_PASSWORD_LENGTH })).toContain(String(MIN_NEW_PASSWORD_LENGTH));
      }
    }
  });

  it("explains the server's refusals in the shopkeeper's language", () => {
    expect(passwordProblem(refusal("PASSWORD_TOO_COMMON"), en)).toMatch(/Too easy to guess/);
    expect(passwordProblem(refusal("PASSWORD_TOO_COMMON"), hi)).toMatch(/अंदाज़ा/);
    expect(passwordProblem(refusal("SIGN_IN_PAUSED", { retryAfterSeconds: 601 }), en)).toMatch(/in 11 min/);
    expect(passwordProblem(refusal("SIGN_IN_PAUSED", { retryAfterSeconds: 5 }), hi)).toMatch(/1 मिनट/);
    // An older or unusual reply must not show "NaN".
    expect(passwordProblem(refusal("SIGN_IN_PAUSED"), en)).toMatch(/in 15 min/);
  });

  it("leaves every other error to the screen", () => {
    for (const error of [refusal("DEVICE_LIMIT_EXCEEDED"), new Error("offline"), null, undefined, "text"]) {
      expect(passwordProblem(error, en)).toBeNull();
    }
  });
});
