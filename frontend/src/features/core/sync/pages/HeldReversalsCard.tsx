import { useState } from "react";
import { OwnerPinModal } from "@/components/security/OwnerPinModal";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { formatMoney } from "@/lib/money";
import { ApiClientError } from "@/lib/api/http";
import { formatShortDate } from "@/features/core/customers/customer-ledger-data";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { answerHeldReversal, type HeldReversal } from "@/features/core/sync/held-reversal-answer";

/**
 * Asks the owner about each reversal the till will not send by itself, because the
 * customer's balance was adjusted by hand after it. See `held-reversals.ts`.
 */
export function HeldReversalsCard({ reversals, onAnswered }: {
  reversals: HeldReversal[];
  onAnswered: (answer: "remove" | "send") => void;
}) {
  const { t } = useAppLanguage();
  const { toast } = useToast();
  const [asked, setAsked] = useState<{ reversal: HeldReversal; answer: "remove" | "send" } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (reversals.length === 0) return null;

  const outcome = (reversal: HeldReversal, answer: "remove" | "send") =>
    t(answer === "remove" ? "sync.held.removeResult" : "sync.held.sendResult", {
      name: reversal.customerName,
      amount: formatMoney(answer === "remove" ? reversal.owedIfRemoved : reversal.owedIfSent),
    });
  const ask = (reversal: HeldReversal, answer: "remove" | "send") => { setError(null); setAsked({ reversal, answer }); };

  async function confirm(ownerPin: string, reason: string) {
    if (!asked) return;
    setSaving(true);
    try {
      const saved = await answerHeldReversal(asked.reversal.eventId, asked.answer, ownerPin, reason);
      toast(saved
        ? { title: t("sync.held.saved"), description: outcome(asked.reversal, asked.answer) }
        : { title: t("sync.toast.alreadyReviewed") });
      setAsked(null);
      onAnswered(asked.answer);
    } catch (failure) {
      const noAnswer = failure instanceof TypeError || (failure instanceof ApiClientError && (failure.status === 408 || failure.status >= 500));
      setError(noAnswer || !(failure instanceof Error) ? t("sync.held.offline") : failure.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="border-amber-300 bg-amber-50/60 dark:bg-amber-950/10" data-testid="held-reversals">
      <CardHeader>
        <CardTitle className="text-lg">{t("sync.held.title")}</CardTitle>
        <CardDescription>{t("sync.held.body")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {reversals.map((reversal) => (
          <div key={reversal.eventId} className="rounded-lg border bg-background p-4 text-sm">
            <p className="font-semibold">{t("sync.held.reversed", { name: reversal.customerName, amount: formatMoney(reversal.amount), paid: formatShortDate(reversal.paidAt), when: formatShortDate(reversal.reversedAt) })}</p>
            <ul className="mt-1 text-muted-foreground">
              {reversal.adjustments.map((row) => (
                <li key={row.id}>{t("sync.held.adjusted", { amount: `${row.amount < 0 ? "−" : "+"}${formatMoney(Math.abs(row.amount))}`, when: formatShortDate(row.at) })}{row.note ? ` (${row.note})` : ""}</li>
              ))}
            </ul>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {(["remove", "send"] as const).map((answer) => (
                <div key={answer}>
                  <Button className="h-auto min-h-11 w-full whitespace-normal" variant="outline" disabled={saving} onClick={() => ask(reversal, answer)}>
                    {t(answer === "remove" ? "sync.held.remove" : "sync.held.send")}
                  </Button>
                  <p className="mt-1 text-xs text-muted-foreground">{outcome(reversal, answer)}</p>
                </div>
              ))}
            </div>
          </div>
        ))}
      </CardContent>
      <OwnerPinModal
        open={asked !== null}
        title={t(asked?.answer === "send" ? "sync.held.send" : "sync.held.remove")}
        description={asked ? outcome(asked.reversal, asked.answer) : undefined}
        loading={saving}
        error={error}
        onCancel={() => setAsked(null)}
        onConfirm={({ ownerPin, reason }) => confirm(ownerPin, reason)}
      />
    </Card>
  );
}
