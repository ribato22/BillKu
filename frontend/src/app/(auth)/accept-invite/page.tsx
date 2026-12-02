"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authService } from "@/lib/auth";

export default function AcceptInvitationPage() {
  const t = useTranslations("team");
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    function readInvitation() {
      setToken(new URLSearchParams(window.location.hash.slice(1)).get("token") || "");
      setFailed(false);
    }
    readInvitation();
    window.addEventListener("hashchange", readInvitation);
    return () => window.removeEventListener("hashchange", readInvitation);
  }, []);

  async function accept(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || busy) return;
    const values = new FormData(event.currentTarget);
    setBusy(true);
    setFailed(false);
    try {
      const session = await authService.acceptInvite(token, String(values.get("email")).trim(), String(values.get("password")));
      window.location.replace(session.role === "owner" ? "/dashboard" : "/dashboard/invoices");
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return <section className="space-y-5">
    <h1 className="text-2xl font-bold tracking-tight">{t("acceptTitle")}</h1>
    {token === "" ? <div className="space-y-3">
      <p role="alert">{t("missingLink")}</p>
      <Link href="/login" className="text-primary underline">{t("backToLogin")}</Link>
    </div> : token && <form onSubmit={accept} className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("acceptHint")}</p>
      <div className="space-y-2">
        <Label htmlFor="email">{t("emailLabel")}</Label>
        <Input id="email" name="email" type="email" autoComplete="username" required maxLength={254} />
      </div>
      <div className="space-y-2">
        <Label htmlFor="password">{t("password")}</Label>
        <Input id="password" name="password" type="password" autoComplete="current-password" minLength={8} maxLength={100} required />
      </div>
      {failed && <p role="alert" className="text-sm text-destructive">{t("acceptError")}</p>}
      <Button type="submit" disabled={busy} className="w-full">{busy ? t("accepting") : t("accept")}</Button>
    </form>}
  </section>;
}
