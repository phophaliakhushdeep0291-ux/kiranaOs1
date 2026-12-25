import { z } from "@/lib/zod";
import type { Translate } from "./i18n";

export const ownerPinSchema = (t: Translate) => z.object({
  currentPassword: z.string().check(z.minLength(1, t("settings.security.pwRequired"))),
  pin: z.string().check(z.regex(/^\d{4}$/, t("settings.security.pinFourDigits"))),
  confirmPin: z.string(),
}).check(z.refine((data) => data.pin === data.confirmPin, {
  message: t("settings.security.pinMismatch"), path: ["confirmPin"],
}));
export type OwnerPinData = z.infer<ReturnType<typeof ownerPinSchema>>;
