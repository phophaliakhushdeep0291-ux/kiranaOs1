import { useDeferredValue, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { billNumberLabel, billNumberShort } from "@/features/core/billing/bill-number";
import { BillInputBillType, BillPaymentMode, getListBillsQueryKey, useConfirmBill, useListCustomers, type Bill, type Customer, type Product, type ProductSellingUnit } from "@/lib/api/client";
import { useListProducts } from "@/features/core/products/queries";
import { bindProductBarcodeLocalFirst } from "@/features/core/products/local-actions";
import type { KnownProductDetails } from "@/features/core/products/product-knowledge";
import { OwnerPinModal } from "@/components/security/OwnerPinModal";
import { Button } from "@/components/ui/button";
import { createProductLocalFirst } from "@/features/core/products/local-actions";
import { formToInput, productToForm } from "@/features/core/products/pages/product-form-state";
import { counterKey, resolvePins, useCounterPrefs } from "./counter-favourites";
import { useAuth } from "@/features/core/auth/useAuth";
import { useToast } from "@/hooks/use-toast";
import { useOfflineStatus } from "@/features/core/sync";
import { useFeature } from "@/features/core/subscription";
import { usePermission } from "@/features/core/staff/permissions";
import { useDebounce } from "@/hooks/use-debounce";
import { offlineDB } from "@/lib/offline/db";
import { readInstantCache } from "@/lib/offline/instant-cache";
import { syncedReceiptIdentity } from "./saved-receipt";
import { ConfirmDialog } from "@/components/shared/ConfirmDialog";
import { BillingSearch } from "./components/BillingSearch";
import { BillingAssistantStrip } from "./components/BillingAssistantStrip";
import { BillingSummary } from "./components/BillingSummary";
import { OpenBillsBar, type OpenBillChip } from "./components/OpenBillsBar";
import { BillingOrderQrButton } from "@/features/core/customer-order/BillingOrderQrButton";
import { BILLING_DRAFT_KEY, formatHeldBillAge, HELD_BILLS_KEY, isHeldBillStale, newBillId, pruneExpiredHeldBills } from "./open-bills";
import { GuestSplit } from "./components/GuestSplit";
import { canSplitGuestBill, splitGuestBill } from "./guest-bill";
import { canDetachGuest, firstSettleWarning, type SettleWarning } from "../settle-checks";
import { recoverAssistantBillingDraft, type StagedBillLine } from "../assistant-staging";
import { mergeAssistantCart } from "../assistant-cart";
import { shouldWaitForBillingCatalogue } from "../catalogue-readiness";
import { commitBillingWorkspace, prepareNewBillWorkspace, prepareResumeBillWorkspace } from "./billing-workspace";
import { updateCustomerOrder } from "@/features/core/orders/api";
import { BillingVoicePanel } from "./components/BillingVoicePanel";
import { applyRoundOff, billNeedsCustomer, billingDiscountApprovalSummary, billingSensitiveApprovalFingerprint, creditLimitBreach, calculateCartSubtotal, calculateLineDiscountTotal, cartItemGross, cartItemLineDiscount, cartItemUnitRate, clampAmount, LARGE_DISCOUNT_MIN_AMOUNT, LARGE_DISCOUNT_MIN_PERCENT, lineNeedsOwnerApproval, normalizeSearchText, productMatchRank, productSearchText, roundMoney, roundQuantity } from "./billing-calculations";
import { parseQuantityQuery } from "./billing-quantity-input";
import { resolveLinePrice } from "@/features/core/pricing/resolve-line-price";
import { sellingUnitCostPrice, sellingUnitMaxPrice } from "@/features/core/products/pages/product-pricing";
import { useShopPricingRules } from "@/features/core/pricing/pricing-rules-cache";
import { writeBillingReceiptErrorWindow, writeBillingReceiptPendingWindow, writeBillingReceiptWindow } from "./billing-print";
import { shareBillOnWhatsapp, derivePaymentModeLabel, type BillShareInput } from "@/features/core/bills/share";
import { deliverBillWhatsapp } from "@/features/core/bills/whatsapp-delivery";
import { getPrinterConfigSync, loadPrinterConfig } from "@/features/core/settings/printer-config";
import { getTaxConfigSync, loadTaxConfig } from "@/features/core/settings/tax-config";
import { isActionProtected, loadSecurityPolicy } from "@/features/core/settings/security-policy";
import { assertOwnerPinBeforeLocalChange } from "@/features/core/settings/owner-pin-check";
import { defaultPaymentMode, hasExplicitDefaultPayment, keyboardShortcutsEnabled, playCounterBeep } from "@/features/core/settings/app-preferences";
import { computeGstBreakdown } from "@/lib/gst";
import { gstStateCode } from "@/lib/gstin";
import { cartStockWarnings } from "./cart-stock-warnings";
import { parseBillingVoiceCommand } from "./billing-voice-parser";
import type { SellableBatch } from "@/features/core/inventory/inventory-lots-api";
import { billingSlotsFor, prepareBillingItems } from "@/features/core/billing/billing-slots";
import { recoverQueuedBillingDraft, type QueuedProductMerger } from "@/features/core/billing/pending-cart-additions";
import { recoverSpecialistBill } from "@/features/core/billing/specialist-handoff";
import { useBusinessTypeKey } from "@/features/core/settings/business-type-store";
import { activeSellingUnits, defaultSellingUnit, mergeCartProduct, type CartProductOptions } from "../cart-product";
import { productConfiguratorFor, type ProductConfigurator } from "@/features/core/billing/product-configurators";
import { SPLIT_PAYMENT, addonUnitPrice, cartItemKey, type AppliedOffer, type BillingDraft, type BillingSensitiveAction, type BillTypeSelection, type CartItem, type HeldBill, type LinePricingMeta, type PaymentSelection, type PrintableBill, type VoiceNewProductLine, type VoiceParsedDraft } from "./billing-types";
import { createRetailPaymentQr, getRetailPaymentReadiness, verifyRetailPayment, type RetailQrCheckout } from "../retail-payment";
import { RetailDynamicQrDialog } from "./components/RetailDynamicQrDialog";
import { CardTerminalDialog } from "./components/CardTerminalDialog";
import { getCardTerminalReadiness, newCardTerminalRequestId, startCardTerminalCharge, type CardTerminalCharge, type CardTerminalStatus } from "@/features/core/billing/card-terminal";
import { getActiveLocationId } from "@/features/core/stores/location-context";
import { getLoyaltyAccount, getLoyaltyProgram } from "@/features/core/loyalty/api";
import { lookupGiftCard } from "@/features/core/gift-cards/api";
import { backendTranscriptionErrorMessage, startBackendTranscription, type BackendTranscriptionSession } from "@/features/core/voice/backend-transcription";
import { isScaleBillingUnit, readScaleViaHardwareBridge, scaleReadingToBillingQuantity, showCustomerDisplayViaHardwareBridge, type HardwareCustomerDisplayState } from "@/features/core/hardware/local-hardware-bridge";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { canonicalCategory, translateCategory } from "@/features/core/settings/business-types";
import type { SpeechRecognitionLike } from "@/features/core/voice/voice-types";
import { createOneShotRecognition, getSpeechRecognitionConstructor, speechRecognitionLocale } from "@/features/core/voice/voice-recognition";
import { Loader2 } from "lucide-react";
import { UNAFFECTED_BY_LOCAL_DATA } from "@/lib/api/query-meta";
import {
  ACTIVITY_EVENTS,
  matchSearchSuggestions,
  preferredFilterFor,
  suggestNextProducts,
  trackEvent,
  trendingProductIds,
  usePersonalization,
} from "@/lib/activity";

const RECENT_PRODUCTS_KEY = "kirana-os:billing-recent-products:v1";
const BILL_SUMMARY_WIDTH_KEY = "kirana-os:bill-summary-width:v1";
const MIN_SUMMARY_WIDTH = 320;
const MAX_SUMMARY_WIDTH = 600;
const MAX_RECENT_PRODUCTS = 18;

function readBillSummaryWidth() {
  try {
    const raw = Number(localStorage.getItem(BILL_SUMMARY_WIDTH_KEY));
    return Number.isFinite(raw) && raw >= MIN_SUMMARY_WIDTH ? Math.min(raw, MAX_SUMMARY_WIDTH) : 376;
  } catch {
    return 376;
  }
}

function clampBillSummaryWidth(value: number) {
  const max = typeof window === "undefined" ? MAX_SUMMARY_WIDTH : Math.min(MAX_SUMMARY_WIDTH, Math.max(MIN_SUMMARY_WIDTH, Math.floor(window.innerWidth * 0.58)));
  return Math.min(Math.max(value, MIN_SUMMARY_WIDTH), max);
}

function productBelongsToActiveLocation(product: Product) {
  const activeLocationId = getActiveLocationId();
  if (!activeLocationId) return true;
  const productLocationId = (product as Product & { inventoryLocationId?: string; locationId?: string }).inventoryLocationId
    ?? (product as Product & { inventoryLocationId?: string; locationId?: string }).locationId;
  return !productLocationId || productLocationId === activeLocationId;
}

let billingDraftCache: BillingDraft = {};

function readBillingDraft(): BillingDraft {
  return billingDraftCache;
}

async function loadBillingDraft(products: Map<string, Product>, mergeProduct: QueuedProductMerger, shouldRecover: () => boolean) {
  // A register entry's bill goes first: it parks whatever is open and becomes
  // the draft, so the two queues below add to the right cart. It reports a
  // request it could not honour instead of throwing — a throw here is the retry
  // screen, and a request that fails the same way every time would keep the
  // till on that screen for good.
  const handoff = await recoverSpecialistBill(products, mergeProduct, shouldRecover);
  const assistant = await recoverAssistantBillingDraft(BILLING_DRAFT_KEY, products, shouldRecover);
  if (!assistant || !shouldRecover()) return null;
  const pending = await recoverQueuedBillingDraft(BILLING_DRAFT_KEY, products, mergeProduct, shouldRecover);
  if (!pending || !shouldRecover()) return null;
  billingDraftCache = pending.draft;
  return { ...assistant, draft: pending.draft, added: assistant.added + pending.added, missing: pending.missing, remaining: assistant.remaining + pending.remaining, handoff };
}

function writeBillingDraft(draft: BillingDraft) {
  billingDraftCache = draft;
  void offlineDB.setSetting(BILLING_DRAFT_KEY, draft).catch(() => undefined);
}

function clearBillingDraft() {
  billingDraftCache = {};
  void offlineDB.delete("settings", BILLING_DRAFT_KEY).catch(() => undefined);
}

function normalizeUpiReference(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[^A-Za-z0-9-]/g, "").slice(0, 35);
}

async function loadSettingList<T>(key: string, fallback: T[]): Promise<T[]> {
  return (await offlineDB.getSetting<T[]>(key).catch(() => null)) ?? fallback;
}

function saveSettingList<T>(key: string, rows: T[]) {
  void offlineDB.setSetting(key, rows).catch(() => undefined);
}

/**
 * How long a billing lock may be held before a fresh tap is allowed through.
 *
 * Long enough that a real commit — local write, queue, and a slow network round
 * trip behind it — is never interrupted. Short enough that a lock which never
 * came off costs the counter one pause rather than the rest of the day.
 */
const STALE_BILLING_LOCK_MS = 15_000;

