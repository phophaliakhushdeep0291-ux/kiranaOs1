import { useMemo, useState } from "react";
import { useLocation } from "wouter";
import { useAppLanguage, type TranslationKey } from "@/features/core/settings/i18n";
import { useForm } from "react-hook-form";
import { formResolver } from "@/lib/form-resolver";
import { z } from "@/lib/zod";
import { useRegister, type AuthResponse } from "@/lib/api/client";
import { consumeGoogleSignupPrefill } from "@/features/core/auth/google-signup";
import { MIN_NEW_PASSWORD_LENGTH, passwordProblem } from "@/features/core/auth/api";
import { useAuth } from "@/features/core/auth/useAuth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Link } from "wouter";
import { ArrowLeft, ArrowRight, CheckCircle2, Loader2, ShieldCheck } from "lucide-react";
import { BrandMark } from "@/components/shared/BrandMark";
import { BUSINESS_TYPE_DEFS, offeredBusinessTypes, saveBusinessType, type BusinessType } from "@/features/core/settings/business-types";
import { applyAccent } from "@/features/core/settings/theme";
import { rememberCounterPin } from "@/lib/storage/counter-pin-offline";
import { cn } from "@/lib/utils";

function normalizeIndianMobile(value: unknown) {
  if (typeof value !== "string") return value;
  let text = value.trim().replace(/[\s\-()]/g, "");
  if (text.startsWith("+91")) text = text.slice(3);
  if (text.startsWith("91") && text.length === 12) text = text.slice(2);
  return text;
}

const trimmedString = z.pipe(z.transform((value) => typeof value === "string" ? value.trim() : value), z.string());

