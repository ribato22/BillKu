"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import { useSync } from "@/components/sync-provider";
import { authService } from "@/lib/auth";
import { refreshProducts, refreshReminderLedger } from "@/lib/db/remote-cache";
import { formatMoney } from "@/lib/money";
import { InvoiceReturnForm, ReturnSummary, returnPath, type ReturnPlan, type ReturnSubmission, type ReturnRevision } from "./invoice-return-form";

function readPending(key: string): ReturnSubmission | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || "null");
    if (value?.revisionId !== undefined && (typeof value.revisionId !== "string" || !/^[a-z0-9_-]+$/i.test(value.revisionId) ||
      !Number.isSafeInteger(value.confirmedRefundDelta))) return null;
    return value?.requestId && value.expectedVersion && Array.isArray(value.items) ? value : null;
  } catch { return null; }
}

export function InvoiceReturns({ invoiceId, refresh }: { invoiceId: string; refresh: () => void }) {
  const t = useTranslations("invoiceReturns"), common = useTranslations("common");
  const proof = useTranslations("publicReturn");
  const methods = useTranslations("paymentReceipt.methods");
  const locale = useLocale();
  const { isOnline } = useSync();
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
  const path = "/invoices/" + encodeURIComponent(invoiceId) + "/returns";
  const key = "invoice-return:" + authService.getCacheScope() + ":" + invoiceId;
  const [plan, setPlan] = useState<ReturnPlan>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [pending, setPending] = useState(() => readPending(key));
  const [open, setOpen] = useState(!!pending);
  const [revision, setRevision] = useState<ReturnRevision>();
  const pendingAmount = pending?.confirmedRefundDelta ?? pending?.confirmedRefundAmount ?? 0;
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth(path, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      if (!controller.signal.aborted) setPlan(data);
    }
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [path, retry]);

  function reload() {
    setFailed(false);
    setPlan(undefined);
    setRetry(n => n + 1);
  }

  async function save(body: ReturnSubmission) {
    if (sending.current || !navigator.onLine) return;
    sending.current = true;
    setBusy(true);
    try { sessionStorage.setItem(key, JSON.stringify(body)); } catch { /* In-memory retry still works. */ }
    try {
      const { revisionId, ...payload } = body;
      const response = await authService.fetchWithAuth(returnPath(path, revisionId), { method: "POST", body: JSON.stringify(payload) });
      if (response.ok) {
        const { data } = await response.json();
        if (!data?.returnNumber) throw new Error();
        toast.success(t(revisionId ? "revisionSaved" : "saved", { number: data.returnNumber }));
        void refreshReminderLedger().catch(() => toast.warning(t("ledgerPending")));
        if (revisionId || body.items.some(item => item.restock)) void refreshProducts(true).catch(() => toast.warning(t("cachePending")));
      } else if ([400, 403, 404, 409, 422].includes(response.status)) {
        const detail = await response.json().catch(() => null);
        const message = locale === "id" && typeof detail?.message === "string" ? detail.message : null;
        toast.error(message || t("changed"), { description: (body.confirmedRefundAmount || body.confirmedRefundDelta) ? t("verifyRefund") : undefined });
      } else throw new Error();
      try { sessionStorage.removeItem(key); } catch { /* Cleared in memory. */ }
      setPending(null);
      setOpen(false);
      refresh();
    } catch {
      setPending(body);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const available = plan?.items.some(item => item.availableQty > 0);
  return <section aria-label={t("title")} className="space-y-3 rounded-xl border bg-card p-4 text-sm print:hidden">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-semibold">{t("title")}</h2>
      {(pending || available) && <Button variant="outline" className="h-11" onClick={() => { setRevision(undefined); setOpen(true); }}>
        <Undo2 />{t(pending ? "retry" : "create")}
      </Button>}
    </div>
    {failed ? <div role="alert">{t("loadFailed")} <Button variant="outline" onClick={reload}>{common("tryAgain")}</Button></div>
      : !plan ? <p role="status">{common("loading")}</p>
      : <>{!available && <p className="text-muted-foreground">{t(plan.freeInvoice ? "noDeliveredGoods" : "nothingLeft")}</p>}
        {available && plan.freeInvoice && !plan.history.length && <p className="text-muted-foreground">{proof("goodsOnly")}</p>}
        {plan.history.map(entry => <article key={entry.returnNumber} className="space-y-2 border-t pt-3">
          <h3 className="font-semibold">{entry.returnNumber}</h3>
          <p className="text-muted-foreground">{dates.format(new Date(entry.createdAt))} WIB</p>
          {entry.reversedAt && <div className="space-y-1 break-words rounded-md border p-3">
            <p className="font-semibold">{t(entry.status === "cancelled" ? "cancelled" : "corrected")} · {dates.format(new Date(entry.reversedAt))} WIB</p>
            {entry.replacementNumber && <p>{t("replacement", { number: entry.replacementNumber })}</p>}
            <p>{entry.reversalReason}</p>
            <p className="text-muted-foreground">{t(plan.freeInvoice ? "goodsArchive" : "archived")}</p>
          </div>}
          <ReturnSummary plan={plan} result={entry} />
          <p className="break-words">{entry.reason}</p>
          {entry.refundMethod && <p>{t("method")} · {methods(entry.refundMethod)}</p>}
          {entry.publicId ? entry.reversedAt
            ? <Link className="inline-flex min-h-11 items-center underline" target="_blank" rel="noopener noreferrer"
                prefetch={false} href={"/retur/" + encodeURIComponent(entry.publicId)}>{t("openArchive")}</Link>
            : <CustomerDocumentLinks key={entry.publicId} publicId={entry.publicId}
                kind="return" returnNumber={entry.returnNumber} /> : <p className="text-muted-foreground">{t("inactive")}</p>}
          {entry.status === "active" && <div className="flex flex-wrap gap-2">
            <Button className="h-11" variant="outline" disabled={!!pending}
              onClick={() => { setRevision({ original: entry, cancel: false }); setOpen(true); }}>{t("correctReturn")}</Button>
            <Button className="h-11 text-destructive" variant="ghost" disabled={!!pending}
              onClick={() => { setRevision({ original: entry, cancel: true }); setOpen(true); }}>{t("cancelReturn")}</Button>
          </div>}
        </article>)}
      </>}
    <Dialog open={open} onOpenChange={value => { if (!sending.current) setOpen(value); }}>
      <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl" showCloseButton={!busy}>
        {pending ? <>
          <DialogHeader className="p-5 pr-10 text-left">
            <DialogTitle>{t("uncertain")}</DialogTitle>
            <DialogDescription>{t("checkHint")}</DialogDescription>
            {!!pendingAmount && <p className="text-sm font-medium">{t("verifyRefund")}</p>}
            {plan && <p className="break-words text-sm">{plan.invoiceNumber} · {plan.freeInvoice ? proof("goodsOnly") : pending.revisionId
              ? pendingAmount ? t(pendingAmount > 0 ? "additionalRefund" : "refundReceived", {
                  amount: formatMoney(Math.abs(pendingAmount), plan.currencyCode, plan.currencyMinorUnit),
                }) : t("noTransfer")
              : t("refundAmount") + " " + formatMoney(pendingAmount, plan.currencyCode, plan.currencyMinorUnit)}</p>}
            {!isOnline && <p role="status">{t("offline")}</p>}
          </DialogHeader>
          <DialogFooter className="px-5 pb-5">
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>{common("close")}</Button>
            <Button disabled={busy || !isOnline} onClick={() => save(pending)}>{busy ? common("loading") : t("retry")}</Button>
          </DialogFooter>
        </> : plan && <InvoiceReturnForm plan={plan} path={path} save={save} saving={busy} revision={revision}
          close={() => setOpen(false)} reload={refresh} />}
      </DialogContent>
    </Dialog>
  </section>;
}
