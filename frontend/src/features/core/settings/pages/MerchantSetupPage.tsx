import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import {
  BadgeCheck,
  ChevronRight,
  Circle,
  FileText,
  PackagePlus,
  Printer,
  ReceiptText,
  Settings,
  Store,
  Truck,
  UsersRound,
} from "lucide-react";
import { offlineDB } from "@/lib/offline/db";
import type { Product, Shop } from "@/types/api";
import { mergeProducts } from "@/features/core/products/queries";
import type { BusinessType } from "@/features/core/settings/business-type-store";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { SettingsShell } from "../SettingsShell";
import { Badge, Card, CardHead } from "../ui";
import { useAppLanguage } from "../i18n";
import { useSettingsPrefs } from "../use-settings-prefs";
import { SHOP_BOOTSTRAP_QUERY_KEY } from "../business-profile-bootstrap";
import { updateShopSetupStatus } from "../api";
import { useQueryClient } from "@tanstack/react-query";
import { OwnerPinModal } from "@/components/security/OwnerPinModal";
import {
  MERCHANT_SETUP_KEY,
  buildMerchantSetupProgress,
  countLiveRows,
  normaliseMerchantSetupState,
  type MerchantSetupFacts,
  type MerchantSetupState,
  type MerchantSetupStep,
  type MerchantSetupStepId,
} from "../merchant-setup-state";

const STEP_ICONS: Record<MerchantSetupStepId, typeof Store> = {
  "store-profile": Store,
  taxes: ReceiptText,
  billing: Settings,
  printer: Printer,
  products: PackagePlus,
  customers: UsersRound,
  suppliers: Truck,
  "first-bill": FileText,
};

const EMPTY_FACTS: MerchantSetupFacts = {
  storeProfileReady: false,
  productCount: 0,
  productsInStockCount: 0,
  customerCount: 0,
  supplierCount: 0,
  billCount: 0,
};

