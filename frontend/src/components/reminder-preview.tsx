"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { AlertCircle } from "lucide-react";
import { whatsappService, type ReminderLog } from "@/lib/services/whatsapp";
import { reminderService, type ReminderTemplate } from "@/lib/db/reminders";
import { formatMoney } from "@/lib/money";
import type { Invoice } from "@/lib/db";

export function ReminderHistory({ id, revision = 0 }: { id: string; revision?: number }) {
  const t = useTranslations("deliveryPilot");
  const [history, setHistory] = useState<{ id: string; revision: number; logs: ReminderLog[] | null } | null>(null);
  useEffect(() => {
    let active = true;
    whatsappService.getReminderLogs(id).then(logs => { if (active) setHistory({ id, revision, logs }); })
      .catch(() => { if (active) setHistory({ id, revision, logs: null }); });
    return () => { active = false; };
  }, [id, revision]);
  const logs = history?.id === id && history.revision === revision ? history.logs : undefined;
  return <section className="space-y-2 border-t pt-3">
    <h3 className="font-semibold">{t("history")}</h3>
    {logs === null ? <p role="alert">{t("historyError")}</p> : logs === undefined ? <p>{t("loading")}</p>
      : !logs.length ? <p className="text-sm text-muted-foreground">{t("noHistory")}</p>
        : <ul className="max-h-48 space-y-2 overflow-auto">{logs.map(log => <li className="text-sm" key={log.id}>
          {new Date(log.createdAt).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" })} WIB · <strong>{t(log.status)}</strong>
          {log.error && <p className="text-muted-foreground">{log.error}</p>}
        </li>)}</ul>}
  </section>;
}

interface ReminderPreviewProps {
  invoice: Pick<Invoice, "id" | "currencyCode" | "currencyMinorUnit">; serverId?: string; template?: ReminderTemplate;
}

export function ReminderPreview(props: ReminderPreviewProps) {
  const key = JSON.stringify([props.invoice.id, props.serverId, props.template?.body]);
  return <InvoiceReminder key={key} {...props} />;
}

function InvoiceReminder({ invoice, serverId, template }: ReminderPreviewProps) {
  const t = useTranslations("deliveryPilot");
  const [preview, setPreview] = useState<{ message: string; remaining?: number; phoneNumber?: string } | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    async function read() {
      if (!serverId || !navigator.onLine) {
        if (!template || !invoice.id) throw new Error(t("onlinePreview"));
        const message = await reminderService.fillTemplate(template, invoice.id);
        if (active) { setPreview({ message }); setConnected(false); }
        return;
      }
      const [live, status] = await Promise.all([
        whatsappService.previewInvoiceReminder(serverId, template?.body), whatsappService.getStatus(),
      ]);
      if (active) { setPreview(live); setConnected(status.isConnected); }
    }
    read().catch(err => { if (active) setError(err instanceof Error ? err.message : t("loadError")); });
    return () => { active = false; };
  }, [invoice.id, serverId, template, reload, t]);
  async function send() {
    if (busy || !serverId || preview?.remaining === undefined) return;
    setBusy(true); setError(""); setResult("");
    try {
      const saved = await whatsappService.sendInvoiceReminder(serverId, template?.body, preview.remaining);
      if (!saved.success) throw new Error(saved.error || t("FAILED"));
      setResult(t("SENT"));
    } catch (err) { setError(err instanceof Error ? err.message : t("FAILED")); }
    finally { setBusy(false); setRevision(n => n + 1); }
  }
  let phone = preview?.phoneNumber?.replace(/\D/g, "") ?? "";
  if (phone.startsWith("0")) phone = "62" + phone.slice(1);
  return <div className="space-y-4">
    {preview && <>
      {preview.remaining !== undefined && <p className="font-medium">{t("balance")} {formatMoney(preview.remaining, invoice.currencyCode, invoice.currencyMinorUnit)}</p>}
      <div className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-muted p-3 text-sm">{preview.message}</div>
      {preview.remaining === undefined ? <p>{t("offline")}</p> : connected
        ? <Button onClick={send} disabled={busy || Boolean(result)}>{t("send")}</Button>
        : phone && <><Button asChild variant="outline"><a href={"https://wa.me/" + phone + "?text=" + encodeURIComponent(preview.message)} target="_blank" rel="noopener noreferrer">{t("compose")}</a></Button>
          <p className="text-sm text-muted-foreground">{t("composeHint")}</p></>}
    </>}
    {result && <p role="status">{result}</p>}
    {error && <div role="alert" className="space-y-2"><p className="flex gap-2"><AlertCircle size={18} />{error}</p>
      <Button variant="outline" onClick={() => { setError(""); setPreview(null); setReload(n => n + 1); }}>{t("retry")}</Button></div>}
    {!preview && !error && <p role="status">{t("loading")}</p>}
    {serverId && <ReminderHistory id={serverId} revision={revision} />}
  </div>;
}
