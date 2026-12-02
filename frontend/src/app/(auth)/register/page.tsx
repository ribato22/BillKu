"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { ArrowRight, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "../password-input";

type RegistrationError = "businessNameLength" | "passwordTooShort" | "passwordMismatch" | "error";

export default function RegisterPage() {
  const t = useTranslations("auth.register");
  const tLogin = useTranslations("auth.login");
  const { register } = useAuth();
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<RegistrationError | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const businessName = String(data.get("businessName")).trim();
    const password = String(data.get("password"));

    function showFieldError(name: string, key: RegistrationError) {
      setErrorKey(key);
      const input = form.elements.namedItem(name);
      if (input instanceof HTMLInputElement) input.focus();
    }
    if (businessName.length < 2) return showFieldError("businessName", "businessNameLength");
    if (password.length < 8) return showFieldError("password", "passwordTooShort");
    if (password !== data.get("confirmPassword")) return showFieldError("confirmPassword", "passwordMismatch");

    setBusy(true);
    setErrorKey(null);
    try {
      await register(String(data.get("email")).trim(), password, businessName);
      toast.success(t("success"));
    } catch {
      setErrorKey("error");
      setBusy(false);
    }
  }

  return <>
    <div>
      <h1>{t("title")}</h1>
      <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
    </div>
    <form onSubmit={handleSubmit} onChange={() => setErrorKey(null)} aria-busy={busy} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="businessName">{t("businessName")}</Label>
        <Input id="businessName" name="businessName" type="text" autoComplete="organization"
          aria-invalid={errorKey === "businessNameLength"} aria-describedby={errorKey === "businessNameLength" ? "name-error" : undefined}
          placeholder={t("businessPlaceholder")} maxLength={100} required disabled={busy} />
        {errorKey === "businessNameLength" && <p role="alert" id="name-error" className="text-sm text-destructive">{t(errorKey)}</p>}
      </div>
      <div className="space-y-2">
        <Label htmlFor="email">Email</Label>
        <Input id="email" name="email" type="email" autoComplete="username" autoCapitalize="none"
          placeholder={tLogin("emailPlaceholder")} required disabled={busy} />
      </div>
      <div className="space-y-2">
        <Label htmlFor="password">{t("passwordLabel")}</Label>
        <PasswordInput id="password" name="password" autoComplete="new-password"
          aria-invalid={errorKey === "passwordTooShort"} aria-describedby="password-hint" maxLength={100} required disabled={busy} />
        <p id="password-hint" role={errorKey === "passwordTooShort" ? "alert" : undefined}
          className={errorKey === "passwordTooShort" ? "text-sm text-destructive" : "text-xs text-muted-foreground"}>
          {t("passwordTooShort")}
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="confirmPassword">{t("confirmPassword")}</Label>
        <Input id="confirmPassword" name="confirmPassword" type="password" autoComplete="new-password"
          aria-invalid={errorKey === "passwordMismatch"} aria-describedby={errorKey === "passwordMismatch" ? "confirm-error" : undefined}
          maxLength={100} required disabled={busy} />
        {errorKey === "passwordMismatch" && <p id="confirm-error" role="alert" className="text-sm text-destructive">{t(errorKey)}</p>}
      </div>
      {errorKey === "error" && <p role="alert" className="text-sm font-medium text-destructive">{t(errorKey)}</p>}
      <Button type="submit" className="w-full justify-between px-4" disabled={busy}>
        {t("submit")}
        {busy ? <Loader2 className="motion-safe:animate-spin" aria-hidden /> : <ArrowRight aria-hidden />}
      </Button>
    </form>
    <p className="border-t pt-5 text-sm text-muted-foreground">
      {t("hasAccount")}{" "}
      <Link href="/login" className="font-medium text-primary underline-offset-4 hover:underline">{t("login")}</Link>
    </p>
  </>;
}
