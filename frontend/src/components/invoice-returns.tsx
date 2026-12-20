"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import { useAuth } from "@/components/auth-provider";
import { SubmissionActions } from "@/components/submission-actions";
import { useSync } from "@/components/sync-provider";
import { authService } from "@/lib/auth";
import { refreshProducts, refreshReminderLedger } from "@/lib/db/remote-cache";
import { formatMoney } from "@/lib/money";
import { clearSubmission, retainSubmission } from "@/lib/submission-recovery";
import { InvoiceReturnForm, ReturnSummary, returnPath, type ReturnPlan, type ReturnSubmission, type ReturnRevision } from "./invoice-return-form";
import { checkReturn, migrateReturnAttempt, readReturnAttempt, returnAttemptKey } from "./return-attempt";

type Props = { invoiceId: string; refresh: () => void };

export function InvoiceReturns(props: Props) {
  const { user, business, role } = useAuth();
  if (!user || !business || role !== "owner") return null;
  const storageKey = returnAttemptKey(business.id, user.id, props.invoiceId);
  return <Returns key={storageKey} {...props} storageKey={storageKey} />;
}

function Returns({ invoiceId, refresh, storageKey }: Props & { storageKey: string }) {
  const t = useTranslations("invoiceReturns"), common = useTranslations("common");
  const proof = useTranslations("publicReturn");
  const methods = useTranslations("paymentReceipt.methods");
  const locale = useLocale();
  const { isOnline } = useSync();
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
  const path = "/invoices/" + encodeURIComponent(invoiceId) + "/returns";
  const [plan, setPlan] = useState<ReturnPlan>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [pending, setPending] = useState(() => readReturnAttempt(storageKey, invoiceId));
  const [missing, setMissing] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [open, setOpen] = useState(!!pending);
  const [revision, setRevision] = useState<ReturnRevision>();
  const pendingAmount = pending?.confirmedRefundDelta ?? pending?.confirmedRefundAmount ?? 0;
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  useEffect(() => {
    migrateReturnAttempt(storageKey, invoiceId);
    function onStorage(event: StorageEvent) {
      if (event.key !== storageKey || sending.current) return;
      const other = readReturnAttempt(storageKey, invoiceId);
      setPending(other);
      setMissing(false);
      setCheckFailed(false);
      setRevision(undefined);
      if (!other) {
        setOpen(false);
        refresh();
      }
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storageKey, invoiceId, refresh]);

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

  function finish(body: ReturnSubmission, confirmed: boolean, changed = false) {
    clearSubmission(storageKey, body);
    const other = readReturnAttempt(storageKey, invoiceId);
    setPending(other);
    setOpen(!!other);
    if (confirmed) {
      void refreshReminderLedger(true).catch(() => toast.warning(t("ledgerPending")));
      if (changed || body.revisionId || body.items.some(item => item.restock)) void refreshProducts(true).catch(() => toast.warning(t("cachePending")));
    }
    refresh();
  }

  async function check(discard: boolean) {
    if (sending.current || !pending || !navigator.onLine || (discard && !missing)) return;
    sending.current = true;
    setBusy(true);
    setMissing(false);
    setCheckFailed(false);
    try {
      const result = await checkReturn(pending, invoiceId);
      if (result.status === "missing" && !discard) {
        setMissing(true);
        return;
      }
      if (result.status === "changed") {
        toast.info(locale === "id" ? "Retur ini sudah dikoreksi atau dibatalkan. Periksa riwayat terbaru."
          : "This return has been corrected or cancelled. Check the latest history.");
      } else if (result.status === "saved") {
        toast.success(t(pending.revisionId ? "revisionSaved" : "saved", { number: result.returnNumber }));
      }
      finish(pending, result.status !== "missing", result.status === "changed");
    } catch {
      setCheckFailed(true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function save(body: ReturnSubmission) {
    if (sending.current || !navigator.onLine || (pending && (!missing || pending !== body))) return;
    setMissing(false);
    setCheckFailed(false);
    if (!retainSubmission(storageKey, body, pending ? "resume" : "new")) {
      const other = readReturnAttempt(storageKey, invoiceId);
      setPending(other);
      if (pending && !other) {
        setOpen(false);
        refresh();
      } else if (!other || pending) {
        toast.error(locale === "id" ? "Retur belum dikirim. Periksa penyimpanan peramban."
          : "Return not sent. Check browser storage.");
      }
      return;
    }
    sending.current = true;
    setBusy(true);
    try {
      const { revisionId, ...payload } = body;
      const response = await authService.fetchWithAuth(returnPath(path, revisionId), { method: "POST", body: JSON.stringify(payload) });
      if (response.ok) {
        const { data } = await response.json();
        if (!data?.returnNumber) throw new Error();
        toast.success(t(revisionId ? "revisionSaved" : "saved", { number: data.replacementNumber ?? data.returnNumber }));
      } else if ([400, 403, 404, 409, 422].includes(response.status)) {
        const detail = await response.json().catch(() => null);
        const message = locale === "id" && typeof detail?.message === "string" ? detail.message : null;
        toast.error(message || t("changed"), { description: (body.confirmedRefundAmount || body.confirmedRefundDelta) ? t("verifyRefund") : undefined });
      } else throw new Error();
      finish(body, response.ok);
    } catch {
      setPending(body);
      setOpen(true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const available = plan?.items.some(item => item.availableQty > 0);
  const original = pending?.revisionId ? plan?.history.find(entry => entry.id === pending.revisionId) : undefined;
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
          {entry.id !== pending?.revisionId && (entry.publicId ? entry.reversedAt
            ? <Link className="inline-flex min-h-11 items-center underline" target="_blank" rel="noopener noreferrer"
                prefetch={false} href={"/retur/" + encodeURIComponent(entry.publicId)}>{t("openArchive")}</Link>
            : <CustomerDocumentLinks key={entry.publicId} publicId={entry.publicId}
                kind="return" returnNumber={entry.returnNumber} /> : <p className="text-muted-foreground">{t("inactive")}</p>)}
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
          <DialogHeader className="p-5 pr-10 pb-3 text-left">
            <DialogTitle>{t("uncertain")}</DialogTitle>
            <DialogDescription>{t(pending.revisionId ? pending.items.length ? "correctReturn" : "cancelReturn" : "create")}
              {plan && " · " + plan.invoiceNumber}{original && " · " + original.returnNumber}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 space-y-3 overflow-y-auto px-5 pb-4 text-sm wrap-anywhere">
            {plan && <p className="font-medium">{plan.freeInvoice ? proof("goodsOnly") : pending.revisionId
              ? pendingAmount ? t(pendingAmount > 0 ? "additionalRefund" : "refundReceived", {
                  amount: formatMoney(Math.abs(pendingAmount), plan.currencyCode, plan.currencyMinorUnit),
                }) : t("noTransfer")
              : t("refundAmount") + " " + formatMoney(pendingAmount, plan.currencyCode, plan.currencyMinorUnit)}</p>}
            {!plan && failed && <div role="alert">{t("loadFailed")} <Button variant="outline" onClick={reload}>{common("tryAgain")}</Button></div>}
            {pending.refundMethod && <p>{t("method")} · {methods(pending.refundMethod)}</p>}
            {!!pendingAmount && <p className="font-medium">{t("verifyRefund")}</p>}
            {plan && pending.items.length > 0 && <ul className="divide-y rounded-md border px-3">
              {pending.items.map(item => <li key={item.invoiceItemId} className="py-2">
                {item.qty.toLocaleString(locale, { maximumFractionDigits: 6 })} × {plan.items.find(row => row.invoiceItemId === item.invoiceItemId)?.description}
                {item.restock && " · " + t("restocked")}
              </li>)}
            </ul>}
            <p>{pending.reason}</p>
            {checkFailed ? <p role="alert">{locale === "id" ? "Status belum dapat diperiksa. Coba lagi saat tersambung."
              : "Status unavailable. Try checking again when connected."}</p>
              : missing ? <p role="alert">{locale === "id" ? "Perubahan belum ditemukan. Periksa rincian sebelum mengirim ulang."
                : "Change not found. Review the details before resending."}</p>
              : <p className="text-muted-foreground">{t("checkHint")}</p>}
            {!isOnline && <p role="status">{t("offline")}</p>}
          </div>
          <DialogFooter className="flex-wrap px-5 pb-5">
            <Button className="min-h-11" variant="outline" disabled={busy} onClick={() => setOpen(false)}>{common("close")}</Button>
            <SubmissionActions label={t("retry")} disabled={busy || !isOnline || (missing && !plan)}
              missing={missing} check={check} resend={() => save(pending)} />
          </DialogFooter>
        </> : plan && <InvoiceReturnForm plan={plan} path={path} save={save} saving={busy} revision={revision}
          close={() => setOpen(false)} reload={refresh} />}
      </DialogContent>
    </Dialog>
  </section>;
}
