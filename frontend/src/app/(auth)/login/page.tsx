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

export default function LoginPage() {
  const t = useTranslations("auth.login");
  const { login, isLoading: authLoading } = useAuth();
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<"error" | "requestError" | null>(null);
  const loading = busy || authLoading;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setErrorKey(null);
    try {
      await login(String(data.get("email")).trim(), String(data.get("password")));
      toast.success(t("success"));
    } catch (error) {
      setErrorKey(error instanceof Error && error.message === "Invalid credentials" ? "error" : "requestError");
      setBusy(false);
    }
  }

  return <>
    <div>
      <h1>{t("title")}</h1>
      <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
    </div>
    <form onSubmit={handleSubmit} onChange={() => setErrorKey(null)} aria-busy={loading} className="space-y-5">
      <div className="space-y-2">
        <Label htmlFor="email">Email</Label>
        <Input id="email" name="email" type="email" autoComplete="username" autoCapitalize="none"
          placeholder={t("emailPlaceholder")} required disabled={loading} />
      </div>
      <div className="space-y-2">
        <div className="flex items-baseline justify-between gap-2">
          <Label htmlFor="password">{t("passwordLabel")}</Label>
          <Link href="/forgot-password" className="text-sm font-medium text-primary underline-offset-4 hover:underline">
            {t("forgotPassword")}
          </Link>
        </div>
        <PasswordInput id="password" name="password" autoComplete="current-password" required disabled={loading} />
      </div>
      {errorKey && <p role="alert" className="text-sm font-medium text-destructive">{t(errorKey)}</p>}
      <Button type="submit" disabled={loading} className="w-full justify-between px-4">
        {t("submit")}
        {busy ? <Loader2 className="motion-safe:animate-spin" aria-hidden /> : <ArrowRight aria-hidden />}
      </Button>
    </form>
    <p className="border-t pt-5 text-sm text-muted-foreground">
      {t("noAccount")}{" "}
      <Link href="/register" className="font-medium text-primary underline-offset-4 hover:underline">{t("register")}</Link>
    </p>
  </>;
}
