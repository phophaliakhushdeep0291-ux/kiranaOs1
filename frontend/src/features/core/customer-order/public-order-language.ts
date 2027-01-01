import { useCallback } from "react";
import { interpolate, useAppLanguage, type TranslationKey as SharedKey, type TranslationVars } from "@/features/core/settings/i18n";
import { publicOrderEn } from "@/features/core/settings/translations/public-order";
import { publicOrderHi } from "@/features/core/settings/translations/public-order.hi";

export type TranslationKey = keyof typeof publicOrderEn | SharedKey;

// Keep the guest's menu available in both languages in the same request as
// the order page. No cashier route imports either public dictionary.
export function usePublicOrderLanguage() {
  const { language, t: shared } = useAppLanguage();
  const copy = language === "hi" ? publicOrderHi : publicOrderEn;
  const t = useCallback((key: TranslationKey, vars?: TranslationVars) => {
    if (Object.prototype.hasOwnProperty.call(copy, key)) {
      return interpolate(copy[key as keyof typeof publicOrderEn], vars);
    }
    return shared(key as SharedKey, vars);
  }, [copy, shared]);
  return { t };
}