interface StarterCatalogRun {
  created: number;
  total: number;
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function isStoreProfileReady(shop?: Shop | null, prefs?: Record<string, unknown>) {
  const profile = (prefs?.storeProfile && typeof prefs.storeProfile === "object" ? prefs.storeProfile : {}) as Record<string, unknown>;
  const name = text(shop?.name) || text(profile.name) || text(profile.storeName);
  const phone = text(shop?.phone) || text(profile.phone) || text(profile.mobile) || text(profile.mobileNumber);
  const address = text(shop?.address) || text(shop?.city) || text(profile.address) || text(profile.city);
  return Boolean(name && phone && address);
}

/**
 * The saved profile wins over the device's cached type: the device store defaults to
 * "kirana" when nothing has been chosen yet, and offering a kirana catalog on the strength
 * of a default is how a chemist ends up deleting 560 grocery items.
 */
function businessTypeKeyOf(prefs?: Record<string, unknown>): string | undefined {
  const profile = (prefs?.storeProfile && typeof prefs.storeProfile === "object" ? prefs.storeProfile : {}) as Record<string, unknown>;
  return text(profile.businessTypeKey) || undefined;
}


async function loadFacts(shop?: Shop | null, prefs?: Record<string, unknown>): Promise<MerchantSetupFacts> {
  const [products, customers, suppliers, bills] = await Promise.all([
    offlineDB.getAll<Product>("products").catch(() => [] as Product[]),
    offlineDB.getAll("customers").catch(() => []),
    offlineDB.getAll("suppliers").catch(() => []),
    offlineDB.getAll("bills").catch(() => []),
  ]);
  // Counted the way the catalogue screen counts, so the two never disagree:
  // `mergeProducts` folds a server echo onto the device row it came from.
  const liveProducts = mergeProducts([], products, true).filter(
    (row) => (row as { deletedAt?: unknown }).deletedAt == null && (row as { deleted_at?: unknown }).deleted_at == null,
  );
  return {
    storeProfileReady: isStoreProfileReady(shop, prefs),
    productCount: countLiveRows(mergeProducts([], products, true)),
    // `stockBaseQty` is what the catalogue screen calls "Out of Stock" on, so the
    // checklist and the product list can never disagree about the same shelf.
    productsInStockCount: liveProducts.filter((row) => Number((row as { stockBaseQty?: unknown }).stockBaseQty ?? 0) > 0).length,
    customerCount: countLiveRows(customers),
    supplierCount: countLiveRows(suppliers),
    billCount: countLiveRows(bills),
    businessTypeKey: businessTypeKeyOf(prefs),
  };
}

function ReadyPill({ step }: { step: MerchantSetupStep }) {
  const { t } = useAppLanguage();
  if (step.complete) return <Badge tone={step.skipped ? "gray" : "green"}>{step.skipped ? t("settings.setup.skippedPill") : t("settings.setup.readyPill")}</Badge>;
  return <Badge tone={step.required ? "amber" : "gray"}>{step.required ? t("settings.setup.neededPill") : t("settings.setup.optionalPill")}</Badge>;
}

export default function MerchantSetupPage() {
  const [, navigate] = useLocation();
  const { t } = useAppLanguage();
  const { prefs, shop, hydrated } = useSettingsPrefs();
  const queryClient = useQueryClient();
  const [facts, setFacts] = useState<MerchantSetupFacts>(EMPTY_FACTS);
  const [state, setState] = useState<MerchantSetupState>(() => normaliseMerchantSetupState(null));
  const [loading, setLoading] = useState(true);
  const [starterCatalogRun, setStarterCatalogRun] = useState<StarterCatalogRun | null>(null);
  const [starterCatalogPinOpen, setStarterCatalogPinOpen] = useState(false);
  const starterCatalogAbort = useRef<AbortController | null>(null);
  const { toast } = useToast();

  const refresh = useCallback(async () => {
    setLoading(true);
    const [savedState, nextFacts] = await Promise.all([
      offlineDB.getSetting<MerchantSetupState>(MERCHANT_SETUP_KEY).catch(() => null),
      loadFacts(shop, prefs as Record<string, unknown>).catch(() => EMPTY_FACTS),
    ]);
    setState(normaliseMerchantSetupState(savedState));
    setFacts(nextFacts);
    setLoading(false);
  }, [prefs, shop]);

  /**
   * Land on the catalogue button, not the top of the checklist.
   *
   * The empty Products screen sends a shop here to load the ready-made list, and
   * that row sits well below the fold behind seven other setup steps — arriving at
   * the top of the page is arriving nowhere. Waits a frame so the checklist has
   * rendered, and does nothing at all when the row is not on screen (a shop that
   * already has products does not see it).
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!new URLSearchParams(window.location.search).get("focus")) return;
    // The checklist renders after its facts load, so poll briefly rather than
    // guessing a delay; give up quietly if the row never appears.
    let tries = 0;
    const timer = window.setInterval(() => {
      const target = document.querySelector('[data-testid="starter-catalog-start"]');
      if (target) {
        // scrollIntoView does not get there: the checklist card between the button
        // and the shell's scroller is overflow-hidden, so the request stops at it.
        // Walk up to whatever actually scrolls and move that instead.
        let scroller: HTMLElement | null = target.parentElement;
        while (scroller && scroller.scrollHeight <= scroller.clientHeight + 2) {
          scroller = scroller.parentElement;
        }
        if (scroller) {
          const delta = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          scroller.scrollTo({ top: scroller.scrollTop + delta - scroller.clientHeight / 3, behavior: "smooth" });
        }
        window.clearInterval(timer);
        return;
      }
      if ((tries += 1) > 20) window.clearInterval(timer);
    }, 150);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    void refresh();
  }, [hydrated, refresh]);

  useEffect(() => {
    const onLocalChange = () => void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("kirana:local-data-changed", onLocalChange);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("kirana:local-data-changed", onLocalChange);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const progress = useMemo(() => buildMerchantSetupProgress(facts, state, t), [facts, state, t]);

  useEffect(() => {
    if (!progress.requiredComplete) return;
    void updateShopSetupStatus("complete")
      .then((bootstrap) => queryClient.setQueryData(SHOP_BOOTSTRAP_QUERY_KEY, bootstrap))
      .catch(() => undefined);
  }, [progress.requiredComplete, queryClient]);

  const saveState = useCallback(async (updater: (current: MerchantSetupState) => MerchantSetupState) => {
    const next = updater(state);
    setState(next);
    await offlineDB.setSetting(MERCHANT_SETUP_KEY, next);
  }, [state]);

  const openStep = useCallback(async (step: MerchantSetupStep) => {
    await saveState((current) => ({ ...current, lastStepId: step.id, updatedAt: new Date().toISOString() }));
    navigate(step.href);
  }, [navigate, saveState]);

  const confirmStep = useCallback(async (id: MerchantSetupStepId) => {
    await saveState((current) => ({
      ...current,
      confirmed: { ...current.confirmed, [id]: true },
      skipped: { ...current.skipped, [id]: false },
      lastStepId: id,
      updatedAt: new Date().toISOString(),
    }));
  }, [saveState]);

  const skipStep = useCallback(async (id: MerchantSetupStepId) => {
    await saveState((current) => ({
      ...current,
      skipped: { ...current.skipped, [id]: true },
      lastStepId: id,
      updatedAt: new Date().toISOString(),
    }));
  }, [saveState]);

  const continueStep = progress.nextStep;

  const cancelStarterCatalog = useCallback(() => {
    starterCatalogAbort.current?.abort();
  }, []);

  const runStarterCatalog = useCallback(async (ownerPin: string, reason: string) => {
    if (starterCatalogRun) return;
    setStarterCatalogPinOpen(false);
    const controller = new AbortController();
    starterCatalogAbort.current = controller;
    setStarterCatalogRun({ created: 0, total: 0 });
    try {
      // Dynamic: the catalog rows are fetched when the shop asks for them, never at startup.
      const { loadStarterCatalogForBusinessType } = await import("@/features/core/products/starter-catalog/load-starter-catalog");
      const businessType = facts.businessTypeKey as BusinessType | undefined;
      if (!businessType) throw new Error(t("setup.starterCatalog.chooseTrade"));
      const result = await loadStarterCatalogForBusinessType(businessType, {
        signal: controller.signal,
        ownerPin,
        ownerPinReason: reason || "Approved built-in starter catalog",
        onProgress: ({ created, total }) => setStarterCatalogRun({ created, total }),
      });
      await refresh();
      if (result.cancelled) {
        toast({
          title: t("setup.starterCatalog.stopped", { count: result.created }),
          description: t("setup.starterCatalog.cancelled"),
        });
        return;
      }
      toast({
        title: result.created > 0
          ? t("setup.starterCatalog.added", { count: result.created })
          : t("setup.starterCatalog.nothingToAdd"),
        description: result.created > 0
          ? t("setup.starterCatalog.reviewHint")
          : t("setup.starterCatalog.alreadyComplete"),
      });
      // Land him where the deleting happens, filtered, rather than on a list of 560.
      navigate("/products?starter=1");
    } catch (error) {
      toast({
        title: t("setup.starterCatalog.failed"),
        description: error instanceof Error ? error.message : t("setup.tryAgain"),
        variant: "destructive",
      });
    } finally {
      starterCatalogAbort.current = null;
      setStarterCatalogRun(null);
    }
  }, [facts.businessTypeKey, navigate, refresh, starterCatalogRun, toast]);

  return (
    <SettingsShell>
      <Card className="border-[var(--brand-border)] bg-white">
        <div className="grid gap-4 px-5 py-5 lg:grid-cols-[1fr_260px]">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={progress.requiredComplete ? "green" : "blue"}>
                <BadgeCheck size={12} /> {progress.requiredComplete ? t("setup.readyToBill") : t("setup.inProgress")}
              </Badge>
              <span className="text-[12px] font-semibold text-ink-muted">
                {t("setup.checksComplete", { done: progress.completedCount, total: progress.totalCount })}
              </span>
            </div>
            <h2 className="mt-3 font-display text-[24px] font-black tracking-tight text-[#071735]">{t("setup.title")}</h2>
            <p className="mt-1 max-w-[720px] text-[13px] leading-6 text-[#52627e]">
              {t("setup.intro")}
            </p>
            <div className="mt-4 h-2 overflow-hidden rounded-full bg-[#eef2f8]">
              <div
                className="h-full rounded-full bg-[var(--brand)] transition-all duration-300"
                style={{ width: `${progress.percent}%` }}
              />
            </div>
          </div>
          <div className="flex min-w-0 flex-col justify-between rounded-[12px] border border-[#e7edf7] bg-[#f8fbff] p-4">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wide text-ink-muted">{t("setup.nextBestAction")}</p>
              <p className="mt-1 text-[15px] font-black text-[var(--brand-ink)]">{continueStep?.title ?? t("setup.allDoneTitle")}</p>
              <p className="mt-1 text-[12px] text-ink-muted">{continueStep?.detail ?? t("setup.allDoneDetail")}</p>
            </div>
            <Button
              className="mt-4 w-full rounded-[9px] bg-[var(--brand)] text-white hover:bg-[var(--brand-strong)]"
              onClick={() => continueStep ? void openStep(continueStep) : navigate("/billing")}
            >
              {t("setup.continue")} <ChevronRight size={16} />
            </Button>
          </div>
        </div>
      </Card>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_300px]">
        <Card>
          <CardHead title={t("settings.setup.checklistTitle")} sub={loading ? t("settings.setup.checkingLocal") : t("settings.setup.beforeCashier")} />
          <div className="divide-y divide-[#eef2f8] px-4 pb-4">
            {progress.steps.map((step) => {
              const Icon = STEP_ICONS[step.id];
              return (
                <div key={step.id} className="grid gap-3 py-4 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
                  <div className="flex min-w-0 gap-3">
                    <span
                      className={cn(
                        "grid h-10 w-10 shrink-0 place-items-center rounded-[10px]",
                        step.complete ? "bg-[#e6f7ee] text-[var(--success-ink)]" : step.required ? "bg-[#fff7e8] text-warning-ink" : "bg-[var(--brand-soft)] text-[var(--brand)]",
                      )}
                    >
                      {step.complete ? <BadgeCheck size={18} /> : <Icon size={18} />}
                    </span>
                    <div className="min-w-0">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <h3 className="font-display text-[15px] font-black text-[var(--brand-ink)]">{step.title}</h3>
                        <ReadyPill step={step} />
                      </div>
                      <p className="mt-1 text-[12px] leading-5 text-ink-muted">{step.description}</p>
                      <p className="mt-1 text-[12px] font-bold text-[#344668]">{step.detail}</p>
                      {step.quickAction && (
                        <div className="mt-3 rounded-[10px] border border-[#d9e7fb] bg-[#f4f9ff] p-3" data-testid="starter-catalog-action">
                          {starterCatalogRun ? (
                            <>
                              <p className="text-[12px] font-bold text-[var(--brand-ink)]" data-testid="starter-catalog-progress">
                                {starterCatalogRun.total > 0
                                  ? t("setup.starterCatalog.progress", { created: starterCatalogRun.created, total: starterCatalogRun.total })
                                  : t("setup.starterCatalog.preparing")}
                              </p>
                              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#e2ecf9]">
                                <div
                                  className="h-full rounded-full bg-[var(--brand)] transition-all duration-200"
                                  style={{ width: `${starterCatalogRun.total > 0 ? Math.round((starterCatalogRun.created / starterCatalogRun.total) * 100) : 0}%` }}
                                />
                              </div>
                              <Button
                                variant="outline"
                                className="mt-3 rounded-[8px]"
                                data-testid="starter-catalog-cancel"
                                onClick={cancelStarterCatalog}
                              >
                                {t("setup.starterCatalog.stop")}
                              </Button>
                              <p className="mt-2 text-[11px] text-ink-muted">{t("setup.starterCatalog.keptNote")}</p>
                            </>
                          ) : (
                            <>
                              <p className="text-[12px] font-bold text-[var(--brand-ink)]">{step.quickAction.label}</p>
                              <p className="mt-0.5 text-[11px] text-ink-muted">{step.quickAction.hint}</p>
                              <Button
                                className="mt-2 rounded-[8px] bg-[var(--brand)] text-white hover:bg-[var(--brand-strong)]"
                                data-testid="starter-catalog-start"
                                onClick={() => setStarterCatalogPinOpen(true)}
                              >
                                <PackagePlus size={14} className="mr-1" /> {step.quickAction.label}
                              </Button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-wrap gap-2 md:justify-end">
                    {step.confirmable && !step.complete && (
                      <Button variant="outline" className="rounded-[8px]" onClick={() => void confirmStep(step.id)}>
                        {t("setup.markReady")}
                      </Button>
                    )}
                    {step.skippable && !step.complete && (
                      <Button variant="outline" className="rounded-[8px]" onClick={() => void skipStep(step.id)}>
                        {t("setup.notNeeded")}
                      </Button>
                    )}
                    <Button className="rounded-[8px] bg-[var(--brand)] text-white hover:bg-[var(--brand-strong)]" onClick={() => void openStep(step)}>
                      {step.actionLabel}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>

        <div className="space-y-4">
          <Card>
            <CardHead title={t("settings.setup.readinessTitle")} sub={t("settings.setup.realCounts")} />
            <div className="space-y-3 px-5 pb-5">
              {([
                ["settings.setup.count.products", facts.productCount],
                ["settings.setup.count.customers", facts.customerCount],
                ["settings.setup.count.suppliers", facts.supplierCount],
                ["settings.setup.count.bills", facts.billCount],
              ] as const).map(([labelKey, value]) => (
                <div key={labelKey} className="flex items-center justify-between rounded-[10px] border border-[#eef2f8] px-3 py-2">
                  <span className="text-[12px] font-semibold text-ink-muted">{t(labelKey)}</span>
                  <span className="font-display text-[18px] font-black text-[var(--brand-ink)]">{value}</span>
                </div>
              ))}
            </div>
          </Card>

          <Card>
            <CardHead title={t("settings.setup.guardrailsTitle")} sub={t("settings.setup.guardrailsSub")} />
            <div className="space-y-2 px-5 pb-5">
              {([
                "settings.setup.guardrail.billIdentity",
                "settings.setup.guardrail.productGaps",
                "settings.setup.guardrail.receiptBehavior",
                "settings.setup.guardrail.ownerReview",
              ] as const).map((itemKey) => (
                <div key={itemKey} className="flex gap-2 rounded-[10px] bg-[#f8fbff] px-3 py-2">
                  <Circle size={8} className="mt-1.5 shrink-0 fill-[var(--brand)] text-[var(--brand)]" />
                  <p className="text-[12px] leading-5 text-[#52627e]">{t(itemKey)}</p>
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>
      <OwnerPinModal
        open={starterCatalogPinOpen}
        title={t("settings.setup.approveCatalog")}
        description={t("settings.setup.approveCatalogHelp")}
        confirmLabel={t("settings.setup.approveAndLoad")}
        loading={Boolean(starterCatalogRun)}
        onCancel={() => { if (!starterCatalogRun) setStarterCatalogPinOpen(false); }}
        onConfirm={({ ownerPin, reason }) => void runStarterCatalog(ownerPin, reason)}
      />
    </SettingsShell>
  );
}
