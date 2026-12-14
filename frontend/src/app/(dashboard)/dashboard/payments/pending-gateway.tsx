"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Clock3, RefreshCw } from "lucide-react";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import { refreshReminderLedger } from "@/lib/db/remote-cache";
import { formatMoney } from "@/lib/money";

interface PendingPayment {
  linkId: string;
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  amount: number;
  currencyCode: "IDR";
  paidAt: string;
  verifiedAt: string;
  externalId: string;
  isSandbox: boolean;
  lockedMonth: string | null;
  canRetry: boolean;
}

const endpoint = "/payment-gateway/pending";

export function PendingGateway({ onPosted }: { onPosted?: () => void }) {
  const t = useTranslations("pendingGateway");
  const dates = new Intl.DateTimeFormat(useLocale(), { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
  const { isOnline } = useSync();
  const [rows, setRows] = useState<PendingPayment[]>([]);
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const [reading, setReading] = useState(false);
  const [working, setWorking] = useState("");
  const [notice, setNotice] = useState<{ text: string; success?: boolean } | null>(null);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!isOnline) return;
    const controller = new AbortController();
    async function load() {
      setReading(true);
      try {
        const res = await authService.fetchWithAuth(endpoint, { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error();
        const { data } = await res.json();
        if (!Array.isArray(data)) throw new Error();
        if (!controller.signal.aborted) { setRows(data); setFailed(false); }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally { if (!controller.signal.aborted) setReading(false); }
    }
    void load();
    return () => controller.abort();
  }, [isOnline, revision]);

  useEffect(() => () => active.current?.abort(), []);

  async function retry(row: PendingPayment) {
    if (!onPosted || !row.canRetry || row.lockedMonth || !navigator.onLine || active.current || reading || failed) return;
    const controller = new AbortController();
    active.current = controller;
    setWorking(row.linkId);
    setNotice(null);
    try {
      const response = await authService.fetchWithAuth(endpoint + "/" + encodeURIComponent(row.linkId) + "/retry", {
        method: "POST", body: "{}", signal: controller.signal,
      });
      const result = await response.json().catch(() => null);
      if (controller.signal.aborted) return;
      const data = result?.data;
      if (response.ok && data?.status === "PAID" && data.pendingPosting === false &&
        data.linkId === row.linkId && data.invoiceId === row.invoiceId) {
        setRows(current => current.filter(item => item.linkId !== row.linkId));
        setNotice({ success: true, text: t("posted", { number: row.invoiceNumber }) });
        void refreshReminderLedger().catch(() => {});
        onPosted();
      } else {
        setNotice({ text: t(response.status === 409 ? "changed" : response.status === 503 ? "providerError" : "unknown") });
      }
    } catch {
      if (!controller.signal.aborted) setNotice({ text: t("unknown") });
    } finally {
      active.current = null;
      if (!controller.signal.aborted) { setWorking(""); setRevision(n => n + 1); }
    }
  }

  if (!rows.length && !notice && (!failed || !onPosted)) return null;
  const title = t("count", { count: rows.length });
  const busy = reading || !!working || !isOnline;
  return <section aria-label={t("title")} className="min-w-0 space-y-3 rounded-xl border border-amber-400/60 bg-amber-50/50 p-4 text-sm dark:bg-amber-950/20">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 font-semibold"><Clock3 className="size-5 shrink-0" aria-hidden />
        {rows.length ? title : t("title")}
      </h2>
      {onPosted ? <Button variant="outline" className="min-h-11" disabled={busy}
        onClick={() => { setNotice(null); setRevision(n => n + 1); }}><RefreshCw aria-hidden />{t("refresh")}</Button> :
        <Button asChild className="min-h-11"><Link href="/dashboard/payments">{t("review")}</Link></Button>}
    </div>
    {!!rows.length && <p>{t("owner")}</p>}
    {failed && <p role="alert">{t("loadError")}</p>}
    {!isOnline && <p role="status">{t("offline")}</p>}
    {notice && <p role={notice.success ? "status" : "alert"} className="break-words font-medium">{notice.text}</p>}
    {onPosted && !!rows.length && <ul className="divide-y">
      {rows.map(row => <li key={row.linkId} className="space-y-2 break-words py-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <Link className="font-medium text-primary underline underline-offset-4"
            href={"/dashboard/invoices/" + encodeURIComponent(row.invoiceId)}>{row.invoiceNumber}</Link>
          <strong className="tabular-nums">{formatMoney(row.amount, row.currencyCode, 0)}</strong>
        </div>
        <p>{row.customerName} · Midtrans {row.isSandbox ? "Sandbox" : t("live")}</p>
        <p>{t("paidAt", { date: dates.format(new Date(row.paidAt)) })}</p>
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer py-2">{t("verification")}</summary>
          <p className="break-all">{row.externalId}</p>
          <p>{t("verifiedAt", { date: dates.format(new Date(row.verifiedAt)) })}</p>
        </details>
        {row.lockedMonth ? <div className="space-y-2">
          <p>{t("locked", { month: row.lockedMonth })}</p>
          <Button asChild variant="outline" className="min-h-11"><Link href="/dashboard/reports/profit-loss">{t("periods")}</Link></Button>
        </div> : !row.canRetry ? <div className="space-y-2">
          <p>{t("configuration")}</p>
          <Button asChild variant="outline" className="min-h-11"><Link href="/dashboard/settings/payment-gateway">{t("settings")}</Link></Button>
        </div> : <Button className="min-h-11 w-full sm:w-auto" disabled={busy || failed} onClick={() => retry(row)}>
          {working === row.linkId ? t("checking") : t("retry")}
        </Button>}
      </li>)}
    </ul>}
  </section>;
}
