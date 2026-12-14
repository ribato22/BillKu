"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { RefreshCw } from "lucide-react";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import { refreshReminderLedger } from "@/lib/db/remote-cache";
import { formatMoney } from "@/lib/money";

type Attempt = {
  linkId: string; invoiceId: string; invoiceNumber: string;
  amount: number; currencyCode: "IDR"; isSandbox: boolean;
  expiresAt: string; lastCheckedAt: string | null;
  retryAt: number;
};

const endpoint = "/payment-gateway/recovery";
const cooldown = 15_000;

export function MidtransRecovery({ onPaid }: { onPaid: (pending: boolean) => void }) {
  const locale = useLocale();
  const id = locale === "id";
  const t = useTranslations("pendingGateway");
  const common = useTranslations("common");
  const { isOnline } = useSync();
  const [rows, setRows] = useState<Attempt[]>([]);
  const [revision, setRevision] = useState(0);
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [working, setWorking] = useState("");
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [now, setNow] = useState(0);
  const active = useRef<AbortController | null>(null);
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });

  useEffect(() => {
    if (!isOnline) return;
    const controller = new AbortController();
    async function read() {
      setReading(true);
      try {
        const res = await authService.fetchWithAuth(endpoint, { signal: controller.signal, cache: "no-store" });
        if (!res.ok) throw new Error();
        const { data } = await res.json();
        if (!Array.isArray(data) || data.some(row => !row?.invoiceId || !row.linkId || row.currencyCode !== "IDR" ||
          !Number.isSafeInteger(row.amount) || !Number.isFinite(Date.parse(row.expiresAt)) ||
          (row.lastCheckedAt != null && !Number.isFinite(Date.parse(row.lastCheckedAt))))) throw new Error();
        if (controller.signal.aborted) return;
        const received = Date.now();
        setRows(data.map(row => ({ ...row, retryAt: row.lastCheckedAt
          ? Math.min(received, Date.parse(row.lastCheckedAt)) + cooldown : 0 })));
        setNow(received);
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally { if (!controller.signal.aborted) setReading(false); }
    }
    void read();
    return () => controller.abort();
  }, [isOnline, revision]);

  useEffect(() => () => active.current?.abort(), []);

  // The clock only enables the button. No provider request runs on a timer.
  const seconds = (row: Attempt) => Math.max(0, Math.ceil((row.retryAt - now) / 1000));
  const counting = rows.some(row => seconds(row) > 0);
  useEffect(() => {
    if (!counting) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [counting]);

  async function check(row: Attempt) {
    if (!navigator.onLine || !isOnline || reading || failed || active.current || seconds(row)) return;
    const controller = new AbortController();
    active.current = controller;
    setWorking(row.linkId);
    setNotice(null);
    const message = (text: string, error = false) => setNotice({ text: row.invoiceNumber + " · " + text, error });
    try {
      const response = await authService.fetchWithAuth(endpoint + "/" + encodeURIComponent(row.linkId) + "/check", {
        method: "POST", signal: controller.signal,
      });
      const result = await response.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (!response.ok) {
        message(t(response.status === 503 ? "providerError" : response.status === 409 ? "changed" : "unknown"), true);
        return;
      }
      const status = result?.data?.status;
      if (status === "PAID" || status === "EXPIRED" || status === "CANCELLED") {
        setRows(current => current.filter(item => item.linkId !== row.linkId));
        if (status === "PAID") {
          const pending = result.data.pendingPosting === true;
          setNotice({ text: pending ? row.invoiceNumber + " · " + t("owner") : t("posted", { number: row.invoiceNumber }) });
          void refreshReminderLedger().catch(() => {});
          onPaid(pending);
        } else if (status === "EXPIRED") {
          message(id ? "Tautan pembayaran kedaluwarsa." : "Payment link expired.");
        } else {
          message(id ? "Pembayaran dibatalkan." : "Payment cancelled.");
        }
        return;
      }
      if (status === "PENDING") message(id ? "Midtrans masih menunggu pembayaran." : "Midtrans is awaiting payment.");
      else if (status === "WAIT") message(id ? "Tunggu sebelum memeriksa lagi." : "Wait before checking again.");
      else if (status === "FAILED") message(id ? "Percobaan pembayaran gagal." : "The payment attempt failed.");
      else if (status === "UNAVAILABLE") message(t("providerError"), true);
      else { message(t("unknown"), true); return; }
      const checked = new Date();
      setNow(checked.getTime());
      setRows(current => current.map(item => item.linkId === row.linkId
        ? { ...item, retryAt: checked.getTime() + cooldown,
          lastCheckedAt: status === "WAIT" ? item.lastCheckedAt : checked.toISOString() } : item));
    } catch {
      if (!controller.signal.aborted) message(t("unknown"), true);
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setWorking("");
    }
  }

  if (!rows.length && !notice && !failed) return null;
  const title = id ? "Status transaksi Midtrans" : "Midtrans transaction status";
  const busy = reading || !!working || !isOnline;
  return <section aria-label={title} className="min-w-0 space-y-2 rounded-xl border bg-card p-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">{title}</h2>
      <Button type="button" variant="ghost" disabled={busy} className="min-h-11" onClick={() => {
        setNotice(null); setRevision(value => value + 1);
      }}><RefreshCw aria-hidden />{common("refresh")}</Button>
    </div>
    {failed && <p role="alert">{t("loadError")}</p>}
    {!isOnline && <p role="status">{t("offline")}</p>}
    {notice && <p className="break-words font-medium" role={notice.error ? "alert" : "status"}>{notice.text}</p>}
    {!!rows.length && <>
      <p className="text-muted-foreground">{id
        ? "Jika pelanggan sudah membayar, periksa di sini sebelum menagih lagi. Pembayaran terverifikasi akan dibukukan jika periode terbuka."
        : "If the customer has paid, check here before collecting again. Verified payments are posted if the period is open."}</p>
      <ul className="max-h-[24rem] divide-y overflow-y-auto">
        {rows.map(row => <li key={row.linkId} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div className="min-w-0 space-y-1 break-words">
            <div className="flex flex-wrap items-baseline gap-x-3">
              <Link className="font-medium text-primary underline underline-offset-4" href={"/dashboard/invoices/" + encodeURIComponent(row.invoiceId)}>
                {row.invoiceNumber}
              </Link>
              <strong className="tabular-nums">{formatMoney(row.amount, row.currencyCode, 0)}</strong>
            </div>
            <p>{row.isSandbox ? "Sandbox" : t("live")} · {id ? "Batas bayar" : "Expires"} {dates.format(new Date(row.expiresAt))} WIB</p>
            {row.lastCheckedAt && <p className="text-muted-foreground">{id ? "Diperiksa" : "Last checked"} {dates.format(new Date(row.lastCheckedAt))} WIB</p>}
          </div>
          <Button type="button" variant="outline" className="min-h-11 w-full sm:w-auto" disabled={busy || failed || seconds(row) > 0}
            onClick={() => check(row)}>
            {working === row.linkId ? t("checking") : id ? "Periksa status Midtrans" : "Check Midtrans status"}
            {seconds(row) > 0 && " (" + seconds(row) + "s)"}
          </Button>
        </li>)}
      </ul>
    </>}
  </section>;
}
