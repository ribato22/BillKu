"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { refreshReminderLedger } from "@/lib/db/remote-cache";
import { AllocationEditor, checkedAmount, inputFor, type Choice, type Selected } from "./allocation-editor";
import { base, money, pageSize, useLedgerPage, type AllocationEffect, type BankEntry, type SourceWarning } from "./reconciliation";
import { SourceReview } from "./source-review";

type Review = {
  reviewVersion: string;
  sourceWarning?: SourceWarning;
  lines: (AllocationEffect & {
    invoiceId: string; customerName: string; remainingBefore: number | string; remainingAfter: number | string; currencyMinorUnit: number;
  })[];
};
type Problem = { text: string; reload?: boolean; uncertain?: boolean };

export default function AllocationDialog({ entry, onClose, onMatch, onSaved, onReload }: {
  onMatch: () => void;
  entry: BankEntry; onClose: () => void; onSaved: (cancelled: boolean) => void; onReload: () => void;
}) {
  const t = useTranslations("bankAllocation"), bank = useTranslations("bankReconciliation");
  const correct = useTranslations("bankCorrection"), common = useTranslations("common");
  const locale = useLocale();
  const { isOnline } = useSync();
  const path = base + "/" + encodeURIComponent(entry.id);
  const candidates = path + "/allocation-candidates";
  const initial = useLedgerPage<Choice>(candidates + "?q=&page=1&pageSize=" + pageSize, 0);
  const [changes, setChanges] = useState<Selected[] | null>(null);
  const [excessInvoiceId, setExcessInvoiceId] = useState<string | null>(null);
  const [cancel, setCancel] = useState(false);
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [sourceChecked, setSourceChecked] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const previous = entry.allocations ?? [];
  const correcting = previous.length > 0;
  const unavailable = previous.filter(line => !initial?.current?.some(c => c.invoiceId === line.invoiceId));
  const selected = changes ?? previous.flatMap(line => {
    const choice = initial?.current?.find(c => c.invoiceId === line.invoiceId);
    return choice ? [{ ...choice, input: inputFor(line.amount - (line.excess ?? 0), entry.currencyMinorUnit) }] : [];
  });
  const rows = selected.map(line => ({ invoiceId: line.invoiceId, ...checkedAmount(line, entry) }));
  const left = rows.reduce((sum, row) => sum - BigInt(row.amount), BigInt(entry.amount));
  const unassigned = left > 0 && rows.length >= 2 && !rows.some(row => row.error);
  const eligible = unassigned ? selected.filter((line, index) => {
    const applied = rows[index].amount;
    // A later credit use can change today's capacity. The original receipt can still be kept intact.
    const kept = previous.some(p => p.invoiceId === line.invoiceId && p.excess === Number(left) && p.amount === applied + p.excess);
    return kept || (line.canReceiveExcess && BigInt(applied) === BigInt(line.available) && left % BigInt(line.step) === BigInt(0));
  }) : [];
  const credit = eligible.find(line => line.invoiceId === excessInvoiceId);
  const changed = previous.length !== rows.length || rows.some(row => {
    const excess = row.invoiceId === credit?.invoiceId ? Number(left) : 0;
    return !previous.some(line => line.invoiceId === row.invoiceId && line.amount === row.amount + excess && (line.excess ?? 0) === excess);
  });
  const sourceReady = !review?.sourceWarning || (sourceChecked && !!review.sourceWarning.version);
  const valid = sourceReady && !!initial && !initial.error && (!correcting || !!reason.trim()) && (cancel ? correcting :
    !unavailable.length && changed && rows.length >= 2 && rows.length <= 20 && !rows.some(row => row.error) && (left === BigInt(0) || !!credit));
  const reload = problem?.reload || initial?.error;
  const currency = (value: number | string) => money(value, entry, locale);
  const close = problem?.uncertain || reload ? onReload : onClose;

  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    heading.current?.focus();
  }, [review]);
  useEffect(() => { if (problem) alert.current?.focus(); }, [problem]);

  async function submit() {
    if (!valid || sending.current || !navigator.onLine || reload) return;
    const commit = !!review;
    const allocations = cancel ? [] : rows.map(({ invoiceId, amount }) => ({ invoiceId, amount }));
    const body = { expectedVersion: entry.version, allocations, ...(!cancel && credit && { excessInvoiceId: credit.invoiceId }), ...(review && {
      reviewVersion: review.reviewVersion, ...(correcting && { reason: reason.trim() }),
      ...(review.sourceWarning && { sourceVersion: review.sourceWarning.version }),
    }) };
    sending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const response = await authService.fetchWithAuth(path + (commit ? "/allocations" : "/allocations/preview"), {
        method: "POST", body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => null);
      if ([400, 403, 404, 409, 422].includes(response.status)) {
        const text = locale === "id" && typeof result?.message === "string" ? result.message :
          response.status === 403 ? correct("denied") : t("changed");
        setProblem({ text, reload: true });
        return;
      }
      if (!response.ok) throw new Error();
      const data = result?.data;
      if (!commit) {
        if (!data?.reviewVersion || !Array.isArray(data.lines) || !data.lines.length) throw new Error();
        setSourceChecked(false);
        setReview(data);
      } else {
        if (data?.id !== entry.id || !Array.isArray(data.allocations) || data.allocations.length !== allocations.length) throw new Error();
        void refreshReminderLedger().catch(() => {});
        onSaved(cancel);
      }
    } catch {
      setProblem({ uncertain: commit, text: commit ? t("uncertain") : correct("previewFailed") });
    } finally { sending.current = false; setBusy(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !sending.current) close(); }}>
    <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl" showCloseButton={!busy}
      onOpenAutoFocus={event => { event.preventDefault(); heading.current?.focus(); }}>
      <DialogHeader className="border-b px-4 py-4 pr-10 text-left">
        <DialogTitle className="outline-none" ref={heading} tabIndex={-1}>
          {t(review ? "impact" : correcting ? "correct" : "start")}
        </DialogTitle>
        <DialogDescription className="max-h-[15dvh] overflow-y-auto break-words">
          {bank("transactionContext", { amount: currency(entry.amount), account: entry.account, reference: entry.reference })} · {entry.date} WIB
        </DialogDescription>
      </DialogHeader>
      <div ref={content} className="min-h-0 space-y-4 overflow-y-auto p-4 text-sm">
        {!initial ? <p role="status">{bank("loading")}</p> : initial.error ? <p role="alert">{bank("loadError")}</p> :
          review ? <>
            {review.sourceWarning && <SourceReview entry={entry} warning={review.sourceWarning} checked={sourceChecked}
              onChange={setSourceChecked} disabled={busy || !!problem} onMatch={correcting ? undefined : onMatch} />}
            {cancel && <p>{correct("unmatchedNext")}</p>}
            {correcting && <p className="break-words">{correct("reason")} · {reason.trim()}</p>}
            {review.lines.map(line => {
              const unit = { currencyCode: entry.currencyCode, currencyMinorUnit: line.currencyMinorUnit };
              return <section aria-label={line.invoiceNumber} key={line.invoiceId} className="space-y-2 break-words rounded-lg border p-3">
                <h3 className="font-semibold">{line.invoiceNumber} · {line.customerName}</h3>
                <p className="font-medium tabular-nums">{currency(line.previousAmount)} → {currency(line.amount)}</p>
                <dl className="space-y-1 tabular-nums">
                  {!!(line.previousExcess || line.excess) && <>
                    <div className="flex flex-wrap justify-between gap-x-2">
                      <dt>{locale === "id" ? "Untuk faktur" : "Applied to invoice"}</dt>
                      <dd>{currency(line.previousAmount - (line.previousExcess ?? 0))} → {currency(line.amount - (line.excess ?? 0))}</dd>
                    </div>
                    <div className="flex flex-wrap justify-between gap-x-2 font-medium text-primary">
                      <dt>{locale === "id" ? "Saldo pelanggan" : "Customer credit"}</dt>
                      <dd>{currency(line.previousExcess ?? 0)} → {currency(line.excess ?? 0)}</dd>
                    </div>
                  </>}
                  <div className="flex flex-wrap justify-between gap-x-2"><dt>{correct("before")}</dt><dd>{money(line.remainingBefore, unit, locale)}</dd></div>
                  <div className="flex flex-wrap justify-between gap-x-2"><dt>{correct("after")}</dt><dd>{money(line.remainingAfter, unit, locale)}</dd></div>
                </dl>
                <p>{line.receiptEffect === "replace" ? t("replace") : correct("reviewReceipt." + line.receiptEffect)}</p>
              </section>;
            })}
          </> : <>
            {correcting && <fieldset className="min-w-0 space-y-2" disabled={busy}>
              <label className="flex min-h-11 items-center gap-2 font-medium">
                <input className="size-5 shrink-0 accent-primary" type="checkbox" checked={cancel}
                  onChange={event => { setCancel(event.target.checked); setExcessInvoiceId(null); setProblem(null); }} />{t("cancelAll")}
              </label>
              {cancel && <p>{t("cancelHint")}</p>}
              <label className="grid gap-1.5 font-medium">{correct("reason")}
                <Textarea required maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
              </label>
            </fieldset>}
            {!!unavailable.length && <p role="alert" className="break-words text-destructive">
              {t("unavailable", { numbers: unavailable.map(line => line.invoiceNumber).join(", ") })}
            </p>}
            {!cancel && <AllocationEditor entry={entry} selected={selected} change={value => {
              setChanges(value); setExcessInvoiceId(null); setProblem(null);
            }} eligible={eligible} excessInvoiceId={excessInvoiceId} onExcess={value => { setExcessInvoiceId(value); setProblem(null); }}
              disabled={busy || !!reload} left={left} first={initial} path={candidates} />}
          </>}
      </div>
      <div className="space-y-2 border-t p-4 text-sm">
        {!review && !cancel && !reload && initial && <p role="status" className="break-words font-medium tabular-nums">
          {credit ? <>{locale === "id" ? "Saldo pelanggan" : "Customer credit"} · {currency(String(left))} · {credit.invoiceNumber}</> :
            t(left < 0 ? "excess" : "left", { amount: currency(String(left < 0 ? -left : left)) })}
          {rows.length < 2 && " · " + t("minimum")}
          {unassigned && !eligible.length && <span className="block text-xs font-normal text-muted-foreground">
            {locale === "id" ? "Bagi seluruh transfer atau lunasi satu faktur dengan presisi yang sesuai untuk menyimpan saldo." :
              "Allocate the full transfer or fully cover an invoice with compatible precision to save credit."}
          </span>}
        </p>}
        {!isOnline && <p>{t("offline")}</p>}
        {problem && <p role="alert" tabIndex={-1} ref={alert} className="max-h-[18dvh] overflow-y-auto break-words text-destructive">{problem.text}</p>}
        <DialogFooter className="flex-row flex-wrap justify-end">
          <Button variant="outline" disabled={busy} className="min-h-11" onClick={() => {
            if (review && !problem?.uncertain && !reload) { setReview(null); setProblem(null); }
            else close();
          }}>{review && !problem?.uncertain && !reload ? correct("edit") : common("close")}</Button>
          {reload ? <Button className="min-h-11" onClick={onReload}>{correct("reload")}</Button> :
            <Button disabled={!valid || busy || !isOnline} variant={review && cancel ? "destructive" : "default"}
              className="min-h-11" onClick={submit}>
              {busy ? bank("saving") : problem?.uncertain ? t("check") : t(!review ? "review" : cancel ? "confirmCancel" : "confirm")}
            </Button>}
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>;
}
