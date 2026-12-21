"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CheckCircle2, X } from "lucide-react";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { refreshReminderLedger } from "@/lib/db/remote-cache";
import CandidatePicker, { SeparatePayment } from "./candidate-picker";
import { BankDate, base, money, type BankEntry, type Candidate, type SourceWarning } from "./reconciliation";
import { SourceReview } from "./source-review";

type Mode = "unlink" | "relink" | "move";
type Impact = {
  invoiceId: string; invoiceNumber: string; currencyCode: string; currencyMinorUnit: number;
  remainingBefore: number | string; remainingAfter: number | string;
  excessBefore?: number | string; excessAfter?: number | string; customerName?: string;
  receiptPublicId: string | null; receiptEffect: "keep" | "cancel" | "cancelled" | "create";
};
type Review = { source: Impact; target: Impact | null; reviewVersion: string; sourceWarning?: SourceWarning };
type Problem = "stale" | "denied" | "previewFailed" | "uncertain";

function InvoiceImpact({ side, target, saved, receiptId }: {
  side: Impact; target?: boolean; saved: boolean; receiptId?: string | null;
}) {
  const t = useTranslations("bankCorrection");
  const locale = useLocale();
  return <section className="min-w-0 space-y-2 rounded-md border p-3 text-sm" aria-label={t(target ? "target" : "source")}>
    <h3 className="text-muted-foreground">{t(target ? "target" : "source")}</h3>
    <p className="break-all font-semibold">{side.invoiceNumber}</p>
    {side.customerName && <p className="break-words">{side.customerName}</p>}
    <dl className="space-y-1">
      <div className="flex flex-wrap justify-between gap-x-3"><dt>{t("before")}</dt><dd className="break-all tabular-nums">{money(side.remainingBefore, side, locale)}</dd></div>
      <div className="flex flex-wrap justify-between gap-x-3"><dt>{t("after")}</dt><dd className="break-all font-semibold tabular-nums">{money(side.remainingAfter, side, locale)}</dd></div>
      {side.excessBefore != null && side.excessAfter != null && <div className="flex flex-wrap justify-between gap-x-3">
        <dt>{locale === "id" ? "Saldo lebih faktur" : "Invoice credit"}</dt>
        <dd className="break-all font-semibold tabular-nums">{money(side.excessBefore, side, locale)} → {money(side.excessAfter, side, locale)}</dd>
      </div>}
    </dl>
    <p>{t((saved ? "resultReceipt." : "reviewReceipt.") + side.receiptEffect)}</p>
    {saved && receiptId && <CustomerDocumentLinks kind="receipt" publicId={receiptId} />}
  </section>;
}