const schema = z.object({
  shopName: z.pipe(trimmedString, z.string().check(z.minLength(2, "Shop name required"))),
  ownerName: z.pipe(trimmedString, z.string().check(z.minLength(2, "Owner name required"))),
  city: z.pipe(trimmedString, z.string().check(z.minLength(2, "City required"))),
  address: z.pipe(trimmedString, z.string().check(z.minLength(5, "Address required"))),
  mobile: z.pipe(z.transform(normalizeIndianMobile), z.string().check(z.regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number"))),
  email: z.union([z.optional(z.string().check(z.trim(), z.email("Enter a valid email address"))), z.literal("")]),
  password: z.string().check(z.minLength(MIN_NEW_PASSWORD_LENGTH)),
  ownerPin: z.string().check(z.length(4, "Must be exactly 4 digits"), z.regex(/^\d{4}$/, "Digits only")),
});
type FormData = z.infer<typeof schema>;

const BUSINESS_TYPES = offeredBusinessTypes().map((key) => [key, BUSINESS_TYPE_DEFS[key]] as const);

export default function Register() {
  const [, setLocation] = useLocation();
  // Only the twelve trade names and their one-liners are translated on this
  // page; the rest of the form is still English and listed in the i18n allowlist.
  const { t } = useAppLanguage();
  const auth = useAuth();
  const [step, setStep] = useState<1 | 2>(1);
  const [selectedType, setSelectedType] = useState<BusinessType>("kirana");
  const [hoveredType, setHoveredType] = useState<BusinessType | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  // Arriving from "Continue with Google" with no account yet: prefill the verified
  // Google identity. They still pick a password (offline-first accounts need one);
  // their next Google sign-in links the account automatically by email.
  const googlePrefill = useMemo(() => consumeGoogleSignupPrefill(), []);

  const form = useForm<FormData>({
    resolver: formResolver(schema),
    defaultValues: {
      shopName: "",
      ownerName: googlePrefill?.name ?? "",
      city: "",
      address: "",
      mobile: "",
      email: googlePrefill?.email ?? "",
      password: "",
      ownerPin: "",
    },
  });

  const registerMutation = useRegister({
    mutation: {
      onSuccess: async (data: AuthResponse, variables) => {
        saveBusinessType(selectedType);
        const accent = BUSINESS_TYPE_DEFS[selectedType].defaultAccent;
        localStorage.setItem("kirana-os:ui-theme:v1", accent);
        applyAccent(accent);
        auth.login(data.accessToken || data.token, data.refreshToken, data.user, data.shop);
        // The server has just stored this PIN, so a brand-new counter can already
        // unlock without internet. Needs the session above, which it is tied to.
        void rememberCounterPin(String(variables.data.ownerPin ?? ""));
        // NOTE: we deliberately do NOT auto-seed demo data here. It is local-only (never syncs),
        // so interacting with sample customers/bills created failing sync ops ("not found"),
        // and demo products were invisible on the server-backed Products list. New shops now
        // start clean with normal empty-states. seedDemoShopData() remains available to wire to
        // an explicit opt-in "Load sample data" button if desired.
        setLocation("/settings/setup");
      },
      onError: (err: unknown) => {
        const data = (err as { data?: { message?: string; error?: string; details?: Record<string, string[]> } })?.data;
        const details = data?.details
          ? Object.entries(data.details).flatMap(([field, messages]) => messages.map((msg) => `${field}: ${msg}`)).join(" | ")
          : "";
        setServerError(passwordProblem(err, t) || details || data?.message || data?.error || (err as { message?: string })?.message || "Registration failed");
        setStep(1);
      },
    },
  });

  const goToStep2 = async () => {
    const valid = await form.trigger();
    if (!valid) return;
    // Preview the currently selected type's accent
    applyAccent(BUSINESS_TYPE_DEFS[selectedType].defaultAccent);
    setStep(2);
  };

  const handleTypeHover = (type: BusinessType | null) => {
    setHoveredType(type);
    const previewType = type ?? selectedType;
    applyAccent(BUSINESS_TYPE_DEFS[previewType].defaultAccent);
  };

  const handleTypeSelect = (type: BusinessType) => {
    setSelectedType(type);
    applyAccent(BUSINESS_TYPE_DEFS[type].defaultAccent);
  };

  const onSubmit = (values: FormData) => {
    setServerError(null);
    registerMutation.mutate({ data: { ...values, businessType: selectedType } });
  };

  const def = BUSINESS_TYPE_DEFS[hoveredType ?? selectedType];

  return (
    <div className="app-shell flex min-h-screen items-center justify-center bg-background px-4 py-8 transition-all duration-500">
      {/* ── STEP 1: Shop details ──────────────────────────────────────────── */}
      {step === 1 && (
        <div className="grid w-full max-w-6xl overflow-hidden rounded-2xl border bg-card shadow-xl lg:grid-cols-[minmax(0,1fr)_480px]">
          <section className="hidden bg-sidebar p-8 text-sidebar-foreground lg:flex lg:flex-col lg:justify-between">
            <div>
              <div className="inline-flex h-12 w-12 items-center justify-center rounded-xl bg-sidebar-primary text-sidebar-primary-foreground shadow-md ring-1 ring-white/10">
                <BrandMark size={26} />
              </div>
              <h1 className="mt-6 font-display text-3xl font-black text-white">{t("register.hero.title")}</h1>
              <p className="mt-3 max-w-md text-sm leading-6 text-sidebar-foreground/75">
                {t("register.hero.subtitle")}
              </p>
            </div>
            <div className="grid gap-3 text-sm">
              {[
                t("register.hero.offline"),
                t("register.hero.ownerPin"),
                t("register.hero.anyShop"),
              ].map((item) => (
                <div key={item} className="flex items-center gap-2.5 rounded-xl bg-white/10 px-3 py-2.5 font-semibold ring-1 ring-white/10">
                  <CheckCircle2 size={15} className="shrink-0 text-sidebar-primary" />
                  {item}
                </div>
              ))}
            </div>
          </section>

          <div className="w-full p-6 sm:p-8">
            <div className="mb-6">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-xl bg-primary text-primary-foreground lg:hidden">
                <BrandMark size={30} title="Artha" />
              </div>
              <div className="hidden items-center gap-2 text-sm font-bold text-primary lg:flex">
                <ShieldCheck size={15} />{t("register.step1.badge")}
              </div>
              <h1 className="mt-1 font-display text-2xl font-black tracking-tight text-foreground sm:text-3xl">{t("register.step1.title")}</h1>
              <p className="mt-1 text-sm text-muted-foreground">{t("register.step1.subtitle")}</p>
            </div>

            <form className="space-y-3" onSubmit={(e) => e.preventDefault()}>
              {googlePrefill && (
                <div className="rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-sm text-foreground" data-testid="google-signup-banner">
                  {t("register.google.banner", { email: googlePrefill.email })}
                </div>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="shopName">{t("register.field.shopName")}</Label>
                  <Input id="shopName" data-testid="input-shopName" className="mt-1 h-11" placeholder={t("register.field.shopName.placeholder")} {...form.register("shopName")} />
                  {form.formState.errors.shopName && <p className="mt-1 text-xs text-destructive">{form.formState.errors.shopName.message}</p>}
                </div>
                <div>
                  <Label htmlFor="ownerName">{t("register.field.ownerName")}</Label>
                  <Input id="ownerName" data-testid="input-ownerName" className="mt-1 h-11" placeholder={t("register.field.ownerName.placeholder")} {...form.register("ownerName")} />
                  {form.formState.errors.ownerName && <p className="mt-1 text-xs text-destructive">{form.formState.errors.ownerName.message}</p>}
                </div>
                <div>
                  <Label htmlFor="city">{t("register.field.city")}</Label>
                  <Input id="city" data-testid="input-city" className="mt-1 h-11" placeholder={t("register.field.city.placeholder")} {...form.register("city")} />
                  {form.formState.errors.city && <p className="mt-1 text-xs text-destructive">{form.formState.errors.city.message}</p>}
                </div>
                <div>
                  <Label htmlFor="mobile">{t("register.field.mobile")}</Label>
                  <Input id="mobile" data-testid="input-mobile" className="mt-1 h-11" placeholder={t("register.field.mobile.placeholder")} {...form.register("mobile")} />
                  {form.formState.errors.mobile && <p className="mt-1 text-xs text-destructive">{form.formState.errors.mobile.message}</p>}
                </div>
              </div>
              <div>
                <Label htmlFor="email">{t("register.field.email")}</Label>
                <Input id="email" data-testid="input-email" type="email" className="mt-1 h-11" placeholder={t("register.field.email.placeholder")} {...form.register("email")} />
                <p className="mt-1 text-xs text-muted-foreground">{t("register.field.email.help")}</p>
                {form.formState.errors.email && <p className="mt-1 text-xs text-destructive">{form.formState.errors.email.message}</p>}
              </div>
              <div>
                <Label htmlFor="address">{t("register.field.address")}</Label>
                <Input id="address" data-testid="input-address" className="mt-1 h-11" placeholder={t("register.field.address.placeholder")} {...form.register("address")} />
                {form.formState.errors.address && <p className="mt-1 text-xs text-destructive">{form.formState.errors.address.message}</p>}
              </div>
              <div>
                <Label htmlFor="password">{t("register.field.password")}</Label>
                <Input id="password" data-testid="input-password" type="password" className="mt-1 h-11" autoComplete="new-password" placeholder={t("auth.passwordMin", { min: MIN_NEW_PASSWORD_LENGTH })} {...form.register("password")} />
                {form.formState.errors.password
                  ? <p className="mt-1 text-xs text-destructive">{t("auth.passwordMin", { min: MIN_NEW_PASSWORD_LENGTH })}</p>
                  : <p className="mt-1 text-xs text-muted-foreground">{t("auth.passwordHint")}</p>}
              </div>
              <div>
                <Label htmlFor="ownerPin">{t("register.field.ownerPin")}</Label>
                <Input id="ownerPin" data-testid="input-ownerPin" type="password" inputMode="numeric" maxLength={4} className="mt-1 h-11" placeholder={t("register.field.ownerPin.placeholder")} {...form.register("ownerPin")} />
                <p className="mt-1 text-xs text-muted-foreground">{t("register.field.ownerPin.help")}</p>
                {form.formState.errors.ownerPin && <p className="mt-1 text-xs text-destructive">{form.formState.errors.ownerPin.message}</p>}
              </div>
              {serverError && (
                <div className="rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="status-error">{serverError}</div>
              )}
              <Button type="button" className="mt-2 w-full h-11 text-base rounded-xl" onClick={() => void goToStep2()}>
                {t("register.continue")} <ArrowRight size={16} className="ml-2" />
              </Button>
            </form>
            <p className="mt-2 text-center text-sm text-muted-foreground">
              {t("register.haveAccount")}{" "}
              <Link
                href="/login"
                className="inline-flex min-h-[44px] cursor-pointer items-center px-1 align-middle font-bold text-primary hover:underline"
                data-testid="link-login"
              >
                {t("register.signIn")}
              </Link>
            </p>
          </div>
        </div>
      )}

      {/* ── STEP 2: Business type ─────────────────────────────────────────── */}
      {step === 2 && (
        <div className="w-full max-w-4xl">
          <button
            type="button"
            onClick={() => { setStep(1); applyAccent("emerald"); }}
            className="mb-5 flex items-center gap-1.5 text-sm font-semibold text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft size={15} /> {t("register.step2.back")}
          </button>

          <div className="overflow-hidden rounded-2xl border bg-card shadow-xl">
            {/* Header */}
            <div className="border-b bg-primary/5 px-6 py-5">
              <div className="flex items-center gap-2 text-sm font-bold text-primary">
                <ShieldCheck size={15} /> {t("register.step2.badge")}
              </div>
              <h1 className="mt-1 font-display text-2xl font-black tracking-tight text-foreground sm:text-3xl">
                {t("register.step2.title")}
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {t("register.step2.subtitle")}
              </p>
            </div>

            {/* Business type grid */}
            <div className="grid grid-cols-2 gap-2 p-5 sm:grid-cols-3 lg:grid-cols-4">
              {BUSINESS_TYPES.map(([key, typeDef]) => {
                const active = selectedType === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onMouseEnter={() => handleTypeHover(key)}
                    onMouseLeave={() => handleTypeHover(null)}
                    onClick={() => handleTypeSelect(key)}
                    className={cn(
                      "group relative flex flex-col items-start gap-2 rounded-xl border-2 p-3.5 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "border-primary bg-primary/5 shadow-sm"
                        : "border-transparent bg-muted/30 hover:border-muted-foreground/25 hover:bg-muted/50"
                    )}
                  >
                    <span className="text-2xl leading-none">{typeDef.emoji}</span>
                    <div className="min-w-0">
                      <p className={cn("text-sm font-black leading-tight", active ? "text-primary" : "text-foreground")}>{t(typeDef.labelKey)}</p>
                      <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{t(typeDef.descriptionKey)}</p>
                    </div>
                    {active && (
                      <span className="absolute right-2 top-2">
                        <CheckCircle2 size={16} className="text-primary" />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Selected preview bar */}
            <div className="border-t bg-muted/30 px-6 py-4">
              <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-3">
                  <span className="text-2xl leading-none">{def.emoji}</span>
                  <div>
                    <p className="font-black text-foreground">{t(def.labelKey)}</p>
                    <p className="text-xs text-muted-foreground">
                      {t("register.step2.dashboardLabel")} <span className="font-semibold">{t(def.dashboard.heroTitle)}</span> · {t("register.step2.colorLabel")} <span className="font-semibold">{t(`register.accent.${def.defaultAccent}` as TranslationKey)}</span>
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  className="h-11 min-w-[160px] rounded-xl text-base"
                  onClick={form.handleSubmit(onSubmit)}
                  disabled={registerMutation.isPending}
                  data-testid="button-register"
                >
                  {registerMutation.isPending
                    ? <><Loader2 size={16} className="mr-2 animate-spin" />{t("register.step2.creating")}</>
                    : <>{t("register.step2.submit")} <ArrowRight size={16} className="ml-2" /></>
                  }
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
