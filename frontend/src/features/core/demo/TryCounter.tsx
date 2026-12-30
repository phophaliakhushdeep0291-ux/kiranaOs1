import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowRight,
  Check,
  Coffee,
  CupSoda,
  Plus,
  Minus,
  RotateCcw,
  Sandwich,
  Shirt,
  ShoppingBag,
  Utensils,
  Wifi,
  WifiOff,
} from "lucide-react";
import { computeChangeDue, suggestCashTenders } from "../billing/pages/billing-calculations";
import {
  billTotal,
  inventory,
  ledger,
  newCounter,
  updateCounter,
  type Action,
  type Trade,
} from "./sample-counter";
import { trialCopy } from "./trial-copy";
import "./try-counter.css";

const icons = { clothing: [Shirt, Shirt, ShoppingBag, Shirt], cafe: [Coffee, CupSoda, Sandwich, Utensils] };
const money = (n: number) => "₹" + n.toLocaleString("en-IN");
const number = (n: number) => "#" + String(n).padStart(3, "0");

function Trial() {
  const [lang, setLang] = useState<"hi" | "en">(
    new URLSearchParams(location.search).get("lang") === "hi" ? "hi" : "en",
  );
  const t = (key: keyof typeof trialCopy) => trialCopy[key][lang];
  const [trade, setTrade] = useState<Trade>("clothing");
  const [shops, setShops] = useState(() => ({ clothing: newCounter("clothing"), cafe: newCounter("cafe") }));
  const [cash, setCash] = useState<number | null>(null);
  const s = shops[trade],
    items = inventory[trade],
    last = s.sales.at(-1);
  const due = billTotal(s),
    tender = cash ?? due,
    totals = ledger(s);
  const send = (action: Action) => {
    setShops((prev) => ({ ...prev, [trade]: updateCounter(prev[trade], action) }));
    if (action.type === "edit" || action.type === "save" || action.type === "reset") setCash(null);
  };
  const product = (i: number) => [items[i][lang], items[i].size].filter(Boolean).join(" · ");
  const bills = (n: number) => n + (n === 1 ? t("bill") : t("bills"));
  const prompt = !s.online
    ? totals.queued
      ? t("reconnectHint")
      : t("offlineHint")
    : s.retried
      ? t("retryResult")
      : last
        ? t("retryHint")
        : t("introHint");
  return (
    <div lang={lang} className="trial">
      <header>
        <div className="brand">
          <span className="mark">A</span>
          {t("artha")} <small>{t("practiceCounter")}</small>
        </div>
        <nav>
          <button onClick={() => setLang(lang === "hi" ? "en" : "hi")}>{t("switchLanguage")}</button>
          <a href="./login">
            {t("signIn")} <ArrowRight size={16} />
          </a>
        </nav>
      </header>
      <main>
        <div className="heading">
          <div>
            <h1>{t("headline")}</h1>
            <p>{t("disclaimer")}</p>
          </div>
          <div className="tabs">
            {(["clothing", "cafe"] as const).map((key) => (
              <button
                key={key}
                aria-pressed={trade === key}
                onClick={() => {
                  setTrade(key);
                  setCash(null);
                }}
              >
                {key === "clothing" ? <Shirt size={17} /> : <Coffee size={17} />}
                {key === "clothing" ? t("clothing") : t("cafe")}
              </button>
            ))}
          </div>
        </div>
        <section className={"network " + (s.online ? "" : "offline")}>
          <div className="connection">
            {s.online ? <Wifi size={20} /> : <WifiOff size={20} />}
            {s.online ? t("onlineSimulation") : t("offlineSimulation")}
          </div>
          <span role="status">{prompt}</span>
          <button onClick={() => send({ type: "connection" })}>
            {s.online ? t("goOffline") : t("reconnect")}
          </button>
        </section>
        <div className="workspace">
          <section className="products">
            <div className="row">
              <h2>{trade === "clothing" ? t("blueCityApparel") : t("clockTowerCafe")}</h2>
              <button className="quiet" onClick={() => send({ type: "reset" })}>
                <RotateCcw size={15} />
                {t("resetShop")}
              </button>
            </div>
            <div className="grid">
              {items.map((p, i) => {
                const Icon = icons[trade][i];
                return (
                  <button
                    key={i}
                    className={"tile tone" + i}
                    disabled={s.stock[i] <= s.cart[i]}
                    aria-label={t("add") + product(i) + " " + money(p.price)}
                    onClick={() => send({ type: "edit", index: i, delta: 1 })}
                  >
                    <span className="art">
                      <Icon strokeWidth={1.5} size={39} />
                      {p.size && <b>{p.size}</b>}
                    </span>
                    <span className="name">{p[lang]}</span>
                    <span className="stock">
                      {!s.stock[i]
                        ? t("soldOut")
                        : s.cart[i] === s.stock[i]
                          ? t("allInBill")
                          : t("inStock") + s.stock[i]}
                    </span>
                    <span className="row">
                      <strong>{money(p.price)}</strong>
                      <Plus size={20} />
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
          <section className="receipt">
            <div className="row">
              <h2>{t("sampleBill")}</h2>
              <span>{number(!due && last ? last.id : s.sales.length + 1)}</span>
            </div>
            <div className="lines">
              {!due &&
                (last ? (
                  <div className="saved" role="status">
                    <Check size={24} />
                    <strong>
                      {t("saved")}
                      {number(last.id)}
                    </strong>
                    {last.lines.map(
                      (q, i) =>
                        q > 0 && (
                          <span key={i}>
                            {q} × {product(i)}
                          </span>
                        ),
                    )}
                    <span>
                      {t("cash")} {money(last.tender)} · {t("change")} {money(last.change)}
                    </span>
                  </div>
                ) : (
                  <div className="empty">
                    <ShoppingBag size={28} />
                    {t("emptyHint")}
                  </div>
                ))}
              {s.cart.map(
                (q, i) =>
                  q > 0 && (
                    <div className="line" key={i}>
                      <div className="row">
                        <strong>{product(i)}</strong>
                        <strong>{money(q * items[i].price)}</strong>
                      </div>
                      <div className="row">
                        <span>
                          {money(items[i].price)} × {q}
                        </span>
                        <div className="step">
                          <button
                            aria-label={t("decrease") + product(i)}
                            onClick={() => send({ type: "edit", index: i, delta: -1 })}
                          >
                            <Minus size={16} />
                          </button>
                          <b>{q}</b>
                          <button
                            aria-label={t("increase") + product(i)}
                            disabled={q === s.stock[i]}
                            onClick={() => send({ type: "edit", index: i, delta: 1 })}
                          >
                            <Plus size={16} />
                          </button>
                        </div>
                      </div>
                    </div>
                  ),
              )}
            </div>
            <div className="row total" aria-live="polite">
              <b>{t("total")}</b>
              <strong>{money(!due && last ? last.total : due)}</strong>
            </div>
            {due > 0 && (
              <>
                <div className="row">
                  <span>{t("cashReceived")}</span>
                  <span>
                    {t("change")} {money(computeChangeDue(tender, due))}
                  </span>
                </div>
                <div className="cash">
                  {suggestCashTenders(due, 3).map((n) => (
                    <button key={n} aria-pressed={n === tender} onClick={() => setCash(n)}>
                      {money(n)}
                    </button>
                  ))}
                </div>
              </>
            )}
            {!due && last ? (
              <p>{t("nextBillHint")}</p>
            ) : (
              <button className="save" disabled={!due} onClick={() => send({ type: "save", tender })}>
                {t("saveSampleSale")}
                <ArrowRight size={17} />
              </button>
            )}
          </section>
        </div>
        <section className="proof">
          <div className="row">
            <h2>{t("syncSimulation")}</h2>
            <button disabled={!last || !s.online} onClick={() => send({ type: "retry" })}>
              <RotateCcw size={15} />
              {t("retryUpload")}
            </button>
          </div>
          <div className="counts" aria-live="polite">
            {[
              [t("onCounter"), totals.local, s.sales.length],
              [t("pending"), totals.pending, totals.queued],
              [t("onServer"), totals.server, s.received.size],
            ].map(([key, value, n]) => (
              <div key={key}>
                <span>{key}</span>
                <b>{money(Number(value))}</b>
                <span>{bills(Number(n))}</span>
              </div>
            ))}
          </div>
          {s.retried && <p className="confirmed">{t("noDuplicate")}</p>}
          {totals.queued > 0 && (
            <button className="sync-now" onClick={() => send({ type: "connection" })}>
              <Wifi size={16} />
              {t("reconnectAndSendBills")}
            </button>
          )}
          <p>{t("simulationNote")}</p>
        </section>
      </main>
    </div>
  );
}

createRoot(document.getElementById("counter")!).render(<Trial />);
