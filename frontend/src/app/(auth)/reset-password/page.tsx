"use client";

import { useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { ArrowLeft, Loader2 } from "lucide-react";
import { API_BASE_URL } from "@/lib/auth";
import { PasswordInput } from "../password-input";

function subscribeToLink(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener("popstate", onChange);
  };
}

function readToken() {
  const url = new URL(window.location.href);
  return new URLSearchParams(url.hash.slice(1)).get("token") ?? url.searchParams.get("token") ?? "";
}

export default function ResetPasswordPage() {
  const t = useTranslations("auth.resetPassword");
  const token = useSyncExternalStore(subscribeToLink, readToken, () => null);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (newPassword !== confirmPassword) {
      setError(t("passwordMismatch"));
      const confirmation = e.currentTarget.elements.namedItem("confirmPassword");
      if (confirmation instanceof HTMLInputElement) confirmation.focus();
      return;
    }

    if (!token) return;

    setIsLoading(true);
    setError(null);

    try {
      const res = await fetch(`${API_BASE_URL}/auth/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "omit",
        referrerPolicy: "no-referrer",
        body: JSON.stringify({ token, newPassword }),
      });

      if (!res.ok && res.status !== 401) {
        setError(t("error"));
        return;
      }

      // Both a used link and an expired link can be removed from browser history.
      setSuccess(res.ok);
      setNewPassword("");
      setConfirmPassword("");
      window.history.replaceState(null, "", window.location.pathname);
    } catch {
      setError(t("error"));
    } finally {
      setIsLoading(false);
    }
  };

  if (token === null) {
    return (
      <div className="flex justify-center p-8">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!token && !success) {
    return (
      <>
        <div className="space-y-2 text-center">
          <h1 className="text-2xl font-bold tracking-tight">{t("invalidLink")}</h1>
          <p role="alert" className="text-sm text-muted-foreground">
            {t("invalidLinkMessage")}
          </p>
        </div>
        <Card className="border-0 shadow-none lg:border lg:shadow-sm">
          <CardContent className="flex flex-col items-center gap-4 p-0 pt-4 lg:p-6">
            <Button asChild className="w-full">
              <Link href="/forgot-password">{t("requestNewLink")}</Link>
            </Button>
          </CardContent>
        </Card>
      </>
    );
  }

  if (!token && success) {
    return (
      <>
        <div className="space-y-2 text-center">
          <h1 className="text-2xl font-bold tracking-tight">{t("successTitle")}</h1>
          <p role="status" className="text-sm text-muted-foreground">
            {t("successMessage")}
          </p>
        </div>
        <Card className="border-0 shadow-none lg:border lg:shadow-sm">
          <CardContent className="flex flex-col items-center gap-4 p-0 pt-4 lg:p-6">
            <Button asChild className="w-full">
              <Link href="/login">{t("goToLogin")}</Link>
            </Button>
          </CardContent>
        </Card>
      </>
    );
  }

  return (
    <>
      <div className="space-y-2 text-center">
        <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">
          {t("subtitle")}
        </p>
      </div>

      <Card className="border-0 shadow-none lg:border lg:shadow-sm">
        <form onSubmit={handleSubmit} aria-busy={isLoading}>
          <CardContent className="space-y-4 p-0 lg:p-6">
            {error && (
              <div id="reset-error" role="alert" className="text-sm font-medium text-destructive">
                {error}
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="newPassword">{t("newPassword")}</Label>
              <PasswordInput
                id="newPassword"
                name="newPassword"
                autoComplete="new-password"
                placeholder={t("newPasswordPlaceholder")}
                value={newPassword}
                onChange={(e) => { setNewPassword(e.target.value); setError(null); }}
                required
                minLength={8}
                maxLength={100}
                disabled={isLoading}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="confirmPassword">{t("confirmPassword")}</Label>
              <Input
                id="confirmPassword"
                name="confirmPassword"
                type="password"
                autoComplete="new-password"
                aria-invalid={error === t("passwordMismatch")}
                aria-describedby={error === t("passwordMismatch") ? "reset-error" : undefined}
                placeholder={t("confirmPlaceholder")}
                value={confirmPassword}
                onChange={(e) => { setConfirmPassword(e.target.value); setError(null); }}
                required
                minLength={8}
                maxLength={100}
                disabled={isLoading}
              />
            </div>
          </CardContent>

          <CardFooter className="flex flex-col gap-4 p-0 pt-4 lg:p-6 lg:pt-0">
            <Button type="submit" className="w-full" disabled={isLoading}>
              {isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t("submit")}
            </Button>
          </CardFooter>
        </form>
      </Card>

      <p className="text-center text-sm text-muted-foreground">
        <Link
          href="/login"
          className="inline-flex items-center gap-1 text-primary hover:underline"
        >
          <ArrowLeft className="h-3 w-3" />
          {t("backToLogin")}
        </Link>
      </p>
    </>
  );
}
