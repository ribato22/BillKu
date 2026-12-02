"use client";

import { useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";

type InvoiceEmailProps = {
  invoiceId: string;
  recipient?: string | null;
  status: string;
  remaining: number;
  dueDate: string;
};

export function InvoiceEmailActions({ invoiceId, recipient, status, remaining, dueDate }: InvoiceEmailProps) {
  const t = useTranslations("invoiceMail");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<"accepted" | "unconfigured" | "failed" | null>(null);
  if (!["sent", "partial", "paid"].includes(status)) return null;
  if (!recipient) return <p className="text-sm text-muted-foreground">{t("missingAddress")}</p>;

  const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jakarta" });
  const due = new Date(dueDate);
  const overdue = status !== "paid" && remaining > 0 && Number.isFinite(due.getTime())
    && calendar.format(due) < calendar.format(new Date());

  async function send(reminder: boolean) {
    setBusy(true);
    setResult(null);
    try {
      const path = reminder ? "/notifications/send-reminder/" + encodeURIComponent(invoiceId) : "/notifications/send-invoice";
      const response = await authService.fetchWithAuth(path, {
        method: "POST",
        body: reminder ? undefined : JSON.stringify({ invoiceId }),
      });
      const payload = await response.json();
      if (response.ok && payload.data?.success === true) setResult("accepted");
      else setResult(payload.code === "SMTP_UNCONFIGURED" ? "unconfigured" : "failed");
    } catch {
      setResult("failed");
    } finally {
      setBusy(false);
    }
  }

  return <section className="space-y-2 print:hidden" aria-label={t("email")}>
    <p className="break-all text-sm text-muted-foreground">{t("recipient", { recipient })}</p>
    <div className="flex flex-wrap gap-2" aria-busy={busy}>
      <Button type="button" variant="outline" disabled={busy} onClick={() => send(false)}>{t("sendInvoice")}</Button>
      {overdue && <Button type="button" variant="outline" disabled={busy} onClick={() => send(true)}>{t("sendReminder")}</Button>}
    </div>
    {result === "accepted" && <p role="status" className="text-sm">{t("accepted")}</p>}
    {(result === "failed" || result === "unconfigured") && <p role="alert" className="text-sm">
      {t(result)}{" "}
      <Link className="underline" href="/dashboard/settings/email">{t("settings")}</Link>
    </p>}
  </section>;
}
