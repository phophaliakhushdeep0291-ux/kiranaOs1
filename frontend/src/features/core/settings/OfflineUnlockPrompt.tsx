import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, WifiOff } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { authSessionIdentity } from "@/lib/storage/auth-storage";
import { canVerifyCounterPinOffline } from "@/lib/storage/counter-pin-offline";
import { checkOwnerPin } from "./api";
import { isBiometricEnrolled } from "./biometric-unlock";
import { armOfflineUnlock } from "./counter-unlock";
import { useAppLanguage } from "./i18n";
import { getSecurityPolicySync } from "./security-policy";

const DISMISSED_KEY = "kiranaos.security.offlineUnlockPrompt.dismissed.v1";

function isDismissed(): boolean {
  try { return sessionStorage.getItem(DISMISSED_KEY) === authSessionIdentity(); } catch { return false; }
}

/** True when this counter will lock and, on its own, could not open again. */
function wouldStrandCounter(): boolean {
  const policy = getSecurityPolicySync();
  if (!policy.autoLock && !policy.requireLoginOnStart) return false;
  return !canVerifyCounterPinOffline() && !(policy.biometric && isBiometricEnrolled());
}

/**
 * Asks for the owner PIN once, while there is still a connection to check it on.
 *
 * Signing in takes a password, never the PIN, and the counter can only check
 * offline a PIN the server has already accepted here. So a till that was signed
 * in and then lost its internet locked and refused even the right PIN. This is
 * the one moment that can be prevented, because signing in needs a connection.
 */
export function OfflineUnlockPrompt() {
  const { t } = useAppLanguage();
  const { toast } = useToast();
  const [dismissed, setDismissed] = useState(isDismissed);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  // Read on every render, so arming it anywhere else (a refund's PIN, an online
  // unlock) takes the strip away too.
  const needed = !dismissed && wouldStrandCounter();
  const { data } = useQuery({ queryKey: ["owner-pin-status"], queryFn: checkOwnerPin, retry: 1, enabled: needed });
  if (!needed || data?.hasPin !== true) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking) return;
    setChecking(true);
    setError(null);
    try {
      await armOfflineUnlock(pin.trim());
      toast({ title: t("chrome.offlineUnlock.done"), description: t("chrome.offlineUnlock.doneBody") });
    } catch (err) {
      setError((err as { message?: string })?.message || t("chrome.offlineUnlock.failed"));
    } finally {
      setPin("");
      setChecking(false);
    }
  }

  function dismiss() {
    try { sessionStorage.setItem(DISMISSED_KEY, authSessionIdentity() ?? ""); } catch { /* asks again on the next load */ }
    setDismissed(true);
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      data-testid="offline-unlock-prompt"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-sky-300 bg-sky-50 px-3 py-2 text-sky-900 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-200"
    >
      <WifiOff size={16} className="shrink-0" aria-hidden="true" />
      <div className="min-w-[200px] flex-1">
        <p className="text-[13px] font-bold leading-tight">{t("chrome.offlineUnlock.title")}</p>
        {error
          ? <p role="alert" className="text-[12px] font-semibold leading-tight text-rose-700 dark:text-rose-300">{error}</p>
          : <p className="text-[12px] leading-tight opacity-80">{t("chrome.offlineUnlock.body")}</p>}
      </div>
      <input
        type="password"
        inputMode="numeric"
        autoComplete="off"
        maxLength={4}
        aria-label={t("chrome.offlineUnlock.pin")}
        placeholder="••••"
        value={pin}
        disabled={checking}
        onChange={(event) => { setPin(event.target.value.replace(/\D/g, "").slice(0, 4)); setError(null); }}
        className="h-11 w-24 rounded-lg border border-current/30 bg-white px-3 text-center text-[16px] tracking-[0.3em] text-sky-950"
      />
      <button
        type="submit"
        disabled={checking || pin.length !== 4}
        className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-lg border border-current/30 bg-white/70 px-3 text-[12px] font-bold disabled:opacity-50 dark:bg-black/20"
      >
        {checking ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
        {t("chrome.offlineUnlock.save")}
      </button>
      <button type="button" onClick={dismiss} disabled={checking} className="inline-flex h-11 shrink-0 items-center px-2 text-[12px] font-bold underline">
        {t("chrome.offlineUnlock.later")}
      </button>
    </form>
  );
}
