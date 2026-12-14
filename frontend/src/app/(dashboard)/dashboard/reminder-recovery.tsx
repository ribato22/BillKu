"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { BellRing, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSync } from "@/components/sync-provider";
import { authService } from "@/lib/auth";

interface Recovery {
  activeSchedules: number;
  connected: boolean;
  waiting: number;
  missed: number;
  recoveredToday: number;
  uncertain: number;
}

function valid(status: Recovery) {
  return status && typeof status.connected === "boolean" &&
    [status.activeSchedules, status.waiting, status.missed, status.recoveredToday, status.uncertain]
      .every(n => Number.isSafeInteger(n) && n >= 0) && status.missed <= status.waiting;
}

export function ReminderRecovery({ settings = false }: { settings?: boolean }) {
  const t = useTranslations("reminderRecovery");
  const { isOnline } = useSync();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ revision: number; data?: Recovery } | null>(null);
  useEffect(() => {
    if (!isOnline) return;
    const controller = new AbortController();
    async function read() {
      try {
        const response = await authService.fetchWithAuth("/whatsapp/reminder-recovery", { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        if (!valid(data)) throw new Error();
        if (!controller.signal.aborted) setResult({ revision, data });
      } catch {
        if (!controller.signal.aborted) setResult({ revision });
      }
    }
    void read();
    return () => controller.abort();
  }, [isOnline, revision]);

  const status = result?.data;
  const busy = !result || revision !== result.revision;
  if (!settings && (!status || !(status.waiting || status.recoveredToday || status.uncertain ||
      (status.activeSchedules && !status.connected)))) return null;
  return <section aria-label={t("title")} className="space-y-3 rounded-xl border bg-card p-4 text-sm">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 font-semibold"><BellRing aria-hidden size={17} />{t("title")}</h2>
      <Button variant="ghost" className="min-h-11" onClick={() => setRevision(v => v + 1)} disabled={busy || !isOnline}>
        <RefreshCw className={busy && isOnline ? "animate-spin motion-reduce:animate-none" : ""} aria-hidden />{t("refresh")}
      </Button>
    </header>
    {!isOnline ? <p role="status">{t("offline")}</p> : !status ? <p role="status">{t(busy ? "loading" : "failed")}</p> :
      <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p>{t("active", { count: status.activeSchedules })}</p>
          {status.connected ? <p className="text-muted-foreground">{t("connected")}</p> :
            <Link href="/dashboard/settings/whatsapp" className="text-primary underline underline-offset-2">{t("connect")}</Link>}
        </div>
        <dl className="grid grid-cols-2 gap-2 bg-muted/40 p-3 tabular-nums sm:grid-cols-4" aria-live="polite">
          {(["waiting", "missed", "recoveredToday", "uncertain"] as const).map(key => <div key={key}>
            <dt className="text-xs text-muted-foreground">{t(key)}</dt>
            <dd className="text-lg font-semibold">{status[key]}</dd>
          </div>)}
        </dl>
        {status.uncertain > 0 && <p className="font-medium">{t("check")}</p>}
      </>}
    {settings ? <div className="space-y-1 text-muted-foreground">
      <p>{t("timing")}</p>
      <p>{t("lookback")}</p>
    </div> : <Link className="inline-flex min-h-11 items-center text-primary underline underline-offset-2"
      href="/dashboard/settings/reminders">{t("settings")}</Link>}
  </section>;
}
