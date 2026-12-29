import { useEffect } from "react";
import { useGetShop } from "@/lib/api/client";
import { getStoredBusinessType, profileBusinessType, saveBusinessType } from "./business-type-store";

// Registration and the owner's settings screen persist explicit choices.
// Hydrating a profile must never write another shop's local preference back.
export function useBusinessTypeServerSync(activeShopId?: string) {
  const { data } = useGetShop();
  const raw = data?.settingsJson;
  const shopId = data?.id;

  useEffect(() => {
    if (!activeShopId || shopId !== activeShopId) return;
    const key = profileBusinessType(raw);
    if (key && key !== getStoredBusinessType()) saveBusinessType(key);
  }, [activeShopId, shopId, raw]);
}
