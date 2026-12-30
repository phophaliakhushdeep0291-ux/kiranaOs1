import { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Star, X } from "lucide-react";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { useAppLanguage } from "@/features/core/settings/i18n";
import type { Product } from "@/types/api";
import { defaultSellingUnit } from "../../cart-product";
import { normalizeSearchText, productTilePrice } from "../billing-calculations";
import { actionKeys, PIN_LIMIT, pinChoices, resolvePins, type CounterAction, type CounterPrefs, type Tile } from "../counter-favourites";

export const actionLabels = {
  discount: "billing.summary.discount", coupon: "billing.search.actionCoupons",
  customer: "billing.summary.customerFallback", hold: "billing.summary.hold",
} as const;

function itemName({ product, unit }: Tile) {
  return [product.name, unit?.name].filter(Boolean).join(" · ");
}

export function CounterEditor({ index, catalogue, prefs, onSave, close }: {
  index: { product: Product; searchText: string }[];
  catalogue: Map<string, Product>;
  prefs: CounterPrefs;
  onSave: (prefs: CounterPrefs) => boolean;
  close: () => void;
}) {
  const { t } = useAppLanguage();
  const [query, setQuery] = useState("");
  const [pins, setPins] = useState(prefs.pins);
  const [actions, setActions] = useState<CounterAction[]>(prefs.actions);
  const [error, setError] = useState(false);
  const chosen = resolvePins(pins, catalogue);
  const visible = chosen.map(item => item.key);
  const [limit, setLimit] = useState(30);
  const matches = useMemo(() => {
    const term = normalizeSearchText(query);
    const rows: Tile[] = [];
    for (const { product, searchText } of index) {
      for (const entry of pinChoices(product)) {
        if (!term || searchText.includes(term) ||
          normalizeSearchText([product.name, entry.unit?.name, entry.unit?.barcode, entry.unit?.sku, product.barcode, product.sku].join(" ")).includes(term)) {
          rows.push(entry);
          if (rows.length > limit) return rows;
        }
      }
    }
    return rows;
  }, [query, index, limit]);
  function move(from: number, to: number) {
    const next = [...visible];
    next.splice(to, 0, ...next.splice(from, 1));
    setPins(next);
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent data-counter-editor="" className="flex h-[min(44rem,90dvh)] max-h-[90vh] flex-col gap-3 overflow-hidden sm:max-w-xl">
        <div className="pr-10">
          <DialogTitle>{t("billing.pins.title")}</DialogTitle>
          <DialogDescription className="mt-1">{t("billing.pins.help", { count: PIN_LIMIT })}</DialogDescription>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <h3 className="text-sm font-bold">{t("billing.search.quickActions")}</h3>
          <div className="mb-4 mt-1 grid grid-cols-2 gap-1 sm:grid-cols-4">
            {actionKeys.map(key => (
              <button key={key} type="button" aria-pressed={actions.includes(key)}
                onClick={() => setActions(actions.includes(key) ? actions.filter(k => k !== key) : [...actions, key])}
                className="min-h-11 rounded-lg border text-xs font-semibold aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground">
                {t(actionLabels[key])}
              </button>
            ))}
          </div>
          <h3 className="text-sm font-bold">{t("billing.pins.favourites")} · {chosen.length}/{PIN_LIMIT}</h3>
          {chosen.map((entry, i) => (
            <div key={entry.key} className="flex items-center border-b text-sm">
              <span className="min-w-0 flex-1 break-words">{itemName(entry)}</span>
              <button type="button" aria-label={t("billing.pins.up", { name: itemName(entry) })} disabled={!i}
                className="grid size-11 place-items-center disabled:opacity-25" onClick={() => move(i, i-1)}><ChevronUp size={17} /></button>
              <button type="button" aria-label={t("billing.pins.down", { name: itemName(entry) })} disabled={i === chosen.length-1}
                className="grid size-11 place-items-center disabled:opacity-25" onClick={() => move(i, i+1)}><ChevronDown size={17} /></button>
              <button type="button" aria-label={t("billing.cart.remove", { name: itemName(entry) })} className="grid size-11 place-items-center"
                onClick={() => setPins(visible.filter(k => k !== entry.key))}><X size={16} /></button>
            </div>
          ))}
          <div className="sticky top-0 bg-background py-2">
            <input type="search" value={query} onChange={e => { setQuery(e.target.value); setLimit(30); }}
              placeholder={t("billing.search.placeholderShort")} aria-label={t("billing.search.placeholderShort")}
              className="h-11 w-full rounded-lg border bg-background px-3 text-base" />
          </div>
          {!matches.length && <p className="text-sm">{t("billing.search.noMatch")}</p>}
          {matches.slice(0, limit).map(entry => {
            const pinned = visible.includes(entry.key);
            return (
              <button type="button" key={entry.key} aria-pressed={pinned} disabled={!pinned && visible.length >= PIN_LIMIT}
                className="flex min-h-12 w-full items-center gap-3 border-b py-2 text-left text-sm disabled:opacity-40"
                onClick={() => setPins(pinned ? visible.filter(k => k !== entry.key) : [...visible, entry.key])}>
                <Star size={17} className={pinned ? "shrink-0 fill-amber-400 text-amber-600" : "shrink-0 text-muted-foreground"} />
                <span className="min-w-0 flex-1 break-words">{itemName(entry)}</span>
                <span className="font-semibold">₹{productTilePrice(entry.product, entry.unit, defaultSellingUnit(entry.product)).toLocaleString("en-IN")}</span>
              </button>
            );
          })}
          {matches.length > limit && <button type="button" className="min-h-11 w-full text-sm font-bold" onClick={() => setLimit(limit+30)}>{t("billing.search.categoriesMore")}</button>}
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{t("billing.pins.error")}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={close} className="min-h-11 rounded-lg border px-5 text-sm">{t("billing.pins.cancel")}</button>
          <button type="button" className="min-h-11 rounded-lg bg-primary px-5 text-sm font-bold text-primary-foreground"
            onClick={() => { if (!onSave({ pins: visible, actions })) setError(true); }}>{t("billing.pins.save")}</button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