export default function Billing() {
  const { t, language } = useAppLanguage();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { shop, user } = useAuth();
  const businessType = useBusinessTypeKey();
  // The register entry this bill was started from, when it was. Kept on the
  // draft so a second "Create bill" on the same entry reopens this bill rather
  // than starting another.
  const [handoffSource, setHandoffSource] = useState<string | undefined>(() => readBillingDraft().handoffSource);
  const [location, setLocation] = useLocation();
  const { isOnline } = useOfflineStatus();
  const newBillingFeature = useFeature("new_billing");
  const createBillPermission = usePermission("create_bill");
  const applyDiscountPermission = usePermission("apply_discount");

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const customerNameInputRef = useRef<HTMLInputElement | null>(null);
  const summaryResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const pendingAutoPrintRef = useRef<{ popup: Window; printable: PrintableBill } | null>(null);
  const pendingReceiptRef = useRef<PrintableBill | null>(null);
  // §13 "average billing time": the clock starts on the first line of a bill,
  // not on page load. A billing screen left open all morning between customers
  // would otherwise report a 3-hour average bill.
  const billingStartedAtRef = useRef<number | null>(null);

  const [search, setSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");
  // Values contributed by the active trade's billing slots, keyed by slot id. A
  // pharmacy puts the authorising prescription here and an electronics shop the
  // serials it chose; every other shop keeps an empty object and renders
  // nothing. Part of the draft, so a parked bill keeps its own.
  const [billingSlotValues, setBillingSlotValues] = useState<Record<string, unknown>>(() => readBillingDraft().billingSlotValues ?? {});
  const [cart, setCart] = useState<CartItem[]>(() => readBillingDraft().cart ?? []);
  const [pendingProductConfiguration, setPendingProductConfiguration] = useState<{
    product: Product;
    sellingUnit?: ProductSellingUnit;
    configurator: ProductConfigurator;
    data: unknown;
  } | null>(null);
  const [configuringProductId, setConfiguringProductId] = useState<string | null>(null);
  const [scaleReadingLineKey, setScaleReadingLineKey] = useState<string | null>(null);
  const [discount, setDiscount] = useState(() => readBillingDraft().discount ?? 0);
  const [discountReason, setDiscountReason] = useState(() => readBillingDraft().discountReason ?? "");
  const [appliedOffer, setAppliedOffer] = useState<AppliedOffer | null>(() => readBillingDraft().appliedOffer ?? null);
  // A resumed draft wins; otherwise open on the shop's default payment mode
  // (Settings → Advanced → Default payment).
  const [paymentMode, setPaymentMode] = useState<PaymentSelection>(() => readBillingDraft().paymentMode ?? defaultPaymentMode());
  const [billType, setBillType] = useState<BillTypeSelection>(() => readBillingDraft().billType ?? BillInputBillType.normal_sale);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>(() => readBillingDraft().selectedCustomerId ?? "walk_in");
  const [customerName, setCustomerName] = useState(() => readBillingDraft().customerName ?? "");
  const [customerMobile, setCustomerMobile] = useState(() => readBillingDraft().customerMobile ?? "");
  const [paidAmount, setPaidAmount] = useState<number | "">(() => readBillingDraft().paidAmount ?? "");
  const [splitCashAmount, setSplitCashAmount] = useState<number | "">(() => readBillingDraft().splitCashAmount ?? "");
  const [splitUpiAmount, setSplitUpiAmount] = useState<number | "">(() => readBillingDraft().splitUpiAmount ?? "");
  const [upiReference, setUpiReference] = useState(() => normalizeUpiReference(readBillingDraft().upiReference));
  const [allowAdvancePayment, setAllowAdvancePayment] = useState(() => readBillingDraft().allowAdvancePayment === true);
  const [recentProductIds, setRecentProductIds] = useState<string[]>([]);
  const [heldBills, setHeldBills] = useState<HeldBill[]>([]);
  const [activeBillId, setActiveBillId] = useState<string>(() => readBillingDraft().activeBillId ?? newBillId());
  const openBillTransitionLockRef = useRef(false);
  /** Same timing, for the lock that guards switching between open bills. */
  const openBillTransitionLockAtRef = useRef(0);
  const handleConfirmRef = useRef<typeof handleConfirm>(() => undefined);
  const billingCommitLockRef = useRef(false);
  /**
   * When the commit lock went on.
   *
   * The lock exists to swallow a double-tap in the same frame, and swallowing
   * is right for that. It is wrong for a lock that never came off: the confirm
   * button then does nothing, for ever, with no toast, no console line and no
   * way back except reloading — the till has silently stopped billing and the
   * counter cannot tell why. Timing the lock is what separates the two.
   */
  const billingCommitLockAtRef = useRef(0);
  const [openBillTransitionPending, setOpenBillTransitionPending] = useState(false);
  // If the workspace bill came from a customer QR order, its id — so finalizing marks that order
  // fulfilled + links the bill. Mirrored into a ref so the save-success callback reads it live.
  const [sourceOrderId, setSourceOrderId] = useState<string | undefined>(() => readBillingDraft().sourceOrderId);
  // Which table this bill is the tab for, when it is one. Billing does not need
  // to know what a table is — only that the tag survives being parked, switched
  // and restored, because the floor screen is what reads it back. Rebuilding the
  // bill field by field below dropped it on the first save, which put every
  // seated table back into the counter's open-bills strip.
  const [activeTableId, setActiveTableId] = useState<string | undefined>(() => readBillingDraft().tableId);
  const [sourceOrderFingerprint, setSourceOrderFingerprint] = useState<string | undefined>(() => readBillingDraft().sourceOrderFingerprint);
  const sourceOrderIdRef = useRef<string | undefined>(sourceOrderId);
  useEffect(() => { sourceOrderIdRef.current = sourceOrderId; }, [sourceOrderId]);
  const [lastBillNo, setLastBillNo] = useState<string | null>(null);
  const [lastPrintableBill, setLastPrintableBill] = useState<PrintableBill | null>(null);
  useEffect(() => {
    if (!lastPrintableBill?.billId) return;
    const savedId = lastPrintableBill.billId;
    const refreshReceipt = () => {
      const identity = syncedReceiptIdentity(savedId, readInstantCache<Bill[]>("bills", []));
      if (!identity) return;
      setLastBillNo(identity.billNo);
      setLastPrintableBill((current) => current?.billId === savedId
        && (current.billId !== identity.billId || current.billNo !== identity.billNo)
        ? { ...current, ...identity }
        : current);
    };
    window.addEventListener("kirana:local-data-changed", refreshReceipt);
    // Covers a sync that finished between saving and mounting this listener.
    refreshReceipt();
    return () => window.removeEventListener("kirana:local-data-changed", refreshReceipt);
  }, [lastPrintableBill?.billId]);

  const [summaryWidth, setSummaryWidth] = useState(() => readBillSummaryWidth());
  const [draftHydrated, setDraftHydrated] = useState(false);
  const [draftLoadError, setDraftLoadError] = useState(false);
  const [draftLoadAttempt, setDraftLoadAttempt] = useState(0);
  const [draftRestored, setDraftRestored] = useState(false);
  const [hardwareConfigVersion, setHardwareConfigVersion] = useState(0);
  const [sensitivePinOpen, setSensitivePinOpen] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [printConfirmOpen, setPrintConfirmOpen] = useState(false);
  const [pendingPrintBillType, setPendingPrintBillType] = useState<BillTypeSelection | null>(null);
  // A trade's own warning about this bill, and the bill type waiting behind it.
  const [settleWarning, setSettleWarning] = useState<{
    warning: SettleWarning;
    billType: BillTypeSelection | undefined;
    printDecision: boolean | undefined;
    approval: NonNullable<typeof sensitiveApproval> | undefined;
  } | null>(null);
  // What the cashier has already been asked about. Keyed on the bill AND its line
  // count, so a dish added after they said "settle anyway" asks again rather than
  // riding on the answer to a different question.
  const settleAckRef = useRef<{ billId: string; lines: number } | null>(null);
  const [mobileCheckoutOpen, setMobileCheckoutOpen] = useState(false);

  useEffect(() => {
    if (!mobileCheckoutOpen) return;
    document.body.setAttribute("data-app-mobile-task-open", "true");
    return () => document.body.removeAttribute("data-app-mobile-task-open");
  }, [mobileCheckoutOpen]);
  // Unlisted items the voice draft priced, held while the owner approves creating them.
  const [pendingNewProducts, setPendingNewProducts] = useState<VoiceNewProductLine[] | null>(null);
  const [sensitiveApproval, setSensitiveApproval] = useState<{ ownerPin: string; reason: string; actions: BillingSensitiveAction[]; fingerprint: string } | null>(null);
  const [sensitivePinCheck, setSensitivePinCheck] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const [pendingSensitiveBillType, setPendingSensitiveBillType] = useState<BillTypeSelection | null>(null);
  const [voiceCommand, setVoiceCommand] = useState("");
  const [voiceDraft, setVoiceDraft] = useState<VoiceParsedDraft | null>(null);
  // The command the local parser could not resolve, handed to the assistant.
  const [assistantCommand, setAssistantCommand] = useState<string | null>(null);
  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceMicMessage, setVoiceMicMessage] = useState(t("billing.page.micDefaultHint"));
  const [voiceVisible, setVoiceVisible] = useState(false);
  const [verifiedRetailPayment, setVerifiedRetailPayment] = useState<{ intentId: string; amountPaise: number; locationId: string } | null>(null);
  const [retailQrCheckout, setRetailQrCheckout] = useState<RetailQrCheckout | null>(null);
  const [customerDisplayFlash, setCustomerDisplayFlash] = useState<{ state: "paid"; totalPaise: number } | null>(null);
  const [cardTerminalCharge, setCardTerminalCharge] = useState<CardTerminalCharge | null>(null);
  const [approvedCardPayment, setApprovedCardPayment] = useState<{ intentId: string; amountPaise: number; locationId: string } | null>(null);
  const [cardTerminalLoading, setCardTerminalLoading] = useState(false);
  const cardTerminalAttemptRef = useRef<{ requestId: string; amountPaise: number; locationId: string | null } | null>(null);
  const [retailPaymentLoading, setRetailPaymentLoading] = useState(false);
  const [loyaltyPointsToRedeem, setLoyaltyPointsToRedeem] = useState(0);
  const [giftCardCode, setGiftCardCodeState] = useState("");
  const [giftCardBalance, setGiftCardBalance] = useState<number | null>(null);
  const [giftCardAmount, setGiftCardAmount] = useState(0);
  const [giftCardLoading, setGiftCardLoading] = useState(false);
  const [giftCardError, setGiftCardError] = useState<string | null>(null);
  const [localProductRows, setLocalProductRows] = useState<Product[]>([]);
  const voiceRecognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const voiceBackendRecordingRef = useRef<BackendTranscriptionSession | null>(null);
  const voiceRequestRef = useRef<AbortController | null>(null);
  const preferBackendVoiceRef = useRef(false);
  const customerDisplayRevisionRef = useRef(Date.now());

  useEffect(() => () => {
    voiceRequestRef.current?.abort();
    voiceRecognitionRef.current?.abort?.();
    voiceBackendRecordingRef.current?.cancel();
  }, []);

  const requestedBillType = useMemo<BillTypeSelection | null>(() => {
    const query = location.includes("?")
      ? location.slice(location.indexOf("?") + 1)
      : typeof window !== "undefined"
        ? window.location.search.replace(/^\?/, "")
        : "";
    const raw = (new URLSearchParams(query).get("billType") ?? new URLSearchParams(query).get("type") ?? "").toLowerCase();
    if (["estimate", "rough"].includes(raw)) return BillInputBillType.estimate;
    if (["normal_sale", "normal", "pakka", "paka"].includes(raw)) return BillInputBillType.normal_sale;
    return null;
  }, [location]);

  const debouncedSearch = useDebounce(search.trim(), 90);
  const deferredSearch = useDeferredValue(debouncedSearch);
  /**
   * The WHOLE catalogue, deliberately unpaged.
   *
   * This asked for `limit: 350`, and `filterCachedProducts` honours a limit by
   * slicing — so on a 560-item shop the till could only ever find 350 of them, and
   * which 350 was an accident of ordering: the server's order online, IndexedDB's
   * key order offline. A product past the cut did not rank low, it did not exist.
   * "Loose Toor Dal" sat at index 541 and returned "No results" at the counter
   * while it was in stock, on the shelf, and billable from its own product page.
   *
   * Everything a cashier can reach is derived from this one call — the search
   * index, the category chips, `productById` for the cart, and the scan resolver —
   * so the cap decided which products existed, and a barcode scan found nothing
   * with no sign the list had been cut.
   *
   * The starter catalogue is 560 items, so EVERY shop that takes the one-click
   * catalogue was over the line before it sold anything.
   *
   * 350 was also the lowest cap in the app — inventory, returns, pricing and the
   * stock dialogs all read 1000, and ProductsPage reads the catalogue unpaged. Any
   * number here is a cliff a growing shop eventually walks off, so billing takes
   * the whole catalogue like ProductsPage does. Nothing downstream wants a page:
   * `filteredProducts` already caps the GRID at 30 and `categories` at 14, and the
   * search index is a plain substring scan over strings that are already in memory
   * and in IndexedDB — the offline fallback (`localProductRows`) never had a limit
   * in the first place.
   */
  const products = useListProducts(undefined, {
    query: { staleTime: 2 * 60_000, placeholderData: (previousData: Product[] | undefined) => previousData ?? [] },
  });
  const customers = useListCustomers();
  // Smart Adaptive Pricing — the shop's owner-defined rules (cached, offline-safe).
  const { rules: shopPricingRules } = useShopPricingRules();
  const retailPaymentReadiness = useQuery({ queryKey: ["retail-payment-readiness"], queryFn: getRetailPaymentReadiness, staleTime: 5 * 60_000, retry: false, meta: UNAFFECTED_BY_LOCAL_DATA });
  const cardTerminalReadiness = useQuery({ queryKey: ["card-terminal-readiness"], queryFn: getCardTerminalReadiness, staleTime: 5 * 60_000, retry: false, meta: UNAFFECTED_BY_LOCAL_DATA });

  const typedCustomerName = customerName.trim();
  const typedCustomerMobile = customerMobile.replace(/\D/g, "").trim();
  const selectedCustomerBackendId = selectedCustomerId === "walk_in" ? "" : selectedCustomerId;
  const selectedCustomer = selectedCustomerBackendId ? customers.data?.find((customer: Customer) => customer.id === selectedCustomerBackendId) : undefined;
  const matchingMobileCustomer = typedCustomerMobile ? customers.data?.find((customer: Customer) => customer.mobile?.replace(/\D/g, "") === typedCustomerMobile) : undefined;
  const resolvedCustomerId = selectedCustomerBackendId || matchingMobileCustomer?.id || "";
  const resolvedCustomerName = selectedCustomer?.name || matchingMobileCustomer?.name || typedCustomerName;
  const resolvedCustomerMobile = selectedCustomer?.mobile || matchingMobileCustomer?.mobile || typedCustomerMobile;
  const resolvedCustomerRecord = selectedCustomer ?? matchingMobileCustomer;
  const resolvedBuyerGstin = resolvedCustomerRecord?.gstNumber ?? undefined;
  const resolvedBuyerStateCode = resolvedCustomerRecord?.stateCode ?? undefined;
  const resolvedBuyerAddress = resolvedCustomerRecord?.address ?? undefined;
  const hasCreditCustomerIdentity = Boolean(resolvedCustomerId || (typedCustomerName && typedCustomerMobile));
  // Half the trades never get loyalty on any plan — a pharmacy's growth tier is
  // advanced_inventory, full stop — and /loyalty/program is gated server-side by
  // the same entitlement. Asking regardless meant every billing screen in those
  // shops answered a question it already knew the answer to with a permanent 403,
  // several per load, burying the console errors that matter. `decideFeature`
  // reads the same plan feature list the server's requireFeatureAccess does, so
  // the two agree; the /loyalty route is already gated this way.
  const loyaltyFeature = useFeature("loyalty_program");
  const loyaltyProgram = useQuery({
    queryKey: ["loyalty-program"],
    queryFn: getLoyaltyProgram,
    enabled: isOnline && loyaltyFeature.allowed,
    staleTime: 5 * 60_000,
    retry: false,
    meta: UNAFFECTED_BY_LOCAL_DATA,
  });
  const loyaltyAccount = useQuery({
    queryKey: ["loyalty-account", resolvedCustomerId],
    queryFn: () => getLoyaltyAccount(resolvedCustomerId),
    enabled: isOnline && Boolean(resolvedCustomerId) && loyaltyProgram.data?.active === true,
    staleTime: 30_000,
    retry: false,
  });

  const subtotal = useMemo(() => calculateCartSubtotal(cart), [cart]);
  // The bill as the assistant should see it: names, quantities, rates. Context
  // only — it is what makes "make it three kilo" and "what is this bill" mean
  // something. Memoised so the strip is not re-asked on every cart keystroke.
  const assistantCartContext = useMemo(
    () => cart.map((item) => ({
      name: item.product.name,
      quantity: item.quantity,
      unit: item.unit,
      rate: cartItemUnitRate(item),
    })),
    [cart],
  );
  const lineDiscountTotal = useMemo(() => calculateLineDiscountTotal(cart), [cart]);
  // GST: one engine for UI, local record and server. Inclusive (kirana MRP
  // default) extracts tax from the entered prices without changing the payable;
  // exclusive adds it on top after reducing the taxable base by the discount.
  // Seller/buyer state decides CGST+SGST vs IGST. Omitting the jurisdiction made the
  // counter always show CGST+SGST, even when billing an out-of-state buyer — the printed
  // tax invoice already resolved this correctly, so the two disagreed. The engine treats a
  // missing code as intra-state, which is the right default for a walk-in sale.
  const sellerStateCode = gstStateCode(shop?.gstNumber);
  const buyerStateCode = (() => {
    const record = resolvedCustomerRecord as { stateCode?: string | null; gstNumber?: string | null } | undefined;
    const explicit = String(record?.stateCode ?? "").trim();
    return explicit || gstStateCode(record?.gstNumber);
  })();
  // An invoice discount reduces taxable value (CGST Act section 15(3)), so it
  // is capped against the entered line subtotal, not subtotal + GST. Loyalty is
  // another invoice discount and follows the same rule.
  const safeDiscount = Math.min(Math.max(Number(discount) || 0, 0), subtotal);
  const redemptionPaisePerPoint = Number(loyaltyProgram.data?.redemptionPaisePerPoint || 0);
  const loyaltyBalance = Number(loyaltyAccount.data?.account.pointsBalance || 0);
  const loyaltyMaxByBill = redemptionPaisePerPoint > 0
    ? Math.floor((Math.max(0, subtotal - safeDiscount) * 100) / redemptionPaisePerPoint)
    : 0;
  const loyaltyMaxPoints = Math.max(0, Math.min(loyaltyBalance, loyaltyMaxByBill));
  const effectiveLoyaltyPoints = Math.min(Math.max(0, Math.floor(loyaltyPointsToRedeem)), loyaltyMaxPoints);
  const loyaltyDiscount = roundMoney((effectiveLoyaltyPoints * redemptionPaisePerPoint) / 100);
  const totalDiscount = roundMoney(safeDiscount + loyaltyDiscount);
  // Keyed on the cart rather than recomputed per render: this page re-renders on
  // every keystroke in the search box, and nine of the eleven trades register no
  // slot at all — so all of this walking is thrown away almost every time.
  const { slotProducts, slotProductIds } = useMemo(() => {
    const products = cart.filter((item) => !item.isCustom).map((item) => item.product as unknown as Record<string, unknown>);
    return { slotProducts: products, slotProductIds: products.map((product) => String(product.id)) };
  }, [cart]);
  const activeBillingSlots = useMemo(
    () => billingSlotsFor({ productIds: slotProductIds, products: slotProducts, businessType, values: billingSlotValues }),
    [slotProductIds, slotProducts, businessType, billingSlotValues],
  );
  // The bill's lines as they will be SENT, which a slot may have rewritten — an
  // electronics shop splits "2 × handset" into one line per serial. GST is
  // rounded per line, so the payable shown here has to be worked out on those
  // lines and not on the cart's: on the cart's it comes out a paisa different
  // about half the time in exclusive mode, and the server refuses a payment
  // that does not equal its own total. With no slot rewriting anything this is
  // the cart, line for line.
  const gstLines = useMemo(
    () => prepareBillingItems(
      activeBillingSlots,
      billingSlotValues,
      cart.map((item) => ({
        productId: item.isCustom ? undefined : item.product.id,
        price: cartItemUnitRate(item),
        quantity: item.quantity,
        gstRate: item.product.gstRate ?? 0,
        lineDiscount: cartItemLineDiscount(item),
      })),
      { online: isOnline },
    ),
    [activeBillingSlots, billingSlotValues, cart, isOnline],
  );
  const gstBreakdown = useMemo(
    () => computeGstBreakdown(
      gstLines,
      getTaxConfigSync().mode,
      { sellerStateCode, buyerStateCode },
      totalDiscount,
    ),
    [gstLines, sellerStateCode, buyerStateCode, totalDiscount],
  );
  const payableBase = roundMoney(gstBreakdown.discountedLineTotal + gstBreakdown.gstToAdd);
  const rawGrandTotal = payableBase;
  // Nearest-rupee round-off (shop's Taxes → "Round off" setting). grandTotal becomes
  // the whole-rupee figure the counter collects, so every downstream tender/split/
  // credit/change-due and the stored total stay consistent with the cash in the drawer.
  const roundOffEnabled = getTaxConfigSync().roundOff;
  const { payable: grandTotal, roundOff: roundOffAmount } = applyRoundOff(rawGrandTotal, roundOffEnabled);
  const effectiveGiftCardAmount = roundMoney(Math.min(Math.max(0, giftCardAmount), giftCardBalance ?? 0, grandTotal));
  const totalGst = gstBreakdown.gst;
  const splitCash = typeof splitCashAmount === "number" ? clampAmount(splitCashAmount, 0, grandTotal) : 0;
  const splitUpi = typeof splitUpiAmount === "number" ? clampAmount(splitUpiAmount, 0, Math.max(0, grandTotal - splitCash)) : 0;
  const splitPaidAmount = roundMoney(Math.min(grandTotal, splitCash + splitUpi));
  const splitUdharAmount = roundMoney(Math.max(0, grandTotal - splitCash - splitUpi));
  const plainPaidAmount = typeof paidAmount === "number"
    ? clampAmount(paidAmount, 0, allowAdvancePayment ? Math.max(grandTotal, paidAmount) : grandTotal)
    : grandTotal;
  const effectivePaidAmount = paymentMode === SPLIT_PAYMENT
    ? splitPaidAmount
    : paymentMode === BillPaymentMode.credit || billType === BillInputBillType.udhar_entry
      ? 0
      : paymentMode === BillPaymentMode.gift_card
        ? grandTotal
        : plainPaidAmount;
  const advanceAmount = allowAdvancePayment && paymentMode !== SPLIT_PAYMENT ? roundMoney(Math.max(0, effectivePaidAmount - grandTotal)) : 0;
  const creditForBillType = (type: BillTypeSelection) => type === BillInputBillType.udhar_entry ? grandTotal : roundMoney(Math.max(0, grandTotal - Math.min(effectivePaidAmount, grandTotal)));
  const creditAmount = creditForBillType(billType);
  const upiTenderAmount = paymentMode === SPLIT_PAYMENT ? splitUpi : paymentMode === BillPaymentMode.upi ? Math.min(effectivePaidAmount, grandTotal) : 0;
  const upiTenderPaise = Math.round(upiTenderAmount * 100);
  const retailPaymentVerified = Boolean(verifiedRetailPayment
    && verifiedRetailPayment.amountPaise === upiTenderPaise
    && verifiedRetailPayment.locationId === getActiveLocationId());

  // A card terminal charge settles into the bank tender, which is where the
  // acquirer actually credits the shop.
  const cardTenderAmount = paymentMode === BillPaymentMode.bank ? Math.min(effectivePaidAmount, grandTotal) : 0;
  const cardTenderPaise = Math.round(cardTenderAmount * 100);
  const cardPaymentApproved = Boolean(approvedCardPayment
    && approvedCardPayment.amountPaise === cardTenderPaise
    && approvedCardPayment.locationId === getActiveLocationId());

  useEffect(() => {
    if (verifiedRetailPayment && !retailPaymentVerified) setVerifiedRetailPayment(null);
  }, [retailPaymentVerified, verifiedRetailPayment]);

  // An approval is only good for the amount and branch it was taken against;
  // edit the cart and the cashier must charge the card again.
  useEffect(() => {
    if (approvedCardPayment && !cardPaymentApproved) setApprovedCardPayment(null);
  }, [cardPaymentApproved, approvedCardPayment]);

  async function handleChargeCardTerminal() {
    if (!isOnline) {
      toast({ title: t("billing.page.internetRequired"), description: t("billing.page.providerOffline"), variant: "destructive" });
      return;
    }
    if (cardTenderPaise <= 0) return;
    const locationId = getActiveLocationId();
    const previous = cardTerminalAttemptRef.current;
    const requestId = previous && previous.amountPaise === cardTenderPaise && previous.locationId === locationId
      ? previous.requestId
      : newCardTerminalRequestId();
    cardTerminalAttemptRef.current = { requestId, amountPaise: cardTenderPaise, locationId };
    setCardTerminalLoading(true);
    try {
      setCardTerminalCharge(await startCardTerminalCharge(cardTenderPaise, locationId, requestId));
    } catch (error) {
      // Ambiguous provider outcomes are returned as an `uncertain` intent. A
      // thrown error is therefore a definite local/provider rejection and a
      // later click may safely start a fresh request.
      cardTerminalAttemptRef.current = null;
      toast({ title: t("billing.page.paymentNotVerified"), description: error instanceof Error ? error.message : t("billing.page.providerFailed"), variant: "destructive" });
    } finally {
      setCardTerminalLoading(false);
    }
  }

  async function handleVerifyRetailPayment() {
    if (!isOnline) {
      toast({ title: t("billing.page.internetRequired"), description: t("billing.page.providerOffline"), variant: "destructive" });
      return;
    }
    if (upiTenderPaise <= 0) return;
    setRetailPaymentLoading(true);
    try {
      if (retailPaymentReadiness.data?.dynamicQrEnabled) {
        setRetailQrCheckout(await createRetailPaymentQr(upiTenderPaise));
        return;
      }
      const verified = await verifyRetailPayment(upiTenderPaise);
      setVerifiedRetailPayment(verified);
      toast({ title: t("billing.page.upiVerified"), description: t("billing.page.upiVerifiedDetail") });
    } catch (error) {
      toast({ title: t("billing.page.paymentNotVerified"), description: error instanceof Error ? error.message : t("billing.page.providerFailed"), variant: "destructive" });
    } finally {
      setRetailPaymentLoading(false);
    }
  }

  function setGiftCardCode(value: string) {
    setGiftCardCodeState(value);
    setGiftCardBalance(null);
    setGiftCardAmount(0);
    setGiftCardError(null);
  }

  async function handleLookupGiftCard() {
    if (!isOnline) return;
    setGiftCardLoading(true);
    setGiftCardError(null);
    try {
      const card = await lookupGiftCard(giftCardCode);
      if (card.status !== "active") throw new Error(t("billing.page.giftCardStatus", { status: card.status }));
      setGiftCardBalance(card.balance);
      setGiftCardAmount(roundMoney(Math.min(card.balance, grandTotal)));
    } catch (error) {
      setGiftCardBalance(null);
      setGiftCardAmount(0);
      setGiftCardError(error instanceof Error ? error.message : t("billing.page.giftCardUnverified"));
    } finally {
      setGiftCardLoading(false);
    }
  }

  // Demo "sample" products (id starts with "demo_") are example data for the dashboard tour
  // only — they don't exist on the server, so a real bill that referenced them would land in
  // permanent sync CONFLICT ("Product not found: demo_product_…"). Keep them out of billing.
  useEffect(() => {
    let cancelled = false;
    const loadLocalProducts = async () => {
      const rows = await offlineDB.getAll<Product>("products").catch(() => []);
      if (!cancelled) setLocalProductRows(rows.filter(productBelongsToActiveLocation));
    };
    void loadLocalProducts();
    window.addEventListener("kirana:local-data-changed", loadLocalProducts);
    window.addEventListener("kirana:sync-queue-updated", loadLocalProducts);
    return () => {
      cancelled = true;
      window.removeEventListener("kirana:local-data-changed", loadLocalProducts);
      window.removeEventListener("kirana:sync-queue-updated", loadLocalProducts);
    };
  }, []);

  // The products repository already reconciles server rows with pending local
  // work. Direct IndexedDB rows are only an instant first-paint fallback; using
  // them after an authoritative empty response resurrects removed products.
  const productRows = useMemo(
    () => products.data === undefined || products.isPlaceholderData ? localProductRows : products.data,
    [products.data, products.isPlaceholderData, localProductRows],
  );

  const allProducts = useMemo(() => productRows.filter((product) => product.deletedAt == null && (product as { deleted_at?: unknown }).deleted_at == null && !String(product.id ?? "").startsWith("demo_")), [productRows]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    allProducts.forEach((product) => {
      const category = canonicalCategory(product.category);
      if (category) set.add(category);
    });
    // Ordered by the chip's WORDS, because the cut to fourteen decides which
    // chips the counter can reach without opening "More" — ordering those by the
    // stored key hands a Hindi counter an order it cannot read.
    return Array.from(set)
      .sort((a, b) => translateCategory(a, t).localeCompare(translateCategory(b, t)))
      .slice(0, 14);
  }, [allProducts, t]);

  const productById = useMemo(() => new Map(allProducts.map((product) => [product.id, product])), [allProducts]);

  const counter = useCounterPrefs(counterKey(user?.shopId ?? shop?.id, user?.id));
  const pins = useMemo(() => resolvePins(counter.prefs.pins, productById), [counter.prefs, productById]);

  const negativeStockWarnings = useMemo(() => cartStockWarnings(cart, productById), [cart, productById]);

  const productSearchIndex = useMemo(() => allProducts.map((product) => ({
    product,
    searchText: productSearchText(product),
    category: canonicalCategory(product.category),
  })), [allProducts]);


  // §13 personalization. The device's own recent list still leads — "what I just
  // touched" is what the user is reaching for — and the learned ranking fills the
  // rest, so a freshly set-up counter shows the shop's real sellers instead of an
  // empty row. Ordering only; nothing is hidden and nothing is pre-selected.
  const personalization = usePersonalization(Boolean(shop?.id));
  const recentProducts = useMemo(() => {
    const ordered: string[] = [...recentProductIds];
    for (const suggestion of personalization.data?.quickProducts ?? []) {
      if (!ordered.includes(suggestion.key)) ordered.push(suggestion.key);
    }
    return ordered
      .slice(0, 8)
      .map((id) => productById.get(id))
      .filter((p): p is Product => p != null);
  }, [recentProductIds, productById, personalization.data]);

  // "Predicting likely products for upcoming billing actions" and "suggesting
  // commonly purchased product combinations" are the same row on screen, because
  // they answer the same question at different moments: an empty cart asks "what
  // does this user start with at this hour", a filled one asks "what goes with
  // this". One row means one place to look, not two competing shelves.
  const cartProductIds = useMemo(
    () => cart.filter((item) => !item.isCustom).map((item) => item.product.id),
    [cart],
  );
  const nextSuggestion = useMemo(() => {
    const { reason, productIds } = suggestNextProducts(personalization.data, cartProductIds);
    const products = productIds.map((id) => productById.get(id)).filter((p): p is Product => p != null);
    return products.length > 0 ? { reason, products } : { reason: null, products: [] };
  }, [personalization.data, cartProductIds, productById]);

  // "Highlighting trending products based on online sessions" — a marker on the
  // cards that are already on screen, not a separate shelf competing for space.
  const trendingIds = useMemo(() => trendingProductIds(personalization.data), [personalization.data]);

  const searchSuggestions = useMemo(
    () => matchSearchSuggestions(personalization.data, search),
    [personalization.data, search],
  );

  // "Retaining preferred filters": restore the category this user actually works
  // in, once, on first load. Applied only while the box is untouched — a restored
  // filter that fought the user's own choice would be worse than none.
  const filterRestored = useRef(false);
  useEffect(() => {
    // Both inputs load asynchronously and in either order, so this waits for the
    // category list too. Latching on personalization alone silently did nothing
    // whenever products resolved second — which on a real counter is most times.
    if (pins.length || filterRestored.current || !personalization.data || categories.length === 0) return;
    filterRestored.current = true;
    const preferred = preferredFilterFor(personalization.data, "/billing");
    if (!preferred || preferred === "all") return;
    // Stored lowercased by the aggregator; the chip's own spelling is what the
    // filter compares against.
    const wanted = canonicalCategory(preferred).toLowerCase();
    const match = categories.find((category) => category.toLowerCase() === wanted);
    if (match) setSelectedCategory(match);
  }, [personalization.data, categories, pins.length]);

  // "Learning and suggesting preferred payment methods". Deliberately narrow:
  // it only fills a default nobody has set, only before the bill has been
  // touched, and only for cash/UPI. Credit and gift-card change what the bill
  // *means*, and split is usually an artefact of one unusual sale — none of
  // those may be chosen for the user.
  const learnedPaymentApplied = useRef(false);
  const draftHadPaymentMode = useRef(readBillingDraft().paymentMode != null);
  useEffect(() => {
    if (learnedPaymentApplied.current || !personalization.data) return;
    learnedPaymentApplied.current = true;
    if (draftHadPaymentMode.current || hasExplicitDefaultPayment() || cart.length > 0) return;
    const learned = personalization.data.preferredPaymentMethod;
    if (learned !== BillPaymentMode.cash && learned !== BillPaymentMode.upi) return;
    if (learned === defaultPaymentMode()) return;
    setPaymentMode(learned);
  }, [personalization.data, cart.length]);

  function chooseCategory(category: string) {
    filterRestored.current = true;
    setSelectedCategory(category);
    // Recorded so the preference above can be learned in the first place; "all"
    // is the default, so choosing it is a reset rather than a preference.
    if (category !== "all") {
      trackEvent(ACTIVITY_EVENTS.FEATURE_USED, { feature: "billing_category_filter", filters: [category] }, { screen: "/billing" });
    }
  }

  /**
   * A typed multiplier is stripped before the catalogue is searched, so
   * `3*rice` finds rice rather than nothing. Parsed from the deferred value the
   * grid already reacts to, which keeps the count and the results on the same
   * frame — a badge that led the list it belongs to would flicker on every key.
   */
  const typedQuantity = useMemo(() => parseQuantityQuery(deferredSearch), [deferredSearch]);
  // A new scan can arrive while the grid still shows the previous query.
  // Neither that single result nor a previous multiplier belongs to this scan.
  const searchSettled = search.trim() === deferredSearch;
  const quantityToAdd = searchSettled ? typedQuantity.quantity : null;

  const filteredProducts = useMemo(() => {
    const q = normalizeSearchText(typedQuantity.term);
    const categoryFiltered = selectedCategory === "all" ? productSearchIndex : productSearchIndex.filter((entry) => entry.category === selectedCategory);
    if (!q) return categoryFiltered.slice(0, 30).map((entry) => entry.product);
    // Ranked, best first; see `productMatchRank` for the tiers and why matching
    // a contiguous run alone was not enough.
    const byRank: [typeof categoryFiltered, typeof categoryFiltered, typeof categoryFiltered] = [[], [], []];
    for (const entry of categoryFiltered) {
      const rank = productMatchRank(entry.searchText, q);
      if (rank > 0) byRank[3 - rank].push(entry);
    }
    return [...byRank[0], ...byRank[1], ...byRank[2]].slice(0, 30).map((entry) => entry.product);
  }, [typedQuantity.term, productSearchIndex, selectedCategory]);


  useEffect(() => {
    if (draftHydrated || shouldWaitForBillingCatalogue(products, productById.size)) return;
    let active = true;
    setDraftLoadError(false);
    void loadBillingDraft(productById, (cart, product, draft, options) =>
      productConfiguratorFor(product) ? null : mergeCartProduct(cart, product, (item, quantity, unit) => resolveLine(item, quantity, unit, draft), options), () => active)
      .then(async (recovery) => [recovery, await loadSettingList<HeldBill>(HELD_BILLS_KEY, [])] as const)
      .then(([recovery, held]) => {
        if (!active || !recovery) return;
        const { draft } = recovery;
        if (Object.keys(draft).length > 0) {
          if (draft.activeBillId) setActiveBillId(draft.activeBillId);
          // The floor screen writes the draft straight to storage and navigates here,
          // so this hydration is the only place billing learns the table: the state
          // initialisers above read a module cache that is still empty on a fresh load,
          // and the next draft save would then write the table back out as undefined.
          setActiveTableId(draft.tableId);
          setSourceOrderId(draft.sourceOrderId);
          setSourceOrderFingerprint(draft.sourceOrderFingerprint);
          setCart(draft.cart ?? []);
          setBillingSlotValues(draft.billingSlotValues ?? {});
          setHandoffSource(draft.handoffSource);
          setDiscount(draft.discount ?? 0);
          setDiscountReason(draft.discountReason ?? "");
          setAppliedOffer(draft.appliedOffer ?? null);
          setPaymentMode(draft.paymentMode ?? BillPaymentMode.cash);
          setBillType(draft.billType ?? BillInputBillType.normal_sale);
          setSelectedCustomerId(draft.selectedCustomerId ?? "walk_in");
          setCustomerName(draft.customerName ?? "");
          setCustomerMobile(draft.customerMobile ?? "");
          setPaidAmount(draft.paidAmount ?? "");
          setSplitCashAmount(draft.splitCashAmount ?? "");
          setSplitUpiAmount(draft.splitUpiAmount ?? "");
          setUpiReference(normalizeUpiReference(draft.upiReference));
          // `=== true`, never `?? false`: the draft is unvalidated persisted JSON, and
          // ?? only replaces null/undefined — a stored 0/1 would flow through as a
          // NUMBER and every save would then fail Zod with "Expected boolean, received
          // number", permanently, because the bad value is rewritten to the draft.
          setAllowAdvancePayment(draft.allowAdvancePayment === true);
          setDraftRestored(Boolean(draft.cart?.length));
        }
        // Drop week-old parked carts on load — they're abandoned, not open, and
        // waste a capped switcher slot. Persist the pruned set so it stays clean.
        const { kept, archived } = pruneExpiredHeldBills(held);
        setHeldBills(kept.slice(0, 10));
        if (archived > 0) {
          saveSettingList(HELD_BILLS_KEY, kept);
          toast({ title: archived === 1 ? t("billing.page.parkedBillsCleared", { count: archived }) : t("billing.page.parkedBillsClearedPlural", { count: archived }), description: t("billing.page.parkedBillsClearedDetail") });
        }
        if (recovery.added > 0) toast({ title: t("billing.page.addedToCart"), description: t("billing.page.addedToCartDetail") });
        if (recovery.remaining > 0) toast({ title: t("billing.assistant.itemsPending"), description: t("billing.assistant.itemsPendingDetail"), variant: "destructive" });
        if (recovery.missing.length > 0) {
          toast({ title: t("billing.pending.notFound"), description: t("billing.pending.notFoundDetail", { names: recovery.missing.join(", ") }), variant: "destructive" });
        }
        // A register entry that could not be billed says why, here, where the
        // cashier landed expecting its bill — and the till opens regardless.
        const handoff = recovery.handoff;
        if (handoff?.rejected) {
          toast({ title: t("workflow.register.handoff.rejectedTitle"), description: t(handoff.rejected.key, handoff.rejected.vars), variant: "destructive" });
        } else if (handoff && handoff.unlisted.length > 0) {
          toast({ title: t("workflow.register.handoff.unlistedTitle"), description: t("workflow.register.handoff.unlisted", { names: handoff.unlisted.join(", ") }) });
        }
        setDraftHydrated(true);
      })
      .catch(() => {
        if (active) setDraftLoadError(true);
      });
    return () => { active = false; };
    // Hydration owns the cart until its queue and draft commit together.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftHydrated, productById, products.isLoading, products.isPlaceholderData, products.isFetching, draftLoadAttempt]);

  useEffect(() => {
    if (!draftHydrated) return;
    writeBillingDraft({ handoffSource, billingSlotValues, activeBillId, tableId: activeTableId, sourceOrderId, sourceOrderFingerprint, cart, discount: safeDiscount, discountReason, appliedOffer, paymentMode, billType, selectedCustomerId, customerName, customerMobile, paidAmount, splitCashAmount, splitUpiAmount, upiReference, allowAdvancePayment });
  }, [draftHydrated, handoffSource, billingSlotValues, activeBillId, activeTableId, sourceOrderId, sourceOrderFingerprint, cart, safeDiscount, discountReason, appliedOffer, paymentMode, billType, selectedCustomerId, customerName, customerMobile, paidAmount, splitCashAmount, splitUpiAmount, upiReference, allowAdvancePayment]);

  // Re-price the cart when a pricing input changes (customer, group, payment
  // mode, or the shop's rules). Manual/custom lines keep the cashier's price;
  // everything else follows the engine. This is the spec's "recalculate on
  // relevant change" behaviour. Runs only after the draft has hydrated so it
  // never fights the initial restore.
  useEffect(() => {
    if (!draftHydrated) return;
    setCart((previous) => {
      let changed = false;
      const next = previous.map((item) => {
        if (item.manualRate || item.isCustom) return item;
        const priced = resolveLine(item.product, item.quantity, item.sellingUnit);
        if (Math.abs(priced.rate - item.rate) > 0.005 || item.pricing?.explanation !== priced.pricing.explanation) {
          changed = true;
          return { ...item, rate: priced.rate, pricing: priced.pricing };
        }
        return item;
      });
      return changed ? next : previous;
    });
    // resolveLine closes over the same inputs listed here; excluded to avoid a new identity each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftHydrated, resolvedCustomerId, selectedCustomer, paymentMode, shopPricingRules]);

  useEffect(() => {
    if (discount !== safeDiscount) setDiscount(safeDiscount);
  }, [discount, safeDiscount]);

  useEffect(() => {
    if (!draftHydrated || !requestedBillType) return;
    setBillType(requestedBillType);
  }, [draftHydrated, requestedBillType]);

  useEffect(() => {
    if (!draftHydrated || billType !== BillInputBillType.estimate) return;
    setPaymentMode(BillPaymentMode.cash);
    setPaidAmount("");
    setSplitCashAmount("");
    setSplitUpiAmount("");
    setUpiReference("");
    setAllowAdvancePayment(false);
  }, [billType, draftHydrated]);

  // Hydrate the printer + tax config caches so receipts honour the saved paper
  // size/copies/footer and totals honour the saved GST mode from Settings.
  useEffect(() => {
    void loadPrinterConfig().finally(() => setHardwareConfigVersion((current) => current + 1));
    void loadTaxConfig();
    void loadSecurityPolicy(); // which counter actions still ask for the owner PIN
  }, []);

  // A confirmed or abandoned payment is news, not a lasting state: the customer
  // needs to see it, then the display returns to whatever the cart is doing.
  useEffect(() => {
    if (!customerDisplayFlash) return;
    const timeout = window.setTimeout(() => setCustomerDisplayFlash(null), 4_000);
    return () => window.clearTimeout(timeout);
  }, [customerDisplayFlash]);

  // While a dynamic QR is live the customer must see the amount they are about
  // to approve, which for a split tender is the UPI leg — not the bill total.
  const customerDisplayFrame = useMemo<Pick<HardwareCustomerDisplayState, "state" | "totalPaise">>(() => {
    if (customerDisplayFlash) return customerDisplayFlash;
    if (retailQrCheckout && ["creating", "pending"].includes(retailQrCheckout.status)) {
      return { state: "awaiting_payment", totalPaise: retailQrCheckout.amountPaise };
    }
    return { state: cart.length > 0 ? "sale" : "idle", totalPaise: Math.round(grandTotal * 100) };
  }, [customerDisplayFlash, retailQrCheckout, cart.length, grandTotal]);

  useEffect(() => {
    if (hardwareConfigVersion === 0) return;
    const printer = getPrinterConfigSync();
    if (printer.connection !== "bridge" || !printer.customerDisplay) return;
    const revision = Math.max(Date.now(), customerDisplayRevisionRef.current + 1);
    customerDisplayRevisionRef.current = revision;
    const timeout = window.setTimeout(() => {
      void showCustomerDisplayViaHardwareBridge(printer.bridgeUrl, {
        revision,
        state: customerDisplayFrame.state,
        itemCount: cart.length,
        totalPaise: customerDisplayFrame.totalPaise,
      }).catch(() => {
        // A customer display is informative, never a reason to block billing or
        // repeatedly interrupt a cashier. Settings exposes an explicit test.
      });
    }, 160);
    return () => window.clearTimeout(timeout);
  }, [cart.length, customerDisplayFrame, hardwareConfigVersion]);

  useEffect(() => {
    setSensitiveApproval(null);
  }, [safeDiscount, subtotal, cart, effectiveLoyaltyPoints]);

  useEffect(() => {
    setLoyaltyPointsToRedeem(0);
    setGiftCardCode("");
  }, [resolvedCustomerId]);

  useEffect(() => {
    if (billType === BillInputBillType.estimate) setLoyaltyPointsToRedeem(0);
  }, [billType]);

  useEffect(() => {
    if (loyaltyPointsToRedeem !== effectiveLoyaltyPoints) setLoyaltyPointsToRedeem(effectiveLoyaltyPoints);
  }, [effectiveLoyaltyPoints, loyaltyPointsToRedeem]);

  useEffect(() => {
    if (!allowAdvancePayment && typeof paidAmount === "number" && paidAmount > grandTotal) setPaidAmount(grandTotal);
    setSplitCashAmount((current) => typeof current === "number" ? clampAmount(current, 0, grandTotal) : current);
    setSplitUpiAmount((current) => {
      const cash = typeof splitCashAmount === "number" ? clampAmount(splitCashAmount, 0, grandTotal) : 0;
      return typeof current === "number" ? clampAmount(current, 0, Math.max(0, grandTotal - cash)) : current;
    });
  }, [allowAdvancePayment, grandTotal, paidAmount, splitCashAmount]);

  const confirmBill = useConfirmBill({
    mutation: {
      onSettled: () => { billingCommitLockRef.current = false; },
      onSuccess: (data: Bill, { data: submitted }) => {
        const billNo = data.billNumber ?? data.billNo ?? `PENDING-${Date.now()}`;
        setVerifiedRetailPayment(null);
        // Coupon usage and discount impact commit atomically with the bill.
        setAppliedOffer(null);
        const pendingPrint = pendingAutoPrintRef.current;
        const receipt = pendingReceiptRef.current;
        const printableForSavedBill = receipt
          ? { ...receipt, billId: data.id, billNo, createdAt: data.createdAt ?? receipt.createdAt, items: receipt.items.map((item) => {
              const notes = (data.items ?? []).filter((line): line is Record<string, unknown> => Boolean(line) && typeof line === "object").filter((line) => line.productId === item.product.id && line.trackedUnitId).map((line) => String(line.note ?? "")).filter(Boolean);
              return notes.length ? { ...item, note: [...new Set(notes)].join(" · ") } : item;
            }) }
          : null;
        pendingReceiptRef.current = null;
        // Rejected online settlements must not emit a sale/payment success event.
        trackEvent(ACTIVITY_EVENTS.BILL_CREATED, {
          billId: data.id, billType: submitted.billType,
          paymentMethod: paymentMode === SPLIT_PAYMENT ? "split" : String(paymentMode),
          itemCount: submitted.items?.length ?? 0,
          productIds: submitted.items?.map((item) => item.productId).filter(Boolean) ?? [],
          hasCustomer: Boolean(submitted.customerId), hasDiscount: Number(submitted.discount) > 0,
        }, { durationMs: billingStartedAtRef.current === null ? undefined : Date.now() - billingStartedAtRef.current });
        if ((submitted.payments ?? []).some((payment) => payment.mode !== BillPaymentMode.credit && payment.amount > 0)) {
          trackEvent(ACTIVITY_EVENTS.PAYMENT_COMPLETED, { billId: data.id, paymentMethod: paymentMode === SPLIT_PAYMENT ? "split" : String(paymentMode) });
        }
        billingStartedAtRef.current = null;
        setLastBillNo(billNo);
        setLastPrintableBill((previous) => printableForSavedBill ?? (previous ? { ...previous, billId: data.id, billNo, createdAt: data.createdAt ?? previous.createdAt } : null));
        if (pendingPrint && printableForSavedBill) {
          try {
            writeBillingReceiptWindow(pendingPrint.popup, printableForSavedBill, { autoPrint: true });
          } catch {
            toast({ title: t("billing.page.printWindowClosed"), description: t("billing.page.printWindowClosedDetail"), variant: "destructive" });
          } finally {
            pendingAutoPrintRef.current = null;
          }
        }
        // If this bill was made from a customer QR order, close that order out and link the bill.
        // Best-effort + online-only (the inbox needs the network anyway); on failure the owner can
        // still "Mark done" by hand, so a caught error must not disturb the save.
        const fulfilledOrderId = sourceOrderIdRef.current;
        if (fulfilledOrderId) {
          sourceOrderIdRef.current = undefined;
          // Link the stable bill id (a local-first "PENDING-…" number would be a throwaway).
          const linkedBillId = data.id ?? data.billNumber ?? data.billNo ?? billNo;
          void updateCustomerOrder(fulfilledOrderId, { status: "fulfilled", billId: linkedBillId })
            .then(() => queryClient.invalidateQueries({ queryKey: ["customer-orders"] }))
            .catch(() => undefined);
        }
        setSensitiveApproval(null);
        setMobileCheckoutOpen(false);
        /**
         * A bill that has been paid is not an open bill any more.
         *
         * Settling used to clear only the workspace draft. That is enough for a
         * counter bill, which is never in the parked set while it is being rung
         * up — but a table's tab is: the floor screen reads it from there, so
         * `openTableInBilling` loads it into the workspace AND leaves it parked.
         * The paid copy therefore survived, the table -> bill map still pointed
         * at it, and the table stayed "seated, Rs330" after the guests had paid
         * and left. It could only be cleared by hand, and the next party was
         * seated onto the last party's food.
         *
         * Dropping it here is what frees the table: reconcileTableBills keeps a
         * table only while its bill is still open, so the floor screen shows it
         * free on the next read without billing needing to know what a table is.
         */
        const remainingOpenBills = heldBills.filter((entry) => entry.id !== activeBillId);
        if (remainingOpenBills.length !== heldBills.length) {
          setHeldBills(remainingOpenBills);
          saveSettingList(HELD_BILLS_KEY, remainingOpenBills);
        }
        resetCurrentBill();
        setActiveBillId(newBillId());
        clearBillingDraft();
        queryClient.invalidateQueries({ queryKey: getListBillsQueryKey() });
        queryClient.invalidateQueries({ queryKey: ["customers"] });
        queryClient.invalidateQueries({ queryKey: ["customers-ledger-list"] });
        queryClient.invalidateQueries({ queryKey: ["udhar-dashboard"] });
        queryClient.invalidateQueries({ queryKey: ["udhar"] });
        queryClient.invalidateQueries({ queryKey: ["loyalty-account"] });
        queryClient.invalidateQueries({ queryKey: ["loyalty-accounts"] });
        playCounterBeep("success"); // honours Settings → Advanced → Sound effects
        toast({ title: t("billing.page.billSaved", { billNo: billNumberShort(billNo) }), description: isOnline ? t("billing.page.billSavedOnline") : t("billing.page.billSavedOffline") });
      },
      onError: (err: unknown) => {
        pendingReceiptRef.current = null;
        // Ask again next time: an approval the server has refused still covers
        // this cart, so keeping it would fail every later Save the same way.
        if (String((err as { data?: { code?: unknown } })?.data?.code ?? "").startsWith("OWNER_PIN")) setSensitiveApproval(null);
        const msg = (err as { data?: { message?: string } })?.data?.message ?? (err instanceof Error ? err.message : t("billing.page.saveFailedLocally"));
        if (pendingAutoPrintRef.current) {
          try {
            writeBillingReceiptErrorWindow(pendingAutoPrintRef.current.popup, msg);
          } catch {
            // The toast below is still the source of truth if the print window is gone.
          } finally {
            pendingAutoPrintRef.current = null;
          }
        }
        playCounterBeep("error");
        toast({ title: t("billing.page.billingError"), description: msg, variant: "destructive" });
      },
    },
  });

  function resetCurrentBill() {
    // The settled table's tab is finished; the next bill at this counter is a
    // walk-in. Carrying the table over would hide that bill from the open-bills
    // strip and leave the floor screen pointing a free table at it.
    setActiveTableId(undefined);
    settleAckRef.current = null;
    setSourceOrderId(undefined);
    setSourceOrderFingerprint(undefined);
    setCart([]);
    setBillingSlotValues({});
    setHandoffSource(undefined);
    setDiscount(0);
    setDiscountReason("");
    setAppliedOffer(null);
    setLoyaltyPointsToRedeem(0);
    setPaidAmount("");
    setSplitCashAmount("");
    setSplitUpiAmount("");
    // The next sale must not inherit the last one's UTR. A reference that
    // followed the bill it was typed for would match the wrong line on the
    // bank statement at day close, which is worse than having none at all.
    setUpiReference("");
    setCustomerName("");
    setCustomerMobile("");
    setSelectedCustomerId("walk_in");
    setBillType(requestedBillType ?? BillInputBillType.normal_sale);
    setPaymentMode(defaultPaymentMode()); // next bill starts on the shop's default too
    setAllowAdvancePayment(false);
    setDraftRestored(false);
  }

  function rememberRecentProduct(productId: string) {
    if (productId.startsWith("custom-")) return;
    setRecentProductIds((previous) => {
      const next = [productId, ...previous.filter((id) => id !== productId)].slice(0, MAX_RECENT_PRODUCTS);
      saveSettingList(RECENT_PRODUCTS_KEY, next);
      return next;
    });
  }

  // Canonical price for a line: the Smart Pricing engine over product tiers +
  // owner rules + this bill's customer/group/payment. With no rules it returns
  // exactly productSellingPrice(), so behaviour is unchanged until rules exist.
  // Returns the rate + the metadata the cart chip shows (why this price).
  function resolveLine(product: Product, quantity: number, selectedUnit = defaultSellingUnit(product), draft?: BillingDraft): { rate: number; pricing: LinePricingMeta } {
    // Hydration prices against the saved bill before its fields enter React state.
    const draftCustomer = draft ? customers.data?.find((customer: Customer) =>
      draft.selectedCustomerId && draft.selectedCustomerId !== "walk_in"
        ? customer.id === draft.selectedCustomerId
        : Boolean(draft.customerMobile?.replace(/\D/g, "")) && customer.mobile?.replace(/\D/g, "") === draft.customerMobile?.replace(/\D/g, "")) : undefined;
    const priceCustomerId = draft ? (draft.selectedCustomerId !== "walk_in" && draft.selectedCustomerId) || draftCustomer?.id : resolvedCustomerId;
    const priceCustomer = draft ? (draft.selectedCustomerId && draft.selectedCustomerId !== "walk_in" ? draftCustomer : undefined) : selectedCustomer;
    const pricePayment = draft ? draft.paymentMode ?? BillPaymentMode.cash : paymentMode;
    const result = resolveLinePrice(product, {
      shopId: shop?.id,
      quantity,
      sellingUnitId: selectedUnit?.id,
      unitCode: selectedUnit?.unitCode ?? product.rateUnit ?? product.displayUnit ?? "piece",
      unitLabel: selectedUnit?.name,
      defaultPrice: selectedUnit?.defaultPrice,
      minimumSellingPrice: selectedUnit?.minimumPrice ?? undefined,
      // The product MRP belongs to the default pack; a bigger pack gets it scaled
      // to its own size, or its price is clamped to another size's ceiling.
      maximumRetailPrice: sellingUnitMaxPrice(selectedUnit, product, defaultSellingUnit(product)),
      // The default pack's stored cost is only a copy of the product's, and a purchase
      // moves the product — so the margin floor has to read the same basis billing does.
      productCost: sellingUnitCostPrice(selectedUnit, product, defaultSellingUnit(product)) || undefined,
      useLegacyProductRules: selectedUnit?.isDefault !== false,
      shopRules: shopPricingRules,
      customerId: priceCustomerId || undefined,
      customerGroup: (priceCustomer as { customerGroup?: string } | undefined)?.customerGroup || undefined,
      paymentMethod: pricePayment !== SPLIT_PAYMENT ? String(pricePayment) : undefined,
      source: "BILLING",
    });
    return {
      rate: result.recommendedUnitPrice,
      pricing: {
        explanation: result.explanation,
        appliedRuleType: result.appliedRuleType,
        originalUnitPrice: result.originalUnitPrice,
        requiresApproval: result.requiresApproval,
        confidence: result.confidence,
        appliedRuleId: result.appliedRuleId,
        calculationVersion: result.calculationVersion,
        minimumAllowedPrice: result.minimumAllowedPrice,
        maximumAllowedPrice: result.maximumAllowedPrice,
      },
    };
  }

  function commitAddToCart(product: Product, options?: CartProductOptions) {
    setCart((previous) => mergeCartProduct(previous, product, resolveLine, options));
    rememberRecentProduct(product.id);
    if (billingStartedAtRef.current === null) billingStartedAtRef.current = Date.now();
    if (!options?.custom) {
      trackEvent(ACTIVITY_EVENTS.PRODUCT_ADDED_TO_BILL, { productId: product.id, productName: product.name });
    }
    setSearch("");
  }

  function addToCart(product: Product, sellingUnit?: ProductSellingUnit, options?: { custom?: boolean; quantity?: number }) {
    if (options?.custom) {
      commitAddToCart(product, { ...options, sellingUnit });
      return;
    }
    const configurator = productConfiguratorFor(product);
    if (!configurator) {
      commitAddToCart(product, { sellingUnit, quantity: options?.quantity });
      return;
    }
    if (configuringProductId) return;
    setConfiguringProductId(product.id);
    void configurator.load(product)
      .then((data) => {
        // A configurable dish opens its sheet and the typed multiplier is
        // dropped on purpose: the sheet collects portion and add-ons and has
        // its own quantity, and silently carrying a count past a screen the
        // cashier is about to fill in is how three of the wrong thing get billed.
        if (data) setPendingProductConfiguration({ product, sellingUnit, configurator, data });
        else commitAddToCart(product, { sellingUnit, quantity: options?.quantity });
      })
      .catch((error: unknown) => {
        toast({
          title: t("billing.page.unitChoicesFailed"),
          description: error instanceof Error ? error.message : t("billing.page.tryAgain"),
          variant: "destructive",
        });
      })
      .finally(() => setConfiguringProductId(null));
  }

  /**
   * Capture-on-first-scan: bind the code the till just read to the item the cashier picked.
   *
   * Local-first, so it works with no network and the next scan of the same packet resolves
   * on this device immediately. The cached product list is patched in place rather than
   * refetched for the same reason — a refetch would need the internet the shop may not
   * have, and would undo the point of binding offline.
   */
  async function bindScannedBarcode(product: Product, code: string) {
    const updated = await bindProductBarcodeLocalFirst(product.id, code);
    queryClient.setQueriesData<Product[]>({ queryKey: ["products"] }, (rows) =>
      Array.isArray(rows) ? rows.map((row) => (row.id === updated.id ? { ...row, ...updated } : row)) : rows,
    );
  }

  /** Genuinely new stock: open the product form with the scanned code already filled in. */
  function createProductForScannedBarcode(code: string, knownProduct?: KnownProductDetails) {
    setLocation("/products");
    // Same handoff the voice assistant uses: the form listens for this draft once the
    // products route has mounted.
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("kirana:voice-product-draft", {
        detail: {
          draft: {
            mode: "create",
            barcode: code,
            ...(knownProduct ? {
              name: knownProduct.name,
              brand: knownProduct.brand,
              category: knownProduct.category,
              unit: knownProduct.unit,
              packSizeValue: knownProduct.packSizeValue,
              packSizeUnit: knownProduct.packSizeUnit,
              aliases: knownProduct.aliases,
              description: knownProduct.description,
              imageUrl: knownProduct.imageUrl ?? undefined,
            } : {}),
          },
          merge: false,
        },
      }));
    }, 350);
  }

  function parseVoiceDraft(commandOverride?: string) {
    const command = (commandOverride ?? voiceCommand).trim();
    if (!command) {
      toast({ title: t("billing.page.voiceCommandEmpty"), description: t("billing.page.voiceCommandEmptyDetail"), variant: "destructive" });
      return;
    }
    const draft = parseBillingVoiceCommand(command, allProducts);
    setVoiceDraft(draft);
    setAssistantCommand(null);
    if (draft.lines.length === 0 && draft.newProducts.length === 0) {
      // The offline parser is the fast path and it just came up empty. Rather
      // than a red toast and a dead end, hand the sentence to the assistant —
      // it can search the catalogue properly, and it can answer a question,
      // which the regexes were never going to do. Offline there is nothing to
      // hand it to, so the toast stays the answer.
      if (typeof navigator !== "undefined" && navigator.onLine !== false) {
        setAssistantCommand(command);
        return;
      }
      toast({ title: t("billing.page.noProductMatched"), description: t("billing.page.noProductMatchedDetail"), variant: "destructive" });
      return;
    }
    if (draft.lines.length === 0) return;
    toast({ title: t("billing.page.voiceDraftReady"), description: draft.lines.length === 1 ? t("billing.page.voiceDraftReadyDetail", { count: draft.lines.length }) : t("billing.page.voiceDraftReadyDetailPlural", { count: draft.lines.length }) });
  }

  /**
   * Turn the voice draft's unlisted items into real products, then bill them.
   *
   * Built through the product form's own pipeline rather than a hand-rolled input, so a
   * voice-created product is shaped exactly like a typed one — same defaults, same paise
   * mirrors, same default pack. Only the name and the spoken price are ours; cost, pack
   * size and the rest stay empty on purpose, which is what marks it as needing details.
   */
  async function createVoiceProducts(rows: VoiceNewProductLine[], ownerPin: string, reason: string) {
    const created: Product[] = [];
    const failed: string[] = [];
    for (const row of rows) {
      try {
        const form = { ...productToForm(), name: row.name, sellingPrice: row.sellingPrice };
        created.push(await createProductLocalFirst(formToInput(form, ownerPin, reason)));
      } catch (error) {
        failed.push(error instanceof Error ? error.message : row.name);
      }
    }
    if (created.length > 0) {
      queryClient.invalidateQueries({ queryKey: ["products"] });
      setCart((previous) => {
        let next = [...previous];
        for (const product of created) {
          const row = rows.find((candidate) => candidate.name === normalizeSearchText(product.name)) ?? rows[created.indexOf(product)];
          const sellingUnit = defaultSellingUnit(product);
          next = [...next, {
            product,
            quantity: row?.quantity ?? 1,
            rate: row?.sellingPrice ?? 0,
            unit: sellingUnit?.name ?? product.rateUnit ?? "piece",
            sellingUnit,
            manualRate: true,
          }];
          rememberRecentProduct(product.id);
          trackEvent(ACTIVITY_EVENTS.PRODUCT_ADDED_TO_BILL, { productId: product.id, productName: product.name, via: "voice_new_product" });
        }
        return next;
      });
      if (billingStartedAtRef.current === null) billingStartedAtRef.current = Date.now();
    }
    if (failed.length > 0) {
      toast({ title: t("billing.page.newProductFailed"), description: failed[0], variant: "destructive" });
    }
    return created.length;
  }


  /**
   * Merge lines the assistant resolved into the live cart.
   *
   * One copy, used by both the queue drained on mount and the inline strip,
   * because this is the only place that knows how a line merges: which selling
   * unit it belongs to, whether it collapses into a line already in the cart,
   * and how the quantity rounds. A second copy would eventually mis-price a real
   * bill. Returns how many actually landed, so a caller can say so honestly.
   */
  function mergeAssistantLines(lines: StagedBillLine[]): number {
    const resolved = mergeAssistantCart([], lines, productById).applied;
    if (!resolved.length) return 0;
    setCart(previous => mergeAssistantCart(previous, resolved, productById).cart);
    for (const line of resolved) {
      rememberRecentProduct(line.productId);
      trackEvent(ACTIVITY_EVENTS.PRODUCT_ADDED_TO_BILL, { productId: line.productId, productName: line.name, via: "assistant" });
    }
    if (billingStartedAtRef.current === null) billingStartedAtRef.current = Date.now();
    return resolved.length;
  }

  function addVoiceDraftToCart() {
    if (!voiceDraft) return;
    // Creating a catalogue entry is owner-approved everywhere else in the app, and the
    // till is not the place to make an exception: the approval happens here instead of
    // sending the cashier to the Products screen, so the half-built bill survives it.
    if (voiceDraft.newProducts.length > 0) {
      setPendingNewProducts(voiceDraft.newProducts);
      return;
    }
    if (voiceDraft.lines.length === 0) return;
    setCart((previous) => {
      let next = [...previous];
      for (const line of voiceDraft.lines) {
        const sellingUnit = activeSellingUnits(line.product).find((unit) =>
          [unit.name, unit.unitType, unit.packSizeUnit].filter(Boolean).some((value) => String(value).toLowerCase() === line.unit.toLowerCase()),
        ) ?? defaultSellingUnit(line.product);
        const candidate: CartItem = {
          product: line.product,
          quantity: line.quantity,
          rate: line.rate,
          unit: sellingUnit?.name ?? line.unit,
          sellingUnit,
          manualRate: true,
        };
        const candidateKey = cartItemKey(candidate);
        const existing = next.find((item) => cartItemKey(item) === candidateKey);
        if (existing) {
          next = next.map((item) => cartItemKey(item) === candidateKey ? { ...item, quantity: roundQuantity(item.quantity + line.quantity), rate: line.rate, unit: candidate.unit, sellingUnit, manualRate: true } : item);
        } else {
          next.push(candidate);
        }
      }
      return next;
    });
    voiceDraft.lines.forEach((line) => rememberRecentProduct(line.product.id));
    trackEvent(ACTIVITY_EVENTS.VOICE_COMMAND_USED, { lines: voiceDraft.lines.length, matched: true });
    for (const line of voiceDraft.lines) {
      trackEvent(ACTIVITY_EVENTS.PRODUCT_ADDED_TO_BILL, { productId: line.product.id, productName: line.product.name, via: "voice" });
    }
    if (billingStartedAtRef.current === null) billingStartedAtRef.current = Date.now();
    if (voiceDraft.customerName) {
      setSelectedCustomerId("walk_in");
      setCustomerName(voiceDraft.customerName);
    }
    if (voiceDraft.udharAmount !== undefined) {
      setPaymentMode(BillPaymentMode.credit);
      setBillType(BillInputBillType.normal_sale);
      setPaidAmount(0);
    }
    setVoiceCommand("");
    setVoiceDraft(null);
    toast({ title: t("billing.page.addedToCart"), description: t("billing.page.addedToCartDetail") });
  }

  async function startBackendVoiceListening() {
    const existingText = voiceCommand.trim();
    const request = new AbortController();
    voiceRequestRef.current = request;
    setVoiceMicMessage(t("assistant.micStarting"));
    try {
      voiceBackendRecordingRef.current = await startBackendTranscription({
        onStart: () => {
          setVoiceListening(true);
          setVoiceMicMessage(t("billing.page.micRecording"));
        },
        onTranscribing: () => {
          setVoiceListening(false);
          setVoiceMicMessage(t("billing.page.micTranscribing"));
        },
        onTranscript: ({ transcript, provider }) => {
          setVoiceCommand(existingText ? `${existingText} ${transcript}` : transcript);
          setVoiceMicMessage(t("billing.page.micCapturedWithProvider", { provider }));
        },
        onError: (message) => {
          setVoiceMicMessage(message);
          toast({ title: t("billing.page.voiceTranscription"), description: message, variant: "destructive" });
        },
        onEnd: () => {
          voiceBackendRecordingRef.current = null;
          setVoiceListening(false);
        },
      }, undefined, language, request.signal);
    } catch (error) {
      if (request.signal.aborted) return;
      const message = backendTranscriptionErrorMessage(error);
      voiceBackendRecordingRef.current = null;
      setVoiceListening(false);
      setVoiceMicMessage(message);
      toast({ title: t("billing.page.micCouldNotStart"), description: message, variant: "destructive" });
    }
  }

  async function startVoiceListening() {
    if (voiceRequestRef.current) { voiceRequestRef.current.abort(); setVoiceMicMessage(t("billing.page.micStopped")); return; }
    if (voiceBackendRecordingRef.current) { voiceBackendRecordingRef.current.stop(); return; }
    if (voiceRecognitionRef.current) { voiceRecognitionRef.current.stop(); return; }
    const Recognition = getSpeechRecognitionConstructor();
    if (!Recognition || preferBackendVoiceRef.current) {
      try { await startBackendVoiceListening(); }
      finally { voiceRequestRef.current = null; }
      return;
    }
    let gotResult = false;
    let hadError = false;
    const existingText = voiceCommand.trim();
    setVoiceMicMessage(t("assistant.micStarting"));
    try {
      const recognition = createOneShotRecognition(Recognition, {
        onStart: () => {
          setVoiceListening(true);
          setVoiceMicMessage(t("billing.page.micLive"));
        },
        onTranscript: (transcript) => {
          gotResult = true;
          setVoiceCommand(existingText ? `${existingText} ${transcript}` : transcript);
          setVoiceMicMessage(t("billing.page.micCapturedOnce"));
        },
        onError: (message, variant, error) => {
          hadError = true;
          if (error === "network" || error === "service-not-allowed") preferBackendVoiceRef.current = true;
          setVoiceMicMessage(message);
          toast({ title: t("billing.page.micIssue"), description: message, variant });
        },
        onEnd: () => {
          setVoiceListening(false);
          voiceRecognitionRef.current = null;
          if (!hadError) setVoiceMicMessage(t(gotResult ? "billing.page.micCaptured" : "billing.page.micNothingCaptured"));
        },
      }, speechRecognitionLocale(language));
      voiceRecognitionRef.current = recognition;
      recognition.start();
    } catch (error) {
      setVoiceListening(false);
      voiceRecognitionRef.current = null;
      const message = backendTranscriptionErrorMessage(error);
      setVoiceMicMessage(message);
      toast({ title: t("billing.page.micCouldNotStart"), description: message, variant: "destructive" });
    }
  }

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ command?: string }>).detail;
      const command = detail?.command?.trim();
      if (!command) return;
      setVoiceCommand(command);
      setVoiceMicMessage(t("billing.page.voiceAssistantSent"));
      window.setTimeout(() => parseVoiceDraft(command), 50);
    };
    window.addEventListener("kirana:voice-billing-command", handler);
    return () => window.removeEventListener("kirana:voice-billing-command", handler);
  }, [products.data, productSearchIndex]);

  function protectGuestLine(lineKey?: string) {
    const protectedLine = cart.find((item) => (!lineKey || cartItemKey(item) === lineKey) && (item.guestSnapshot || item.guestOrderId || item.guestOrderLineId));
    if (!protectedLine) return false;
    toast({ title: t("billing.page.guestOrderProtected"), description: t("billing.page.guestOrderProtectedHelp"), variant: "destructive" });
    return true;
  }

  function updateQty(lineKey: string, nextQuantity: number) {
    if (protectGuestLine(lineKey)) return;
    setCart((previous) => previous
      .map((item) => {
        if (cartItemKey(item) !== lineKey) return item;
        const quantity = Math.max(0, roundQuantity(nextQuantity));
        if (item.manualRate || item.isCustom) return { ...item, quantity };
        const priced = resolveLine(item.product, quantity, item.sellingUnit);
        return { ...item, quantity, rate: priced.rate, pricing: priced.pricing };
      })
      .filter((item) => item.quantity > 0));
  }

  function updateRate(lineKey: string, nextRate: number) {
    if (protectGuestLine(lineKey)) return;
    setCart((previous) => previous.map((item) => cartItemKey(item) === lineKey ? { ...item, rate: Math.max(0, roundMoney(nextRate)), manualRate: true } : item));
  }

  function updateLineDiscount(lineKey: string, nextDiscount: number) {
    if (protectGuestLine(lineKey)) return;
    setCart((previous) => previous.map((item) => {
      if (cartItemKey(item) !== lineKey) return item;
      const clamped = Math.min(Math.max(0, roundMoney(nextDiscount)), cartItemGross(item));
      return { ...item, lineDiscount: clamped > 0 ? clamped : undefined };
    }));
  }

  function updateLineNote(lineKey: string, nextNote: string) {
    if (protectGuestLine(lineKey)) return;
    setCart((previous) => previous.map((item) => {
      if (cartItemKey(item) !== lineKey) return item;
      const trimmed = nextNote.trim().slice(0, 200);
      return { ...item, note: trimmed || undefined };
    }));
  }

  /**
   * Pin this line to a batch, or hand it back to FEFO.
   *
   * The chosen batch is part of the line's identity (cartItemKey), so this
   * rewrites the key. Matching on the OLD key first is therefore required —
   * after the change the line no longer answers to the key that was clicked.
   */
  function updateLineBatch(lineKey: string, batch?: SellableBatch) {
    if (protectGuestLine(lineKey)) return;
    setCart((previous) => previous.map((item) => (
      cartItemKey(item) === lineKey ? { ...item, batch } : item
    )));
  }

  function updateUnit(lineKey: string, unitCode: string) {
    if (protectGuestLine(lineKey)) return;
    setCart((previous) => {
      const current = previous.find((item) => cartItemKey(item) === lineKey);
      if (!current) return previous;
      const sellingUnit = activeSellingUnits(current.product).find((candidate) => candidate.unitCode === unitCode);
      if (!sellingUnit) return previous;
      const priced = resolveLine(current.product, current.quantity, sellingUnit);
      const updated: CartItem = { ...current, unit: sellingUnit.name, sellingUnit, rate: priced.rate, pricing: priced.pricing, manualRate: false };
      const updatedKey = cartItemKey(updated);
      const collision = previous.find((item) => cartItemKey(item) === updatedKey && cartItemKey(item) !== lineKey);
      if (!collision) {
        return previous.map((item) => cartItemKey(item) === lineKey ? updated : item);
      }
      const quantity = roundQuantity(collision.quantity + updated.quantity);
      const mergedPrice = collision.manualRate ? undefined : resolveLine(collision.product, quantity, collision.sellingUnit);
      return previous
        .filter((item) => cartItemKey(item) !== lineKey)
        .map((item) => cartItemKey(item) === updatedKey
          ? { ...item, quantity, rate: collision.manualRate ? collision.rate : mergedPrice?.rate ?? collision.rate, pricing: collision.manualRate ? collision.pricing : mergedPrice?.pricing }
          : item);
    });
  }

  function removeItem(lineKey: string) {
    if (protectGuestLine(lineKey)) return;
    // Read the line before the update rather than inside the updater: React
    // re-invokes state updaters under StrictMode, and a side effect in there
    // would count the removal twice.
    const removed = cart.find((item) => cartItemKey(item) === lineKey);
    if (removed && !removed.isCustom) {
      trackEvent(ACTIVITY_EVENTS.PRODUCT_REMOVED_FROM_BILL, { productId: removed.product.id, productName: removed.product.name });
    }
    setCart((previous) => previous.filter((item) => cartItemKey(item) !== lineKey));
  }

  async function readCartLineFromScale(lineKey: string, billingUnit: string) {
    const printer = getPrinterConfigSync();
    if (printer.connection !== "bridge") {
      toast({ title: t("billing.page.connectScale"), description: t("billing.page.connectScaleDetail"), variant: "destructive" });
      return;
    }
    if (!isScaleBillingUnit(billingUnit)) {
      toast({ title: t("billing.page.scaleUnitUnsupported"), description: t("billing.page.scaleUnitUnsupportedDetail", { unit: billingUnit }), variant: "destructive" });
      return;
    }
    setScaleReadingLineKey(lineKey);
    try {
      const reading = await readScaleViaHardwareBridge(printer.bridgeUrl);
      const quantity = scaleReadingToBillingQuantity(reading, billingUnit);
      updateQty(lineKey, quantity);
      toast({ title: t("billing.page.scaleApplied"), description: t("billing.page.scaleAppliedDetail", { quantity: quantity.toLocaleString("en-IN", { maximumFractionDigits: 3 }), unit: billingUnit }) });
    } catch (error) {
      toast({ title: t("billing.page.scaleNotApplied"), description: error instanceof Error ? error.message : t("billing.page.scaleCheckBridge"), variant: "destructive" });
    } finally {
      setScaleReadingLineKey(null);
    }
  }

  function validateBeforeConfirm(nextBillType: BillTypeSelection) {
    if (cart.length === 0) {
      toast({ title: t("billing.page.cartEmpty"), description: t("billing.page.cartEmptyDetail"), variant: "destructive" });
      return false;
    }
    if (cart.some((item) => item.quantity <= 0 || item.rate <= 0)) {
      toast({ title: t("billing.page.invalidItem"), description: t("billing.page.invalidItemDetail"), variant: "destructive" });
      return false;
    }
    if (nextBillType === BillInputBillType.gst_invoice && getTaxConfigSync().mode === "none") {
      toast({ title: t("billing.page.gstModeRequired"), description: t("billing.page.gstModeRequiredDetail"), variant: "destructive" });
      return false;
    }
    if (totalDiscount > subtotal) {
      toast({ title: t("billing.page.discountTooHigh"), description: t("billing.page.discountTooHighDetail"), variant: "destructive" });
      return false;
    }
    if (effectiveLoyaltyPoints > 0 && !isOnline) {
      toast({ title: t("billing.page.connectToRedeemPoints"), description: t("billing.page.connectToRedeemPointsDetail"), variant: "destructive" });
      return false;
    }
    if (paymentMode === BillPaymentMode.gift_card) {
      if (!isOnline) {
        toast({ title: t("billing.page.connectToRedeemGift"), description: t("billing.page.connectToRedeemGiftDetail"), variant: "destructive" });
        return false;
      }
      if (!giftCardCode || giftCardBalance === null || effectiveGiftCardAmount <= 0) {
        toast({ title: t("billing.page.verifyGiftCard"), description: t("billing.page.verifyGiftCardDetail"), variant: "destructive" });
        return false;
      }
    }
    if (effectiveLoyaltyPoints > 0 && effectiveLoyaltyPoints < Number(loyaltyProgram.data?.minimumRedeemPoints || 0)) {
      toast({ title: t("billing.page.morePointsRequired"), description: t("billing.page.morePointsRequiredDetail", { points: loyaltyProgram.data?.minimumRedeemPoints ?? 0 }), variant: "destructive" });
      return false;
    }
    const needsCustomer = billNeedsCustomer({
      isUdharEntry: nextBillType === BillInputBillType.udhar_entry,
      creditAmount,
      isCreditMode: paymentMode === BillPaymentMode.credit,
      isSplitMode: paymentMode === SPLIT_PAYMENT,
      splitUdharAmount,
    });
    if (needsCustomer && !hasCreditCustomerIdentity) {
      toast({ title: t("billing.page.udharNeedsCustomer"), description: t("billing.page.udharNeedsCustomerDetail"), variant: "destructive" });
      requestSummaryAction("customer");
      return false;
    }
    if (!allowAdvancePayment && paymentMode !== SPLIT_PAYMENT && typeof paidAmount === "number" && paidAmount > grandTotal) {
      toast({ title: t("billing.page.paidMoreThanBill"), description: t("billing.page.paidMoreThanBillDetail"), variant: "destructive" });
      return false;
    }
    if (paymentMode === SPLIT_PAYMENT && splitCash + splitUpi > grandTotal) {
      toast({ title: t("billing.page.splitTooHigh"), description: t("billing.page.splitTooHighDetail"), variant: "destructive" });
      return false;
    }
    return true;
  }

  function makePrintableBill(nextBillType: BillTypeSelection, paid: number, credit: number, payments?: PrintableBill["payments"]): PrintableBill {
    const year = new Date().getFullYear();
    const customerBalance = Number(resolvedCustomerRecord?.udharAmount ?? resolvedCustomerRecord?.totalUdhar);
    return {
      billNo: nextBillType === BillInputBillType.estimate ? `EST-${year}-LOCAL-${Date.now()}` : `LOCAL-${Date.now()}`,
      createdAt: new Date().toISOString(),
      customerName: resolvedCustomerName || "Walk-in",
      customerMobile: resolvedCustomerMobile || undefined,
      buyerGstin: resolvedBuyerGstin || undefined,
      buyerStateCode: resolvedBuyerStateCode || undefined,
      buyerAddress: resolvedBuyerAddress || undefined,
      items: cart,
      subtotal,
      discount: totalDiscount,
      roundOff: roundOffAmount,
      total: grandTotal,
      paid,
      credit,
      previousUdhar: resolvedCustomerRecord && Number.isFinite(customerBalance) ? customerBalance : undefined,
      paymentMode,
      billType: nextBillType,
      payments,
      shop: {
        name: shop?.name ?? "Artha",
        address: shop?.address ?? null,
        city: shop?.city ?? null,
        phone: shop?.phone ?? user?.mobile ?? null,
        gstNumber: shop?.gstNumber ?? null,
        cashierName: user?.name ?? null,
      },
      copyLabel: nextBillType === BillInputBillType.estimate ? t("billing.page.estimateCopy") : t("billing.page.originalCustomerCopy"),
    };
  }

  function billingSensitiveApprovalCovers(
    actions: BillingSensitiveAction[],
    nextBillType: BillTypeSelection,
    approval: typeof sensitiveApproval = sensitiveApproval,
  ) {
    if (actions.length === 0) return true;
    const fingerprint = sensitiveApprovalFingerprint(nextBillType);
    return Boolean(
      approval?.ownerPin
      && approval.fingerprint === fingerprint
      && actions.every((action) => approval.actions.includes(action)),
    );
  }

  function sensitiveApprovalFingerprint(nextBillType: BillTypeSelection) {
    return billingSensitiveApprovalFingerprint(cart, safeDiscount, effectiveLoyaltyPoints, creditLimitBreach(resolvedCustomerRecord, creditForBillType(nextBillType)));
  }

  function requiredBillingSensitiveActions(nextBillType: BillTypeSelection): BillingSensitiveAction[] {
    const actions: BillingSensitiveAction[] = [];
    // The counter prompts early for good UX; the server independently derives
    // the same actions from catalogue and money data and cannot be switched off.
    const isLargeDiscount = billingDiscountApprovalSummary(cart, safeDiscount).requiresApproval;
    if (isLargeDiscount && isActionProtected("largeDiscount")) actions.push("large_discount");
    const hasBelowMinimumRate = cart.some(lineNeedsOwnerApproval);
    if (hasBelowMinimumRate && isActionProtected("sellBelowMin")) actions.push("selling_below_minimum_price");
    if (effectiveLoyaltyPoints > 0) actions.push("loyalty_redemption"); // server-enforced on redeem
    if (creditLimitBreach(resolvedCustomerRecord, creditForBillType(nextBillType))) actions.push("credit_limit_exceeded");
    return actions;
  }

  /** Says which rule stopped the bill; the owner is approving that, not a formality. */
  function sensitiveApprovalDescription() {
    if (!sensitivePinOpen) return undefined;
    const nextBillType = pendingSensitiveBillType ?? billType;
    const breach = creditLimitBreach(resolvedCustomerRecord, creditForBillType(nextBillType));
    const rupees = (value: number) => value.toLocaleString("en-IN");
    return [
      breach ? t("billing.page.creditLimitDetail", { name: resolvedCustomerName, limit: rupees(breach.limit), balance: rupees(breach.balance), next: rupees(breach.nextBalance) }) : "",
      requiredBillingSensitiveActions(nextBillType).some((action) => action !== "credit_limit_exceeded")
        ? t("billing.page.ownerApprovalDetail", { amount: LARGE_DISCOUNT_MIN_AMOUNT, percent: LARGE_DISCOUNT_MIN_PERCENT })
        : "",
    ].filter(Boolean).join(" ");
  }

  function handleConfirm(
    overrideBillType?: BillTypeSelection,
    printDecision?: boolean,
    approvalOverride?: NonNullable<typeof sensitiveApproval>,
  ) {
    // Block taps/shortcuts in the same frame, before React renders pending state.
    //
    // Silently, because a double-tap is not worth a message — the button is
    // already showing its spinner. But only while the lock is fresh: one held
    // for seconds is not a second tap, it is a commit that never settled, and
    // leaving it set turns the till's main action into a button that does
    // nothing and says nothing. Let a stale one go and take the tap.
    if (billingCommitLockRef.current && Date.now() - billingCommitLockAtRef.current > STALE_BILLING_LOCK_MS) {
      billingCommitLockRef.current = false;
    }
    if (openBillTransitionLockRef.current && Date.now() - openBillTransitionLockAtRef.current > STALE_BILLING_LOCK_MS) {
      openBillTransitionLockRef.current = false;
    }
    if (billingCommitLockRef.current || openBillTransitionLockRef.current) return;
    if (!newBillingFeature.allowed) {
      toast({ title: t("billing.page.billingLocked"), description: newBillingFeature.reason, variant: "destructive" });
      return;
    }
    if (!createBillPermission.allowed) {
      toast({ title: t("billing.page.permissionDenied"), description: createBillPermission.reason, variant: "destructive" });
      return;
    }
    if (safeDiscount > 0 && !applyDiscountPermission.allowed) {
      toast({ title: t("billing.page.discountNotAllowed"), description: applyDiscountPermission.reason, variant: "destructive" });
      return;
    }
    if (appliedOffer && Math.abs(appliedOffer.subtotal - subtotal) > 0.005) {
      toast({ title: t("billing.page.reapplyCoupon"), description: t("billing.page.couponStale"), variant: "destructive" });
      return;
    }
    if (appliedOffer && safeDiscount + 0.005 < appliedOffer.discount) {
      toast({ title: t("billing.page.reapplyCoupon"), description: t("billing.page.couponMismatch"), variant: "destructive" });
      return;
    }
    const nextBillType = overrideBillType ?? billType;
    const isUdharEntry = nextBillType === BillInputBillType.udhar_entry;

    if (!validateBeforeConfirm(nextBillType)) return;
    const brokenGuestLine = cart.find((item) => {
      const hasGuestMarker = Boolean(item.guestSnapshot || item.guestOrderId || item.guestOrderLineId);
      return hasGuestMarker && (!item.guestOrderId || !item.guestOrderLineId);
    });
    if (brokenGuestLine) {
      toast({
        title: t("billing.page.guestOrderSyncBlocked"),
        description: t("billing.page.guestOrderSyncBlockedHelp"),
        variant: "destructive",
      });
      return;
    }
    if (upiTenderPaise > 0 && retailPaymentReadiness.data?.confirmationRequired && !retailPaymentVerified) {
      toast({ title: t("billing.page.verifyUpiPayment"), description: t("billing.page.providerRequired"), variant: "destructive" });
      return;
    }
    const manualUpiReference = normalizeUpiReference(upiReference);
    if (upiTenderPaise > 0 && !retailPaymentVerified && manualUpiReference.length > 0 && manualUpiReference.length < 6) {
      toast({ title: t("billing.pay.upi.utrLabel"), description: t("billing.pay.upi.utrInvalid"), variant: "destructive" });
      return;
    }

    if (negativeStockWarnings.length > 0) {
      const first = negativeStockWarnings[0];
      toast({
        title: t("billing.page.negativeStockTitle"),
        description: t("billing.page.negativeStockDetail", {
          product: first.productName,
          available: first.available,
          requested: first.requested,
          after: first.after,
          unit: first.unit,
        }),
      });
    }

    /**
     * Anything this trade wants said before the money is taken.
     *
     * Deferred like the printer question below: the check is asynchronous, so
     * the first pass starts it and returns, and the answer either re-enters
     * this function or opens a dialog that does.
     */
    const acknowledged = settleAckRef.current?.billId === activeBillId
      && settleAckRef.current.lines === cart.length;
    if (!acknowledged) {
      void firstSettleWarning({ billId: activeBillId, tableId: activeTableId, cart, slotValues: billingSlotValues, online: isOnline, businessType }).then((warning) => {
        if (warning) {
          setSettleWarning({ warning, billType: overrideBillType, printDecision, approval: approvalOverride });
          return;
        }
        settleAckRef.current = { billId: activeBillId, lines: cart.length };
        handleConfirm(overrideBillType, printDecision, approvalOverride);
      });
      return;
    }

    const sensitiveActions = requiredBillingSensitiveActions(nextBillType);
    const effectiveSensitiveApproval = approvalOverride ?? sensitiveApproval;
    if (sensitiveActions.length > 0 && !billingSensitiveApprovalCovers(sensitiveActions, nextBillType, effectiveSensitiveApproval)) {
      setPendingSensitiveBillType(nextBillType);
      setSensitivePinOpen(true);
      return;
    }

    const printerConfig = getPrinterConfigSync();
    if (printerConfig.autoPrint && printerConfig.askBeforePrint && printDecision === undefined) {
      setPendingPrintBillType(nextBillType);
      setPrintConfirmOpen(true);
      return;
    }

    const paid = isUdharEntry ? 0 : effectivePaidAmount;
    const cappedPaidForCredit = Math.min(paid, grandTotal);
    const remainingCredit = isUdharEntry ? grandTotal : roundMoney(Math.max(0, grandTotal - cappedPaidForCredit));

    const payments = paymentMode === SPLIT_PAYMENT
      ? [
          ...(splitCash > 0 ? [{ mode: BillPaymentMode.cash, amount: splitCash }] : []),
          ...(splitUpi > 0 ? [{ mode: BillPaymentMode.upi, amount: splitUpi, ...(retailPaymentVerified ? { retailPaymentIntentId: verifiedRetailPayment?.intentId } : manualUpiReference ? { upiReference: manualUpiReference } : {}) }] : []),
          ...(remainingCredit > 0 ? [{ mode: BillPaymentMode.credit, amount: remainingCredit }] : []),
        ]
      : paymentMode === BillPaymentMode.credit || isUdharEntry
        ? [{ mode: BillPaymentMode.credit, amount: grandTotal }]
        : paymentMode === BillPaymentMode.gift_card
          ? [
              { mode: BillPaymentMode.gift_card, amount: effectiveGiftCardAmount, giftCardCode },
              ...(grandTotal - effectiveGiftCardAmount > 0 ? [{ mode: BillPaymentMode.cash, amount: roundMoney(grandTotal - effectiveGiftCardAmount) }] : []),
            ]
        : [
            ...(paid > 0 ? [{
              mode: paymentMode,
              amount: paid,
              ...(paymentMode === BillPaymentMode.upi && retailPaymentVerified ? { retailPaymentIntentId: verifiedRetailPayment?.intentId } : {}),
              ...(paymentMode === BillPaymentMode.upi && !retailPaymentVerified && manualUpiReference ? { upiReference: manualUpiReference } : {}),
              ...(paymentMode === BillPaymentMode.bank && cardPaymentApproved ? { retailPaymentIntentId: approvedCardPayment?.intentId } : {}),
            }] : []),
            ...(remainingCredit > 0 ? [{ mode: BillPaymentMode.credit, amount: remainingCredit }] : []),
          ];

    const printable = makePrintableBill(nextBillType, paid, remainingCredit, payments);
    pendingReceiptRef.current = printable;
    pendingAutoPrintRef.current = null;

    if (getPrinterConfigSync().autoPrint) {
      if (printDecision !== false) {
        const popup = window.open("", "_blank", "width=460,height=760");
        if (popup) {
          pendingAutoPrintRef.current = { popup, printable };
          writeBillingReceiptPendingWindow(popup, printable);
        } else {
          toast({ title: t("billing.page.printBlocked"), description: t("billing.page.popupsBlockedSave"), variant: "destructive" });
        }
      }
    }

    billingCommitLockRef.current = true;
    billingCommitLockAtRef.current = Date.now();
    confirmBill.mutate({
      // A trade's control can ask for the bill to be saved on the server rather
      // than queued — billing does not know which trade, or why.
      requiresOnline: activeBillingSlots.some((slot) => slot.requiresOnline === true),
      data: {
        // Both local and online saves preserve this identity through retries.
        // A fresh id is set only after success, so distinct sales never collide.
        clientBillId: activeBillId,
        billType: nextBillType,
        gstMode: getTaxConfigSync().mode,
        // Ride the round-off setting with the bill so the offline validator and the
        // server round the total the same way this counter just did (and payments reconcile).
        // Coerced hard: these three flags are the only booleans the bill schema (local AND
        // server) accepts, and each is sourced from persisted/synced JSON that a stray
        // number can poison — which blocks the save outright with a Zod type error.
        roundOff: roundOffEnabled === true,
        customerId: resolvedCustomerId || undefined,
        customerName: resolvedCustomerName || "Walk-in",
        customerMobile: resolvedCustomerMobile || undefined,
        buyerGstin: resolvedBuyerGstin || undefined,
        buyerStateCode: resolvedBuyerStateCode || undefined,
        buyerAddress: resolvedBuyerAddress || undefined,
        discount: safeDiscount,
        discountReason: safeDiscount > 0 ? discountReason.trim() || undefined : undefined,
        offerId: appliedOffer?.id,
        offerCode: appliedOffer?.code,
        offerDiscount: appliedOffer?.discount,
        loyaltyPointsToRedeem: effectiveLoyaltyPoints > 0 ? effectiveLoyaltyPoints : undefined,
        actualAmount: grandTotal,
        buyerPaidAmount: paid,
        waivedAmount: 0,
        allowAdvancePayment: allowAdvancePayment === true,
        advanceAmount,
        prescriptionId: (billingSlotValues.prescriptionId as { id?: string } | undefined)?.id,
        items: prepareBillingItems(activeBillingSlots, billingSlotValues, cart.map((item) => ({
          guestOrderId: item.guestOrderId,
          guestOrderLineId: item.guestOrderLineId,
          productId: item.isCustom ? undefined : item.product.id,
          inventoryLotId: item.batch?.id,
          sellingUnitId: item.sellingUnit?.id,
          sellingUnitCode: item.sellingUnit?.unitCode,
          sellingUnitLabel: item.sellingUnit?.name ?? item.unit,
          conversionToBase: item.sellingUnit?.conversionToBase,
          name: item.product.name,
          quantity: item.quantity,
          enteredUnit: item.unit,
          // The one place add-on money enters the money path. Everything
          // downstream — net, GST, totals, the server's recompute and the
          // assurance rules — sees a unit rate and needs no knowledge of add-ons.
          // The dish's own rate is what the MRP ceiling and the pricing engine
          // reasoned about, and it stays that way above this line.
          ratePerRateUnit: roundMoney(item.rate + addonUnitPrice(item.addons)),
          baseRatePerRateUnit: roundMoney(item.rate),
          addons: item.addons?.length ? item.addons : undefined,
          lineDiscount: cartItemLineDiscount(item),
          note: item.note?.trim() || undefined,
          originalUnitPrice: item.pricing?.originalUnitPrice,
          appliedPricingRuleId: item.pricing?.appliedRuleId ?? undefined,
          appliedPricingRuleType: item.pricing?.appliedRuleType,
          pricingExplanation: item.pricing?.explanation,
          pricingConfidence: item.pricing?.confidence,
          pricingCalculationVersion: item.pricing?.calculationVersion,
          wasPriceOverridden: item.manualRate === true,
          gstRate: item.product.gstRate ?? 0,
          hsn: item.product.hsn ?? undefined,
        })), { online: isOnline }),
        payments,
        ownerPin: sensitiveActions.length > 0 ? effectiveSensitiveApproval?.ownerPin : undefined,
        reason: sensitiveActions.length > 0 ? effectiveSensitiveApproval?.reason : undefined,
        sensitiveActions,
      },
    });
  }
  handleConfirmRef.current = handleConfirm;

  // Snapshot the bill currently in the workspace as an open-bills entry (keyed by activeBillId).
  function serializeActiveBill(): HeldBill {
    return {
      id: activeBillId,
      billingSlotValues,
      handoffSource,
      tableId: activeTableId,
      sourceOrderId,
      sourceOrderFingerprint,
      label: `${resolvedCustomerName || t("billing.page.walkIn")} • ₹${grandTotal.toLocaleString("en-IN")} • ${cart.length === 1 ? t("billing.cart.itemCountOne", { count: cart.length }) : t("billing.cart.itemCountMany", { count: cart.length })}`,
      createdAt: new Date().toISOString(),
      cart,
      discount: safeDiscount,
      discountReason,
      appliedOffer,
      paymentMode,
      billType,
      selectedCustomerId,
      customerName,
      customerMobile,
      paidAmount,
      splitCashAmount,
      splitUpiAmount,
      upiReference,
      allowAdvancePayment,
    };
  }

  function loadBillIntoActive(bill: HeldBill) {
    setActiveBillId(bill.id);
    setActiveTableId(bill.tableId);
    setSourceOrderId(bill.sourceOrderId);
    setSourceOrderFingerprint(bill.sourceOrderFingerprint);
    setCart(bill.cart ?? []);
    setBillingSlotValues(bill.billingSlotValues ?? {});
    setHandoffSource(bill.handoffSource);
    setDiscount(bill.discount ?? 0);
    setDiscountReason(bill.discountReason ?? "");
    setAppliedOffer(bill.appliedOffer ?? null);
    setPaymentMode(bill.paymentMode ?? BillPaymentMode.cash);
    setBillType(bill.billType ?? BillInputBillType.normal_sale);
    setSelectedCustomerId(bill.selectedCustomerId ?? "walk_in");
    setCustomerName(bill.customerName ?? "");
    setCustomerMobile(bill.customerMobile ?? "");
    setPaidAmount(bill.paidAmount ?? "");
    setSplitCashAmount(bill.splitCashAmount ?? "");
    setSplitUpiAmount(bill.splitUpiAmount ?? "");
    setUpiReference(normalizeUpiReference(bill.upiReference));
    setAllowAdvancePayment(bill.allowAdvancePayment === true);
    setDraftRestored(Boolean(bill.cart?.length));
  }

  const splitBlocked = Boolean(loyaltyPointsToRedeem || giftCardCode || giftCardLoading ||
    verifiedRetailPayment || approvedCardPayment || retailQrCheckout || retailPaymentLoading ||
    cardTerminalCharge || cardTerminalLoading || cardTerminalAttemptRef.current);

  async function detachGuest(quantities: number[]) {
    if (splitBlocked || openBillTransitionLockRef.current || billingCommitLockRef.current) return t("billing.guest.splitBlocked");
    const source = serializeActiveBill();
    const split = splitGuestBill(heldBills, source, quantities, newBillId(),
      [customerName, t("billing.guest.guest")].filter(Boolean).join(" · "), t("billing.guest.rest"));
    if (!split) return t("billing.guest.splitFull");

    openBillTransitionLockRef.current = true;
    openBillTransitionLockAtRef.current = Date.now();
    setOpenBillTransitionPending(true);
    try {
      const ready = await canDetachGuest({ billId: source.id, tableId: source.tableId,
        cart, slotValues: billingSlotValues, online: isOnline, businessType }).catch(() => false);
      if (!ready) return t("billing.guest.sendFirst");
      await commitBillingWorkspace(offlineDB, split.snapshot, snapshot => {
        billingDraftCache = snapshot.activeDraft;
        setHeldBills(snapshot.heldBills);
        loadBillIntoActive(split.active);
      });
      return null;
    } catch {
      return t("billing.page.openBillSaveFailedDetail");
    } finally {
      openBillTransitionLockRef.current = false;
      setOpenBillTransitionPending(false);
    }
  }

  // Save the workspace bill back into the open-bills set — but only if it has items, so empty
  // bills aren't littered around.
  async function newBill(): Promise<boolean> {
    if (openBillTransitionLockRef.current || billingCommitLockRef.current) return false;

    const nextActiveBillId = newBillId();
    const transition = prepareNewBillWorkspace(
      heldBills,
      cart.length > 0 ? serializeActiveBill() : null,
      nextActiveBillId,
    );
    if (!transition.ok) {
      toast({
        title: t("billing.page.openBillLimitReached"),
        description: t("billing.page.openBillLimitReachedDetail"),
        variant: "destructive",
      });
      return false;
    }
    openBillTransitionLockRef.current = true;
    openBillTransitionLockAtRef.current = Date.now();
    setOpenBillTransitionPending(true);
    try {
      await commitBillingWorkspace(offlineDB, transition.snapshot, (snapshot) => {
        billingDraftCache = snapshot.activeDraft;
        setHeldBills(snapshot.heldBills);
        resetCurrentBill();
        setActiveBillId(nextActiveBillId);
        setMobileCheckoutOpen(false);
      });
      return true;
    } catch {
      toast({
        title: t("billing.page.openBillSaveFailed"),
        description: t("billing.page.openBillSaveFailedDetail"),
        variant: "destructive",
      });
      return false;
    } finally {
      openBillTransitionLockRef.current = false;
      setOpenBillTransitionPending(false);
    }
  }

  // Explicit "Hold" button: save the current bill and clear the workspace.
  async function holdCurrentBill(): Promise<void> {
    if (cart.length === 0) {
      toast({ title: t("billing.page.nothingToHold"), description: t("billing.page.nothingToHoldDetail") });
      return;
    }
    if (await newBill()) {
      toast({ title: t("billing.page.billHeld"), description: t("billing.page.billHeldDetail") });
    }
  }

  // Switch only after the target draft and remaining parked set are durable.
  // Removing the target before parking the current bill avoids cap eviction.
  async function resumeHeldBill(id: string): Promise<void> {
    if (openBillTransitionLockRef.current || billingCommitLockRef.current) return;
    const transition = prepareResumeBillWorkspace(
      heldBills,
      cart.length > 0 ? serializeActiveBill() : null,
      id,
    );
    if (!transition.ok) return;

    openBillTransitionLockRef.current = true;
    openBillTransitionLockAtRef.current = Date.now();
    setOpenBillTransitionPending(true);
    try {
      await commitBillingWorkspace(offlineDB, transition.snapshot, (snapshot) => {
        billingDraftCache = snapshot.activeDraft;
        setHeldBills(snapshot.heldBills);
        loadBillIntoActive(transition.target);
      });
    } catch {
      toast({
        title: t("billing.page.openBillSwitchFailed"),
        description: t("billing.page.openBillSwitchFailedDetail"),
        variant: "destructive",
      });
    } finally {
      openBillTransitionLockRef.current = false;
      setOpenBillTransitionPending(false);
    }
  }

  function clearCartWithConfirmation() {
    if (protectGuestLine()) return;
    if (cart.length === 0) return;
    setClearConfirmOpen(true);
  }

  function executeClearCart() {
    if (billingCommitLockRef.current) return;
    if (protectGuestLine()) { setClearConfirmOpen(false); return; }
    setClearConfirmOpen(false);
    setMobileCheckoutOpen(false);
    resetCurrentBill();
    clearBillingDraft();
    toast({ title: t("billing.page.cartCleared"), description: t("billing.page.cartClearedDetail") });
  }

  function printBillSnapshot(snapshot = lastPrintableBill ?? makePrintableBill(billType, effectivePaidAmount, creditAmount)) {
    const popup = window.open("", "_blank", "width=460,height=760");
    if (!popup) {
      toast({ title: t("billing.page.printBlocked"), description: t("billing.page.popupsBlocked"), variant: "destructive" });
      return;
    }
    writeBillingReceiptWindow(popup, snapshot, { autoPrint: true });
  }

  async function shareLastBillOnWhatsapp() {
    const snapshot = lastPrintableBill ?? makePrintableBill(billType, effectivePaidAmount, creditAmount);
    const shareInput: BillShareInput = {
      shopName: snapshot.shop?.name ?? t("billing.page.defaultShopName"),
      shopLocation: [snapshot.shop?.city, snapshot.shop?.address].filter(Boolean)[0] as string | undefined,
      billNo: snapshot.billNo,
      dateIso: snapshot.createdAt,
      items: snapshot.items.map((it) => ({
        name: it.product?.name ?? "Item",
        quantity: it.quantity,
        rate: it.rate,
        lineTotal: roundMoney(it.quantity * it.rate),
      })),
      total: snapshot.total,
      paid: snapshot.paid,
      credit: snapshot.credit,
      paymentMode: derivePaymentModeLabel(snapshot.payments, snapshot.credit, snapshot.total),
      customerName: snapshot.customerName,
      customerMobile: snapshot.customerMobile,
      previousUdhar: snapshot.previousUdhar,
      showPreviousUdhar: getPrinterConfigSync().showPreviousUdhar,
      showGst: getPrinterConfigSync().showGstBreakup,
    };
    if (snapshot.billId) {
      const printer = getPrinterConfigSync();
      const result = await deliverBillWhatsapp({ billId: snapshot.billId, idempotencyKey: crypto.randomUUID(), input: shareInput, showGst: printer.showGstBreakup, showPreviousUdhar: printer.showPreviousUdhar });
      toast({ title: result.queued ? "WhatsApp queued" : result.state === "sent_via_api" ? "WhatsApp sent" : "Opened in WhatsApp", description: result.queued ? "It will be delivered once this device reconnects." : undefined });
      return;
    }
    const { targetedCustomer } = shareBillOnWhatsapp(shareInput);
    toast({
      title: t("billing.page.openingWhatsapp"),
      description: targetedCustomer ? "Ready to send to the customer's number." : t("billing.page.pickAChat"),
    });
  }

  const startSummaryResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    summaryResizeRef.current = { startX: event.clientX, startWidth: summaryWidth };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  useEffect(() => {
    const onMouseMove = (event: MouseEvent) => {
      if (!summaryResizeRef.current) return;
      const delta = summaryResizeRef.current.startX - event.clientX;
      const nextWidth = clampBillSummaryWidth(summaryResizeRef.current.startWidth + delta);
      setSummaryWidth(nextWidth);
    };
    const onMouseUp = () => {
      if (!summaryResizeRef.current) return;
      summaryResizeRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, []);

  useEffect(() => {
    localStorage.setItem(BILL_SUMMARY_WIDTH_KEY, String(summaryWidth));
  }, [summaryWidth]);

  function requestSummaryAction(action: "discount" | "coupon" | "customer") {
    if (window.matchMedia("(max-width: 1023px)").matches) setMobileCheckoutOpen(true);
    window.dispatchEvent(new CustomEvent("kirana:billing-summary-action", { detail: { action } }));
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!draftHydrated || billingCommitLockRef.current || document.querySelector("[data-counter-editor]")) return;
      if (event.repeat) return;
      // Settings → Advanced → Keyboard shortcuts. Escape-to-clear stays on
      // because it is a browser convention, not an app hotkey.
      if (!keyboardShortcutsEnabled() && event.key !== "Escape") return;
      if (event.key === "Escape" && search) {
        event.preventDefault();
        setSearch("");
        return;
      }
      if (event.key === "F2") {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (event.key === "F4") {
        event.preventDefault();
        requestSummaryAction("discount");
        return;
      }
      if (event.key === "F6") {
        event.preventDefault();
        requestSummaryAction("customer");
        return;
      }
      if (event.key === "F9" && cart.length > 0) {
        event.preventDefault();
        void holdCurrentBill();
        return;
      }
      if ((event.key === "F12" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s")) && cart.length > 0) {
        event.preventDefault();
        void handleConfirm();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  /**
   * What actually belongs in the counter's open-bills strip.
   *
   * Two things were being shown that are not separate bills. The active bill was
   * prepended AND listed again from `heldBills` — `openTableInBilling` leaves a
   * table's tab in the held set on purpose (the floor screen reads it from there),
   * unlike `resumeHeldBill`, which lifts it out. One table, two identical chips.
   *
   * And a seated table's tab is not a bill standing at the counter. It belongs to
   * the floor screen until somebody asks to settle it, which is what "Open order"
   * is for: that makes the tab active, and an active bill is a chip again. Leaving
   * every seated table in the strip meant a guest ordering a second round silently
   * changed a total the cashier might be reading at that moment.
   */
  const counterBills = heldBills.filter((entry) => entry.id !== activeBillId && !entry.tableId);

  if (!draftHydrated) return (
    <div className="mx-auto flex max-w-lg flex-col items-start gap-3 p-5" role={draftLoadError ? "alert" : "status"}>
      <h1 className="text-lg font-bold">{t(draftLoadError ? "billing.assistant.recoveryFailed" : "billing.assistant.recovering")}</h1>
      <p className="text-sm leading-6 text-slate-600">{t(draftLoadError ? "billing.assistant.recoveryFailedDetail" : "billing.assistant.recoveringDetail")}</p>
      {draftLoadError ? <Button className="min-h-11" onClick={() => setDraftLoadAttempt(value => value + 1)}>{t("billing.assistant.retryRecovery")}</Button> : <Loader2 className="animate-spin" aria-hidden="true" />}
    </div>
  );

  return (
    <fieldset disabled={confirmBill.isPending} aria-busy={confirmBill.isPending} className="min-w-0 min-h-[calc(100dvh-var(--app-mobile-topbar-height)-var(--app-mobile-nav-height))] border-0 bg-white p-0 lg:h-[calc(100dvh-var(--app-desktop-topbar-height)-var(--app-banner-height))] lg:min-h-0 lg:overflow-hidden">
      <div className="flex min-h-full flex-col gap-3 px-2.5 py-2.5 pb-[calc(var(--app-mobile-fixed-action-height)+2rem)] sm:px-3 sm:py-3 sm:pb-[calc(var(--app-mobile-fixed-action-height)+2rem)] lg:h-full lg:flex-row lg:gap-4 lg:px-4 lg:pb-3">
      {/* ── LEFT PANEL: product search + grid ── */}
      <div className="flex min-w-0 flex-1 flex-col overflow-visible lg:min-h-0 lg:overflow-hidden">
        {(counterBills.length > 0 || cart.length > 0) && (
          <OpenBillsBar
            bills={[
              { id: activeBillId, name: resolvedCustomerName || t("billing.page.walkIn"), itemCount: cart.length, active: true },
              ...counterBills.map((entry): OpenBillChip => ({ id: entry.id, name: entry.customerName?.trim() || t("billing.page.walkIn"), itemCount: entry.cart?.length ?? 0, active: false, stale: isHeldBillStale(entry), ageLabel: formatHeldBillAge(entry) })),
            ]}
            onSwitch={resumeHeldBill}
            onNew={newBill}
            busy={openBillTransitionPending || confirmBill.isPending}
          />
        )}
        {cart.length === 0 && lastBillNo && lastPrintableBill && (
          <div className="mx-3 mb-2 flex shrink-0 items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-3 lg:hidden">
            <div role="status" className="min-w-0 text-emerald-800">
              <p className="text-xs font-bold">{t("billing.summary.billSavedSafely")}</p>
              <p className="break-all text-sm font-semibold">{billNumberLabel(lastBillNo, t)}</p>
            </div>
            <Button variant="outline" className="min-h-11 shrink-0" onClick={() => setMobileCheckoutOpen(true)}>
              {t("chrome.savedBillActions")}
            </Button>
          </div>
        )}
        <BillingSearch
          railAction={<BillingOrderQrButton />}
          isOnline={isOnline}
          draftRestored={draftRestored}
          cartLength={cart.length}
          onHideDraftRestored={() => setDraftRestored(false)}
          search={search}
          onSearchChange={setSearch}
          searchInputRef={searchInputRef}
          productsLoading={products.isLoading || products.isFetching}
          productsError={products.isError ? products.error.message : undefined}
          onRetryProducts={() => { void products.refetch(); }}
          counter={counter}
          pins={pins}
          catalogue={productById}
          filteredProducts={filteredProducts}
          searchSettled={searchSettled}
          allProducts={allProducts}
          onAddProduct={(product, sellingUnit) => addToCart(product, sellingUnit, { quantity: quantityToAdd ?? undefined })}
          typedQuantity={quantityToAdd}
          onBindBarcode={bindScannedBarcode}
          onCreateProductWithBarcode={createProductForScannedBarcode}
          categories={categories}
          selectedCategory={selectedCategory}
          onSelectedCategoryChange={chooseCategory}
          voiceVisible={voiceVisible}
          onToggleVoice={() => setVoiceVisible((v) => !v)}
          recentProducts={recentProducts}
          suggestedProducts={nextSuggestion.products}
          suggestionReason={nextSuggestion.reason}
          searchSuggestions={searchSuggestions}
          trendingProductIds={trendingIds}
          onHoldBill={holdCurrentBill}
          onApplyDiscount={() => requestSummaryAction("discount")}
          onApplyCoupon={() => requestSummaryAction("coupon")}
          onChooseCustomer={() => requestSummaryAction("customer")}
        />
        {voiceVisible && (
          <div className="shrink-0 border-t">
            <BillingVoicePanel
              voiceCommand={voiceCommand}
              onVoiceCommandChange={setVoiceCommand}
              voiceListening={voiceListening}
              voiceMicMessage={voiceMicMessage}
              voiceDraft={voiceDraft}
              onStartVoiceListening={() => void startVoiceListening()}
              onParseVoiceDraft={() => parseVoiceDraft()}
              onAddVoiceDraftToCart={addVoiceDraftToCart}
            />
            {assistantCommand ? (
              <BillingAssistantStrip
                command={assistantCommand}
                cart={assistantCartContext}
                onApplyLines={(lines) => {
                  const added = mergeAssistantLines(lines);
                  if (added > 0) setVoiceCommand("");
                  return added;
                }}
                onDismiss={() => setAssistantCommand(null)}
              />
            ) : null}
          </div>
        )}
      </div>

      {/* ── RIGHT PANEL: cart + customer + payment ── */}
      <div
        className={mobileCheckoutOpen
          ? "fixed inset-0 z-[70] flex min-h-0 flex-col bg-[#FAF7F0] lg:static lg:z-auto lg:flex lg:bg-transparent"
          : "hidden lg:static lg:flex lg:min-h-0"}
        role={mobileCheckoutOpen ? "dialog" : undefined}
        aria-modal={mobileCheckoutOpen ? "true" : undefined}
        aria-label={mobileCheckoutOpen ? t(cart.length === 0 && lastBillNo ? "chrome.savedBillActions" : "billing.page.reviewCollectPayment") : undefined}
      >
        <div className="flex h-[68px] shrink-0 items-center justify-between border-b border-[#E5DFD1] bg-white px-4 lg:hidden">
          <div>
            <p className="text-[11px] font-black uppercase tracking-[0.14em] text-[#7C7566]">{t("billing.page.checkout")}</p>
            <h2 className="font-display text-[19px] font-black text-[var(--brand-ink)]">{cart.length === 0 && lastBillNo ? billNumberLabel(lastBillNo, t) : t("billing.page.reviewCollect", { amount: grandTotal.toLocaleString("en-IN") })}</h2>
          </div>
          <button
            type="button"
            onClick={() => setMobileCheckoutOpen(false)}
            className="inline-flex h-11 items-center justify-center rounded-xl border border-[#dce5f1] px-4 text-[13px] font-black text-[#42526e]"
            aria-label={t("billing.page.closeCheckout")}
          >
            {t("billing.bills.back")}
          </button>
        </div>
        <div className="flex min-h-0 flex-1 overflow-y-auto p-2 pb-[var(--app-mobile-checkout-panel-clearance)] overscroll-contain lg:overflow-visible lg:p-0">
      <BillingSummary
        key={activeBillId}
        tradeSlots={<>
          {businessType === "restaurant" && (cart.length > 1 || cart[0]?.quantity > 1) && (
            <GuestSplit cart={cart} blocked={splitBlocked || !canSplitGuestBill(serializeActiveBill())}
              busy={openBillTransitionPending || confirmBill.isPending} onSplit={detachGuest} />
          )}
          {activeBillingSlots.length > 0 ? (
          <div data-testid="billing-trade-slots">
            {activeBillingSlots.map(({ id, Component }) => (
              <Component
                key={id}
                productIds={slotProductIds}
                cart={cart}
                value={billingSlotValues[id]}
                onChange={(value) => setBillingSlotValues((previous) => ({ ...previous, [id]: value }))}
              />
            ))}
          </div>
        ) : null}
        </>}
        summaryWidth={summaryWidth}
        onStartSummaryResize={startSummaryResize}
        isOnline={isOnline}
        billType={billType}
        setBillType={setBillType}
        customers={customers.data ?? []}
        selectedCustomerId={selectedCustomerId}
        setSelectedCustomerId={setSelectedCustomerId}
        customerName={customerName}
        setCustomerName={setCustomerName}
        customerMobile={customerMobile}
        setCustomerMobile={setCustomerMobile}
        customerNameInputRef={customerNameInputRef}
        matchingMobileCustomer={matchingMobileCustomer}
        creditAmount={creditAmount}
        hasCreditCustomerIdentity={hasCreditCustomerIdentity}
        cart={cart}
        subtotal={subtotal}
        lineDiscountTotal={lineDiscountTotal}
        safeDiscount={safeDiscount}
        setDiscount={setDiscount}
        discountReason={discountReason}
        setDiscountReason={setDiscountReason}
        onCouponApplied={(offerId, discount, code) => { setAppliedOffer(offerId ? { id: offerId, discount, code, subtotal } : null); }}
        loyaltyOnline={isOnline}
        loyaltyCustomerSelected={Boolean(resolvedCustomerId)}
        loyaltyLoading={loyaltyProgram.isLoading || loyaltyAccount.isLoading}
        loyaltyActive={loyaltyProgram.data?.active === true && billType !== BillInputBillType.estimate}
        loyaltyTier={loyaltyAccount.data?.account.tier}
        loyaltyBalance={loyaltyBalance}
        loyaltyMinimumPoints={Number(loyaltyProgram.data?.minimumRedeemPoints || 0)}
        loyaltyMaxPoints={loyaltyMaxPoints}
        loyaltyPoints={effectiveLoyaltyPoints}
        setLoyaltyPoints={setLoyaltyPointsToRedeem}
        loyaltyDiscount={loyaltyDiscount}
        gstAmount={gstBreakdown.gst}
        gstMode={gstBreakdown.mode}
        gstCgst={gstBreakdown.cgst}
        gstSgst={gstBreakdown.sgst}
        gstIgst={gstBreakdown.igst}
        gstSupplyType={gstBreakdown.supplyType}
        grandTotal={grandTotal}
        roundOff={roundOffAmount}
        paymentMode={paymentMode}
        setPaymentMode={setPaymentMode}
        paidAmount={paidAmount}
        setPaidAmount={setPaidAmount}
        splitCashAmount={splitCashAmount}
        setSplitCashAmount={setSplitCashAmount}
        splitUpiAmount={splitUpiAmount}
        setSplitUpiAmount={setSplitUpiAmount}
        allowAdvancePayment={allowAdvancePayment}
        setAllowAdvancePayment={setAllowAdvancePayment}
        splitCash={splitCash}
        splitUpi={splitUpi}
        splitUdharAmount={splitUdharAmount}
        effectivePaidAmount={effectivePaidAmount}
        advanceAmount={advanceAmount}
        retailPaymentConfigured={retailPaymentReadiness.data?.configured ?? false}
        retailPaymentDynamicQr={retailPaymentReadiness.data?.dynamicQrEnabled ?? false}
        cardTerminalConfigured={cardTerminalReadiness.data?.configured ?? false}
        cardTerminalApproved={cardPaymentApproved}
        cardTerminalLoading={cardTerminalLoading}
        onChargeCardTerminal={handleChargeCardTerminal}
        retailPaymentRequired={retailPaymentReadiness.data?.confirmationRequired ?? false}
        retailPaymentVerified={retailPaymentVerified}
        retailPaymentLoading={retailPaymentLoading}
        onVerifyRetailPayment={() => void handleVerifyRetailPayment()}
        upiReference={upiReference}
        setUpiReference={setUpiReference}
        giftCardCode={giftCardCode}
        setGiftCardCode={setGiftCardCode}
        giftCardBalance={giftCardBalance}
        giftCardAmount={effectiveGiftCardAmount}
        setGiftCardAmount={setGiftCardAmount}
        giftCardLoading={giftCardLoading}
        giftCardError={giftCardError}
        onLookupGiftCard={() => void handleLookupGiftCard()}
        lastBillNo={lastBillNo}
        newBillingAllowed={newBillingFeature.allowed}
        newBillingReason={newBillingFeature.reason}
        createBillAllowed={createBillPermission.allowed}
        confirmBillPending={confirmBill.isPending}
        holdBillPending={openBillTransitionPending}
        hasLastPrintableBill={Boolean(lastPrintableBill)}
        onConfirmBill={() => handleConfirm()}
        onNewBill={newBill}
        onSaveEstimate={() => handleConfirm(BillInputBillType.estimate)}
        onHoldBill={holdCurrentBill}
        onPrintBill={() => printBillSnapshot()}
        onSharePdf={() => { void shareLastBillOnWhatsapp(); }}
        onClearCart={clearCartWithConfirmation}
        onUpdateQty={updateQty}
        onUpdateRate={updateRate}
        onUpdateUnit={updateUnit}
        onUpdateLineDiscount={updateLineDiscount}
        onUpdateLineNote={updateLineNote}
        onUpdateLineBatch={updateLineBatch}
        onReadScale={(lineKey, billingUnit) => void readCartLineFromScale(lineKey, billingUnit)}
        scaleReadingLineKey={scaleReadingLineKey}
        onRemoveItem={removeItem}
        negativeStockWarnings={negativeStockWarnings}
      />
        </div>
      </div>
      </div>

      {/* Sticky mobile checkout bar — keeps the running total and the single next
          action reachable one-thumb without competing with the product browser.
          without scrolling to the bottom of the summary. Desktop shows the full
          summary panel always, so this is mobile-only. Sits above the bottom nav. */}
      {cart.length > 0 && !mobileCheckoutOpen && (
        <div
          className="fixed inset-x-0 z-40 border-t border-[#EAE4D8] bg-white px-3 py-2.5 shadow-[0_-6px_22px_rgba(15,35,80,0.10)] lg:hidden"
          style={{ bottom: "var(--app-mobile-bottom-nav-clearance)" }}
        >
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-bold text-[#7C7566]">
                {cart.length === 1
                  ? t("billing.cart.itemCountOne", { count: cart.length })
                  : t("billing.cart.itemCountMany", { count: cart.length })}
                {creditAmount > 0 ? ` · ${t("billing.cart.udharTag")}` : ""}
              </div>
              <div className="font-display text-[20px] font-black leading-tight text-[var(--brand-ink)]">
                ₹{grandTotal.toLocaleString("en-IN")}
              </div>
            </div>
            <button
              type="button"
              data-testid="mobile-save-bill"
              onClick={() => setMobileCheckoutOpen(true)}
              disabled={confirmBill.isPending || !newBillingFeature.allowed}
              className="inline-flex h-12 min-w-[150px] items-center justify-center rounded-xl bg-[var(--brand)] px-5 text-[15px] font-black text-white shadow-sm transition-transform active:scale-[0.99] disabled:opacity-50"
            >
              {confirmBill.isPending
                ? t("billing.summary.saving")
                : billType === BillInputBillType.estimate
                  ? t("billing.page.reviewEstimate", { amount: grandTotal.toLocaleString("en-IN") })
                  : t("billing.page.reviewCollect", { amount: grandTotal.toLocaleString("en-IN") })}
            </button>
          </div>
        </div>
      )}

      {pendingProductConfiguration ? (() => {
        const Configurator = pendingProductConfiguration.configurator.Component;
        return (
          <Configurator
            product={pendingProductConfiguration.product}
            data={pendingProductConfiguration.data}
            onCancel={() => setPendingProductConfiguration(null)}
            onConfirm={(result) => {
              commitAddToCart(pendingProductConfiguration.product, {
                addons: result.addons,
                sellingUnit: pendingProductConfiguration.sellingUnit,
              });
              setPendingProductConfiguration(null);
            }}
          />
        );
      })() : null}

      <OwnerPinModal
        open={sensitivePinOpen}
        onCancel={() => { setSensitivePinOpen(false); setSensitivePinCheck({ busy: false, error: null }); }}
        loading={sensitivePinCheck.busy}
        error={sensitivePinCheck.error}
        title={t("billing.page.ownerApprovalRequired")}
        description={sensitiveApprovalDescription()}
        confirmLabel={t("billing.page.approveBill")}
        reasonRequired
        onConfirm={async ({ ownerPin, reason }) => {
          const approvedBillType = pendingSensitiveBillType ?? billType;
          const actions = requiredBillingSensitiveActions(approvedBillType);
          const approval = {
            ownerPin,
            reason,
            actions,
            fingerprint: sensitiveApprovalFingerprint(approvedBillType),
          };
          setSensitivePinCheck({ busy: true, error: null });
          try {
            await assertOwnerPinBeforeLocalChange(ownerPin);
          } catch (error) {
            setSensitivePinCheck({ busy: false, error: error instanceof Error ? error.message : t("ownerPin.modal.invalidPin") });
            return;
          }
          setSensitivePinCheck({ busy: false, error: null });
          setSensitiveApproval(approval);
          setSensitivePinOpen(false);
          const nextType = pendingSensitiveBillType ?? undefined;
          setPendingSensitiveBillType(null);
          // React callbacks retain the state from the render that created them.
          // Pass the freshly-entered approval explicitly so this same attempt
          // cannot enqueue the previous (possibly rejected) PIN. Through the ref,
          // because the PIN check above waited on the server: a scan during that
          // wait changes the cart, and the current handler sees that this approval
          // no longer covers it.
          window.setTimeout(() => handleConfirmRef.current(nextType, undefined, approval), 0);
        }}
      />

      <OwnerPinModal
        open={pendingNewProducts !== null}
        onCancel={() => setPendingNewProducts(null)}
        title={t("billing.page.newProductApproval")}
        description={t("billing.page.newProductApprovalDetail", { count: pendingNewProducts?.length ?? 0 })}
        confirmLabel={t("billing.page.newProductApprove")}
        onConfirm={async ({ ownerPin, reason }) => {
          const rows = pendingNewProducts ?? [];
          setPendingNewProducts(null);
          const madeCount = await createVoiceProducts(rows, ownerPin, reason || t("billing.page.newProductReason"));
          if (madeCount === 0) return;
          // The matched lines still have to reach the cart; re-running the normal path
          // now that the draft has nothing left to create.
          setVoiceDraft((previous) => (previous ? { ...previous, newProducts: [] } : previous));
          window.setTimeout(() => addVoiceDraftToCart(), 0);
        }}
      />

      <RetailDynamicQrDialog
        checkout={retailQrCheckout}
        onClose={() => setRetailQrCheckout(null)}
        onStatusChange={(status) => setRetailQrCheckout((current) => (current && current.status !== status ? { ...current, status } : current))}
        onConfirmed={(checkout) => {
          setVerifiedRetailPayment({ intentId: checkout.intentId, amountPaise: checkout.amountPaise, locationId: checkout.location.id });
          setCustomerDisplayFlash({ state: "paid", totalPaise: checkout.amountPaise });
          setRetailQrCheckout(null);
          toast({ title: t("billing.page.upiVerified"), description: t("billing.page.upiVerifiedDetail") });
        }}
      />

      <CardTerminalDialog
        charge={cardTerminalCharge}
        simulated={cardTerminalReadiness.data?.simulated ?? false}
        onClose={(status: CardTerminalStatus) => {
          if (status !== "uncertain") cardTerminalAttemptRef.current = null;
          setCardTerminalCharge(null);
        }}
        onApproved={(charge) => {
          cardTerminalAttemptRef.current = null;
          setApprovedCardPayment({ intentId: charge.intentId, amountPaise: charge.amountPaise, locationId: charge.location.id });
          setCustomerDisplayFlash({ state: "paid", totalPaise: charge.amountPaise });
          setCardTerminalCharge(null);
          toast({ title: t("billing.pay.cardTerminal.approvedShort"), description: t("billing.pay.cardTerminal.approved") });
        }}
      />

      <ConfirmDialog
        open={clearConfirmOpen}
        title={t("billing.page.clearBillTitle")}
        description={t("billing.page.clearBillBody")}
        confirmLabel={t("billing.page.clearBillConfirm")}
        destructive
        onConfirm={executeClearCart}
        onCancel={() => setClearConfirmOpen(false)}
      />

      <ConfirmDialog
        open={settleWarning !== null}
        title={settleWarning ? t(settleWarning.warning.title.key, settleWarning.warning.title.vars) : ""}
        description={settleWarning ? t(settleWarning.warning.body.key, settleWarning.warning.body.vars) : ""}
        confirmLabel={settleWarning ? t(settleWarning.warning.confirm.key, settleWarning.warning.confirm.vars) : ""}
        cancelLabel={t("billing.page.goBack")}
        disabled={confirmBill.isPending}
        onConfirm={() => {
          const pending = settleWarning;
          settleAckRef.current = { billId: activeBillId, lines: cart.length };
          setSettleWarning(null);
          window.setTimeout(() => handleConfirm(pending?.billType, pending?.printDecision, pending?.approval), 0);
        }}
        onCancel={() => setSettleWarning(null)}
      />

      <ConfirmDialog
        open={printConfirmOpen}
        title={t("billing.page.printAfterSavingTitle")}
        description={t("billing.page.printAfterSavingBody")}
        confirmLabel={t("billing.page.savePrint")}
        cancelLabel={t("billing.page.saveNoPrint")}
        disabled={confirmBill.isPending}
        onConfirm={() => {
          const nextType = pendingPrintBillType ?? undefined;
          setPrintConfirmOpen(false);
          setPendingPrintBillType(null);
          window.setTimeout(() => handleConfirm(nextType, true), 0);
        }}
        onCancel={() => {
          const nextType = pendingPrintBillType ?? undefined;
          setPrintConfirmOpen(false);
          setPendingPrintBillType(null);
          window.setTimeout(() => handleConfirm(nextType, false), 0);
        }}
      />
    </fieldset>
  );
}
