import { z } from "@/lib/zod";
import { MIN_NEW_PASSWORD_LENGTH } from "@/features/core/auth/api";

export const recoverySchema = z.object({
  identifier: z.string().check(z.trim(), z.minLength(3, "auth.identifierRequired")),
});

export const loginSchema = z.extend(recoverySchema, {
  // Spaces can be intentional in a password; never normalize credentials.
  password: z.string().check(z.minLength(1, "auth.passwordRequired")),
});

export const resetPasswordSchema = z.object({
  newPassword: z.string().check(z.minLength(MIN_NEW_PASSWORD_LENGTH, "auth.passwordMin")),
  confirmPassword: z.string().check(z.minLength(1, "auth.confirmPasswordRequired")),
}).check(z.refine((value) => value.newPassword === value.confirmPassword, {
  message: "auth.passwordMismatch",
  path: ["confirmPassword"],
}));

// React Hook Form exposes messages as plain strings. Narrow them to this
// schema's key set before passing them to the typed translator.
export function authValidationKey(message?: string) {
  switch (message) {
    case "auth.identifierRequired":
    case "auth.passwordRequired":
    case "auth.passwordMin":
    case "auth.confirmPasswordRequired":
    case "auth.passwordMismatch":
      return message;
    default:
      return "auth.loginFailed";
  }
}