export default function CorrectionDialog({ entry, onClose, onReload, onSaved }: {
  entry: BankEntry; onClose: () => void; onReload: () => void; onSaved: () => void;
}) {
  const t = useTranslations("bankCorrection");
  const bank = useTranslations("bankReconciliation");
  const common = useTranslations("common");
  const locale = useLocale();
  const path = base + "/" + encodeURIComponent(entry.id);
  const linked = entry.status === "matched" && !entry.createdPayment;
  const crossDate = linked && !!entry.paymentDate && entry.paymentDate !== entry.date;
  const [mode, setMode] = useState<Mode | null>(linked ? null : "move");
  const [chosen, setChosen] = useState<Candidate | null>(null);
  const [saveExcess, setSaveExcess] = useState(false);
  const [separate, setSeparate] = useState(false);
  const [sourceChecked, setSourceChecked] = useState(false);
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [saved, setSaved] = useState<BankEntry | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const creditHeading = useRef<HTMLHeadingElement>(null);
  const blocked = problem === "stale" || problem === "denied";
  const canReview = mode && (mode === "unlink" || chosen) && reason.trim() && (!chosen?.excess || saveExcess) &&
    (!chosen?.nearbyVersion || separate) && (!review?.sourceWarning || (sourceChecked && !!review.sourceWarning.version));

  function select(item: Candidate | null) {
    setChosen(item);
    setSeparate(false);
    setSaveExcess(false);
    setProblem(null);
  }

  useEffect(() => {
    if (review) reviewHeading.current?.focus();
  }, [review, saved]);
  useEffect(() => { if (problem) alertRef.current?.focus(); }, [problem]);
  useEffect(() => { if (chosen?.excess) creditHeading.current?.focus(); }, [chosen]);

  async function submit() {
    if (inFlight.current || blocked || !canReview || saved) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const body = { mode, expectedVersion: entry.version, reason: reason.trim(),
        ...(chosen && { invoiceId: chosen.id, ...(chosen.paymentId && { paymentId: chosen.paymentId }) }),
        ...(separate && chosen?.nearbyVersion && { nearbyVersion: chosen.nearbyVersion }),
        ...(chosen?.excess && { saveExcess: true, expectedRemaining: chosen.remaining }),
        ...(review && { reviewVersion: review.reviewVersion }),
        ...(review?.sourceWarning && { sourceVersion: review.sourceWarning.version }),
      };
      const response = await authService.fetchWithAuth(path + (review ? "/correction" : "/correction/preview"), {
        method: "POST", body: JSON.stringify(body),
      });
      if ([401, 403].includes(response.status)) { setProblem("denied"); return; }
      if ([400, 404, 409, 422].includes(response.status)) { setProblem("stale"); return; }
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      if (review) {
        if (!data || data.id !== entry.id) throw new Error();
        void refreshReminderLedger().catch(() => {});
        setSaved(data);
        onSaved();
      } else {
        if (!data?.source || !data.reviewVersion) throw new Error();
        setSourceChecked(false);
        setReview(data);
      }
    } catch {
      setProblem(review ? "uncertain" : "previewFailed");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    await submit();
  }

  function close() {
    if (inFlight.current) return;
    if (problem === "uncertain" || problem === "stale") onReload();
    else onClose();
  }

  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent showCloseButton={false} className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
      onOpenAutoFocus={event => { event.preventDefault(); titleRef.current?.focus(); }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        const trigger = document.getElementById("bank-action-" + entry.id) ?? document.getElementById("bank-ledger-title");
        trigger?.focus();
      }}>
      <DialogHeader className="shrink-0 border-b px-4 py-3 text-left sm:px-6">
        <div className="flex items-center justify-between gap-2">
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">{t("title")}</DialogTitle>
          {review && !saved && !problem && <Button type="button" variant="ghost" size="icon-sm" disabled={busy}
            onClick={close} aria-label={common("cancel")}><X aria-hidden="true" /></Button>}
        </div>
        <DialogDescription className="break-words">
          {bank("transactionContext", { amount: money(entry.amount, entry, locale), account: entry.account, reference: entry.reference })}
          <BankDate date={entry.date} />
        </DialogDescription>
      </DialogHeader>
      <form className="flex min-h-0 flex-col" onSubmit={handleSubmit}>
        <div className="min-h-0 space-y-4 overflow-y-auto px-4 py-4 sm:px-6">
          {!review ? <>
            <div className="space-y-1 text-sm">
              <p className="break-words font-semibold">{t("source")} · {entry.invoiceNumber}</p>
              <p className="text-muted-foreground">{t(linked ? "linkedSource" : entry.status === "reversed" ? "reversedSource" : "bankSource")}</p>
              {crossDate && entry.paymentDate && <>
                <BankDate date={entry.paymentDate} statementDate={entry.date} payment />
                <p>{t("preservePaymentDay")}</p>
              </>}
            </div>
            {linked && <fieldset className="min-w-0 space-y-2" disabled={busy || blocked}>
              <legend className="mb-2 text-sm font-semibold">{t("action")}</legend>
              {(["unlink", "relink", "move"] as const).filter(value => !crossDate || value !== "move").map(value => <label key={value}
                className="flex cursor-pointer items-start gap-3 rounded-md border p-3 has-checked:border-primary has-checked:bg-accent/40">
                <input type="radio" name="bank-correction-mode" aria-label={t(value)} aria-describedby={"bank-" + value + "-hint"} checked={mode === value}
                  className="mt-1 accent-primary" onChange={() => { setMode(value); select(null); }} />
                <span className="min-w-0 space-y-1 text-sm"><span className="block font-medium">{t(value)}</span>
                  <span id={"bank-" + value + "-hint"} className="block text-muted-foreground">{t(value + "Hint")}</span></span>
              </label>)}
            </fieldset>}
            {mode && mode !== "unlink" && <CandidatePicker key={mode} path={path} statementDate={entry.date} correction={mode} selected={chosen}
              disabled={busy || blocked} onSelect={select} />}
            {chosen?.nearbyVersion && <SeparatePayment checked={separate} onChange={setSeparate} disabled={busy || blocked} />}
            {chosen?.excess ? <section className="space-y-2 break-words rounded-lg border p-3 text-sm">
              <h3 className="font-semibold outline-none" ref={creditHeading} tabIndex={-1}>
                {chosen.invoiceNumber} · {chosen.customerName}
              </h3>
              <p>{locale === "id" ? "Pelunasan faktur" : "Applied to invoice"} · {money(chosen.remaining, chosen, locale)}</p>
              <label className="flex min-h-11 cursor-pointer items-start gap-3 font-medium">
                <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-primary" checked={saveExcess}
                  disabled={busy || blocked} onChange={event => setSaveExcess(event.target.checked)} />
                <span>{locale === "id" ? "Simpan kelebihan" : "Save the excess of"} {money(chosen.excess, chosen, locale)}{" "}
                  {locale === "id" ? "sebagai saldo pelanggan ini." : "as credit for this customer."}</span>
              </label>
            </section> : null}
            {mode && <div className="space-y-1.5">
              <Label htmlFor="bank-correction-reason">{t("reason")}</Label>
              <Textarea id="bank-correction-reason" required maxLength={500} value={reason} disabled={busy || blocked}
                onChange={event => { setReason(event.target.value); setProblem(null); }} placeholder={t("reasonHint")} />
            </div>}
          </> : <>
            <h2 ref={reviewHeading} tabIndex={-1} className="flex items-center gap-2 font-semibold outline-none">
              {saved && <CheckCircle2 aria-hidden="true" className="size-5 shrink-0 text-primary" />}
              {t(saved ? "saved" : "reviewHeading")}
            </h2>
            {!saved && review.sourceWarning && <SourceReview entry={entry} warning={review.sourceWarning}
              checked={sourceChecked} onChange={setSourceChecked} disabled={busy || !!problem} />}
            <div className="space-y-1 text-sm">
              {mode && <p className="font-medium">{t(mode)}</p>}
              {chosen?.paymentDate && <BankDate date={chosen.paymentDate} statementDate={entry.date} payment />}
              {chosen?.receiptNumber && <p>{bank("recorded")} · {chosen.receiptNumber}</p>}
              <p className="whitespace-pre-wrap break-words"><span className="text-muted-foreground">{t("reason")} · </span>{reason.trim()}</p>
            </div>
            <div className="grid gap-3 sm:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]">
              <InvoiceImpact side={review.source} saved={!!saved} receiptId={review.source.receiptPublicId} />
              {review.target && <InvoiceImpact side={review.target} target saved={!!saved} receiptId={saved?.receiptPublicId} />}
            </div>
            {mode === "unlink" && <p className="text-sm text-muted-foreground">{t(saved ? "unmatchedDone" : "unmatchedNext")}</p>}
          </>}
          {problem && <p ref={alertRef} tabIndex={-1} role="alert" className="rounded-md border border-destructive/40 px-3 py-2 text-sm outline-none">{t(problem)}</p>}
        </div>
        <DialogFooter className="shrink-0 border-t px-4 py-3 sm:px-6">
          {saved ? <Button type="button" className="min-h-11" onClick={onClose}>{t("done")}</Button> :
            <>
              {review && !problem && !busy
                ? <Button type="button" className="min-h-11" variant="outline" onClick={() => { setReview(null); select(null); }}>{t("edit")}</Button>
                : <Button type="button" className="min-h-11" variant="outline" disabled={busy} onClick={close}>{common("cancel")}</Button>}
              {problem === "stale" ? <Button type="button" className="min-h-11" onClick={onReload}>{t("reload")}</Button> :
                problem !== "denied" && <Button type="submit" className="min-h-11" disabled={!canReview || busy}>
                  {busy ? (review ? bank("saving") : bank("loading")) : t(problem === "uncertain" ? "check" : review ? "confirm" : "review")}
                </Button>}
            </>}
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
