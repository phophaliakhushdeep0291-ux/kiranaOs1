import { useState } from "react";
import { Link } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "@/lib/zod";
import { recoverySchema as schema, authValidationKey } from "@/features/core/auth/form-schemas";
import { useAppLanguage } from "@/features/core/settings/i18n";
import { LanguageToggle } from "@/features/core/settings/LanguageToggle";
import { MailCheck } from "lucide-react";
import { BrandMark } from "@/components/shared/BrandMark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useForgotPassword } from "@/features/core/auth/queries";

type FormData = z.infer<typeof schema>;

export default function ForgotPasswordPage() {
  const { t } = useAppLanguage();
  const [sent, setSent] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: { identifier: "" },
  });
  const forgotPassword = useForgotPassword({
    mutation: {
      onSuccess: () => {
        setSent(true);
        setServerError(null);
      },
      onError: (error) => {
        setServerError(error.message || t("auth.recoveryFailed"));
      },
    },
  });

  return (
    <div className="app-shell flex min-h-screen items-center justify-center bg-background px-4 py-8">
      <div className="w-full max-w-md rounded-2xl border bg-card p-6 shadow-xl">
        <div className="mb-6">
          <div className="mb-4 flex justify-end"><LanguageToggle className="mt-0" /></div>
          <div className="mb-4 inline-flex h-12 w-12 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            {sent ? <MailCheck size={24} /> : <BrandMark size={26} title="Artha" />}
          </div>
          <h1 className="text-2xl font-black text-foreground">{t("auth.recoveryTitle")}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("auth.recoveryDescription")}
          </p>
        </div>

        {sent ? (
          <div className="space-y-4">
            <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-800">
              {t("auth.recoverySent")}
            </div>
            <Button asChild className="h-11 w-full">
              <Link href="/login">{t("auth.backToSignIn")}</Link>
            </Button>
          </div>
        ) : (
          <form
            className="space-y-4"
            onSubmit={form.handleSubmit((values) => { setServerError(null); forgotPassword.mutate({ data: values }); })}
          >
            <div>
              <Label htmlFor="identifier">{t("auth.identifier")}</Label>
              <Input
                id="identifier"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={Boolean(form.formState.errors.identifier)}
                aria-describedby={form.formState.errors.identifier ? "identifier-error" : undefined}
                data-testid="input-recovery-identifier"
                className="mt-1 h-11 rounded-xl"
                placeholder={t("auth.identifierPlaceholder")}
                {...form.register("identifier")}
              />
              {form.formState.errors.identifier && (
                <p id="identifier-error" role="alert" className="mt-1 text-xs text-destructive">{t(authValidationKey(form.formState.errors.identifier.message))}</p>
              )}
            </div>
            {serverError && (
              <div role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {serverError}
              </div>
            )}
            <Button type="submit" className="h-11 w-full" disabled={forgotPassword.isPending}>
              {forgotPassword.isPending ? t("auth.sendingReset") : t("auth.sendReset")}
            </Button>
            <p className="text-center text-sm text-muted-foreground">
              {t("auth.rememberedPassword")}{" "}
              <Link
                href="/login"
                className="inline-flex min-h-[44px] cursor-pointer items-center px-1 align-middle font-semibold text-primary hover:underline"
              >
                {t("auth.signIn")}
              </Link>
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
