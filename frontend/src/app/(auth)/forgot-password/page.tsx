"use client";

import Link from "next/link";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { ArrowLeft, Loader2, Mail } from "lucide-react";
import { API_BASE_URL } from "@/lib/auth";

export default function ForgotPasswordPage() {
  const t = useTranslations("auth.forgotPassword");
  const [email, setEmail] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [sent, setSent] = useState(false);
  const [failed, setFailed] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setFailed(false);

    try {
      const response = await fetch(`${API_BASE_URL}/auth/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "omit",
        body: JSON.stringify({ email }),
      });
      if (response.ok) {
        setSent(true);
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <>
      <div className="space-y-2 text-center">
        <h1 className="text-2xl font-bold tracking-tight">{t(sent ? "checkEmail" : "title")}</h1>
        {!sent && <p className="text-sm text-muted-foreground">{t("subtitle")}</p>}
      </div>

      <Card className="border-0 shadow-none lg:border lg:shadow-sm">
        {sent ? (
          <CardContent className="flex flex-col items-center gap-4 p-0 pt-4 lg:p-6">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary/10">
              <Mail className="h-8 w-8 text-primary" />
            </div>
            <p role="status" className="break-words text-center text-sm text-muted-foreground">
              {t("emailSentMessage", { email })}
            </p>
            <Button
              variant="outline"
              className="w-full"
              onClick={() => setSent(false)}
            >
              {t("editEmail")}
            </Button>
          </CardContent>
        ) : (
          <form onSubmit={handleSubmit} aria-busy={isLoading}>
            <CardContent className="space-y-4 p-0 lg:p-6">
              {failed && <p role="alert" className="text-sm text-destructive">{t("requestError")}</p>}
              <div className="space-y-2">
                <Label htmlFor="email">Email</Label>
                <Input
                  id="email"
                  type="email"
                  autoComplete="email"
                  placeholder="nama@perusahaan.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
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
        )}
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
