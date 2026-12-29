import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { formatMoney } from "@/lib/money";
import { addonSummary, type CartItem } from "../billing-types";
import { cartItemUnitRate } from "../billing-calculations";

export function GuestSplit({ cart, blocked, busy, onSplit }: {
  cart: CartItem[];
  blocked: boolean;
  busy: boolean;
  onSplit: (units: number[]) => Promise<string | null>;
}) {
  const { t } = useAppLanguage();
  const [open, setOpen] = useState(false);
  const [units, setUnits] = useState<number[]>([]);
  const [error, setError] = useState("");
  const change = (i: number, delta: number) => {
    setUnits(old => old.map((n, index) => index === i ? n + delta : n));
    setError("");
  };
  const valid = units.some(n => n > 0) && cart.some((line, i) => line.quantity > units[i]);
  return <>
    <Button type="button" variant="outline" className="my-2 w-full" disabled={busy}
      onClick={() => { setUnits(cart.map(() => 0)); setOpen(true); setError(""); }}>
      {t("billing.guest.splitGuest")}
    </Button>
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("billing.guest.splitGuest")}</DialogTitle>
          <DialogDescription>{t(blocked ? "billing.guest.splitBlocked" : "billing.guest.guestHelp")}</DialogDescription>
        </DialogHeader>
        {!blocked && cart.map((item, i) => {
          const name = [item.product.name, item.sellingUnit?.name, addonSummary(item.addons), item.note].filter(Boolean).join(" · ");
          return <div key={i} className="flex items-center justify-between gap-2 border-b pb-3">
            <div className="min-w-0 break-words text-sm font-semibold">{name}
              <p className="text-xs font-normal text-muted-foreground">{item.quantity} × {formatMoney(cartItemUnitRate(item))}</p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" variant="outline" className="size-11" aria-label={t("billing.guest.leaveOne", { item: name })}
                disabled={busy || !units[i]} onClick={() => change(i, -1)}>−</Button>
              <output className="min-w-5 text-center font-semibold">{units[i]}</output>
              <Button type="button" variant="outline" className="size-11" aria-label={t("billing.guest.takeOne", { item: name })}
                disabled={busy || units[i] >= item.quantity} onClick={() => change(i, 1)}>+</Button>
            </div>
          </div>;
        })}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {!blocked && <Button type="button" disabled={busy || !valid} onClick={async () => {
          const failure = await onSplit(units);
          if (failure) setError(failure);
          else setOpen(false);
        }}>{t("billing.guest.guestPay")}</Button>}
      </DialogContent>
    </Dialog>
  </>;
}
