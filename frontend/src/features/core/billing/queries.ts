import { useMutation } from "@tanstack/react-query";
import { ApiClientError } from "@/lib/api/http";
import { getMutationOptions, type MutationHookOptions } from "@/lib/api/query-options";
import { createBillLocalFirst } from "@/features/core/billing/local-actions";
import { createBill } from "@/features/core/billing/api";
import type { Bill, BillInput } from "@/types/api";

export interface ConfirmBillVariables {
  data: BillInput;
  requiresOnline?: boolean;
  /**
   * Counts the online saves whose outcome nobody knows: +1 as one is sent, -1 if
   * the server then refuses it. A timeout, a dropped connection and a 5xx are not
   * refusals — the bill may be in the books — so those stay counted.
   */
  onUnanswered?: (change: 1 | -1) => void;
}

function wasRefused(error: unknown) {
  return error instanceof ApiClientError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

export function useConfirmBill(options?: MutationHookOptions<Bill, ConfirmBillVariables>) {
  return useMutation<Bill, ApiClientError, ConfirmBillVariables>({
    ...getMutationOptions<Bill, ConfirmBillVariables>(options),
    // This mutation writes to IndexedDB first. TanStack's default "online"
    // mode pauses it before mutationFn when navigator.onLine is false, leaving
    // the billing UI stuck on Saving and never creating the outbox record.
    networkMode: "always",
    mutationFn: ({ data, requiresOnline, onUnanswered }) => {
      const saveOnline = () => {
        onUnanswered?.(1);
        return createBill(data).catch((error: unknown) => {
          if (wasRefused(error)) onUnanswered?.(-1);
          throw error;
        });
      };
      // A bill that closes a trade's own record — a prescription it dispenses, a
      // handset it reserves — commits with that record on the server or not at
      // all. Queued, the till would say "saved" about a slip or a serial another
      // counter can still take, and the refusal would arrive after the customer
      // had left. The payload is the evidence; `requiresOnline` covers a control
      // that needs the server before it has put anything on the payload.
      if (requiresOnline || data.prescriptionId || (data.items ?? []).some((item) => item.trackedUnitId)) {
        if (typeof navigator !== "undefined" && !navigator.onLine) {
          throw new ApiClientError("Reconnect to save this register-linked bill. Your draft is still open.", 0, { code: "REGISTER_BILL_OFFLINE" });
        }
        return saveOnline();
      }
      // Guest snapshots are a server-owned contract. Do not announce a local
      // sale or clear its table before that contract and settlement commit.
      if ((data.items ?? []).some((item) => item.guestOrderId || item.guestOrderLineId)) {
        if (typeof navigator !== "undefined" && !navigator.onLine) {
          throw new ApiClientError("Connect to settle a QR order. The bill is still open and has not been saved.", 0, { code: "GUEST_SETTLEMENT_OFFLINE" });
        }
        return saveOnline();
      }
      if (data.offerId || Number(data.loyaltyPointsToRedeem || 0) > 0 || (data.payments ?? []).some((payment) => payment.mode === "gift_card")) {
        if (typeof navigator !== "undefined" && !navigator.onLine) {
          throw new ApiClientError("Coupons, rewards, and gift-card redemption need a connection so value and the bill commit together", 0, { code: "VALUE_REDEMPTION_OFFLINE" });
        }
        return saveOnline();
      }
      return createBillLocalFirst(data);
    },
  });
}
