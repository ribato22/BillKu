"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, reportUnits, toMinorUnits } from "@/lib/money";
import { endpoint, validReview, type Change, type Source, type Review, type Use } from "./balance";

type Problem = { text: string; reload?: boolean; uncertain?: boolean };

function amountInput(original: Use | undefined, digits: number) {
  if (!original) return "";
  const text = String(original.amount).padStart(digits + 1, "0");
  return digits ? text.slice(0, -digits) + "." + text.slice(-digits) : text;
}

export function UseBalanceDialog({ source, kind, change, onClose, onSaved }: {
  source: Source; kind: Use["kind"]; change?: Change; onClose: (reload: boolean) => void; onSaved: (item: Use | null) => void;
}) {
  const t = useTranslations("customerBalances");
  const common = useTranslations("common");
  const locale = useLocale();
  const { isOnline } = useSync();
  const original = change?.original;
  const cancel = change?.action === "cancel";
  const refund = kind === "refund";
  const { currencyCode, currencyMinorUnit: digits } = source;
  const [requestId] = useState(() => crypto.randomUUID());
  const [input, setInput] = useState(() => amountInput(original, digits));
  const [targetId, setTargetId] = useState(cancel ? "" : original?.targetInvoiceId ?? "");
  const [method, setMethod] = useState<string>(original?.method ?? "transfer");
  const [cashAccountId, setCashAccountId] = useState("");
  const today = jakartaDay.format(new Date());
  const [date, setDate] = useState(original?.date ?? today);
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const target = source.targets.find(row => row.invoiceId === targetId);
  const sameTarget = !!targetId && targetId === original?.targetInvoiceId;
  const earliest = target && target.issueDate > source.earliestDate ? target.issueDate : source.earliestDate;
  const amount = cancel ? 0 : toMinorUnits(input.trim().replace(",", "."), digits);
  const format = (value: number | string, unit = digits) => formatMoney(value, currencyCode, unit);

  function amountIssue() {
    if (cancel) return "";
    if (!(amount > 0)) return t("invalidAmount", { digits });
    if (BigInt(amount) > BigInt(source.available) + BigInt(original?.amount ?? 0) - BigInt(source.sourceRemaining ?? 0)) return t("exceeds");
    if (target) {
      const targetDigits = target.currencyMinorUnit;
      const precision = Math.max(digits, targetDigits);
      const scaled = reportUnits(amount, digits, precision);
      if (scaled % reportUnits(1, targetDigits, precision)) return t("precision", { digits: targetDigits });
      const restored = sameTarget ? reportUnits(original!.amount, digits, precision) : BigInt(0);
      if (scaled > reportUnits(target.remaining, targetDigits, precision) + restored) return t("exceedsTarget");
    }
    return "";
  }
  const issue = amountIssue();
  const unchanged = original && !cancel && Number(original.amount) === amount && (refund ? method === original.method : sameTarget);
  const validDate = !!change || (date && date >= earliest && date <= today);
  const needsConfirmation = !!change || refund;
  const ready = !issue && !unchanged && !original?.reversal && (cancel || refund || target || sameTarget) &&
    validDate && reason.trim() && (!needsConfirmation || !review || confirmed);
  const fields = "min-h-11 w-full min-w-0 rounded-md border bg-background px-3 text-sm";
  const close = () => { if (!sending.current) onClose(!!problem?.reload || !!problem?.uncertain); };

  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    heading.current?.focus();
  }, [review]);
  useEffect(() => { if (problem) alert.current?.focus(); }, [problem]);

  async function submit() {
    if (!ready || !navigator.onLine || sending.current || problem?.reload) return;
    const body = { requestId, reason: reason.trim(),
      ...(change ? { action: change.action } : { kind, date }),
      ...(!change && refund && cashAccountId && { cashAccountId }),
      ...(!cancel && { amount, ...(refund ? { method } : { targetInvoiceId: targetId }) }),
      ...(review && { reviewVersion: review.reviewVersion, ...(needsConfirmation && { confirmed }) }),
    };
    sending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const path = endpoint + "/" + encodeURIComponent(source.invoiceId) +
        (original ? "/uses/" + encodeURIComponent(original.id) + "/change" : "") + (review ? "" : "/preview");
      const response = await authService.fetchWithAuth(path, { method: "POST", body: JSON.stringify(body) });
      const result = await response.json().catch(() => null);
      if ([400, 403, 404, 409, 422].includes(response.status)) {
        const message = locale === "id" && typeof result?.message === "string" ? result.message : t("changed");
        setProblem({ text: message, reload: !!review || response.status !== 400 });
        return;
      }
      if (!response.ok) throw new Error();
      const data = result?.data;
      if (review) {
        if (change && (data?.action !== change.action || data.originalProofNumber !== change.original.proofNumber)) throw new Error();
        const item = change ? data.replacement : data;
        if (cancel ? item !== null : !item?.id || !item.proofNumber || item.kind !== kind || Number(item.amount) !== amount ||
            (refund ? item.method !== method : item.targetInvoiceId !== targetId)) throw new Error();
        onSaved(item);
      } else {
        if (!validReview(data, source, amount, targetId, original)) throw new Error();
        setReview(data);
      }
    } catch {
      setProblem(review ? { uncertain: true, text: t("uncertain") } : { text: t("previewFailed") });
    } finally { sending.current = false; setBusy(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent showCloseButton={false} className="max-h-[92dvh] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0">
      <DialogHeader className="min-w-0 space-y-1 border-b p-4 text-left">
        <DialogTitle tabIndex={-1} ref={heading} className="outline-none">
          {t(change ? cancel ? "cancelTitle" : "correctTitle" : review ? "review" : kind)}
        </DialogTitle>
        <DialogDescription className="break-words">{source.customerName} · {source.invoiceNumber}</DialogDescription>
      </DialogHeader>
      <div ref={content} className="min-w-0 space-y-4 overflow-y-auto p-4 text-sm">
        {original && <div className="space-y-1 rounded-md bg-muted/50 p-3 wrap-anywhere">
          <p className="text-muted-foreground">{t("previous")} · {original.proofNumber}</p>
          <p className="font-medium tabular-nums">{format(original.amount)} · {refund
            ? t(original.method === "cash" ? "cash" : "transfer") : original.targetInvoiceNumber}</p>
          <p>{original.date} WIB · {t("keepDate")}</p>
        </div>}
        {!review ? <>
          <p className="flex flex-wrap justify-between gap-2 text-muted-foreground">{t("available")}
            <strong className="break-all text-foreground tabular-nums">{format(source.available)}</strong>
          </p>
          {change && source.sourceRemaining != null && <p className="text-muted-foreground">
            {t("due")} · {source.invoiceNumber} · {format(source.sourceRemaining)}. {locale === "id"
              ? "Saldo yang dikembalikan akan melunasi tagihan ini terlebih dahulu."
              : "Restored credit goes toward this invoice first."}
          </p>}
          <p>{t(change ? refund ? "checkRefund" : "checkReceipt" : refund ? "recordOnly" : "noncash")}</p>
          <fieldset disabled={busy || !!problem?.reload} className="min-w-0 space-y-3">
            {!cancel && (refund ? <label className="block space-y-1">
              <span>{t("via")}</span>
              <select className={fields} value={method} onChange={event => setMethod(event.target.value)}>
                <option value="transfer">{t("transfer")}</option><option value="cash">{t("cash")}</option>
              </select>
            </label> : <div className="space-y-1">
              <label htmlFor="balance-target">{t("target")}</label>
              <select id="balance-target" className={fields} value={targetId} onChange={event => setTargetId(event.target.value)}>
                <option value="">{t("choose")}</option>
                {original?.targetInvoiceId && <option value={original.targetInvoiceId}>
                  {original.targetInvoiceNumber} · {t("sameTarget")}
                </option>}
                {source.targets.filter(row => row.invoiceId !== original?.targetInvoiceId &&
                  (!original || row.issueDate <= original.date)).map(row => <option key={row.invoiceId} value={row.invoiceId}>
                  {row.invoiceNumber} · {format(row.remaining, row.currencyMinorUnit)}
                </option>)}
              </select>
              {target && <p className="text-xs text-muted-foreground">{t("due")} · {format(target.remaining, target.currencyMinorUnit)}</p>}
            </div>)}
            {!cancel && <div className="space-y-1">
              <label htmlFor="balance-amount">{t("amount")} ({currencyCode})</label>
              <Input id="balance-amount" className="min-h-11" autoComplete="off" inputMode={digits ? "decimal" : "numeric"}
                value={input} maxLength={30} onChange={event => setInput(event.target.value)} aria-invalid={!!input && !!issue} />
              {!!input && !!issue && <p role="alert" className="text-destructive">{issue}</p>}
              {unchanged && <p className="text-xs text-muted-foreground">{t("unchanged")}</p>}
            </div>}
            {!change && <div className="space-y-1">
              <label htmlFor="balance-date">{t("date")}</label>
              <Input id="balance-date" type="date" className="min-h-11" min={earliest} max={today}
                value={date} aria-invalid={!validDate} onChange={event => setDate(event.target.value)} />
              {!validDate && <p role="alert" className="text-destructive">{t("dateRange", { earliest, today })}</p>}
            </div>}
            {!change && refund && <CashAccountPicker direction="outgoing" currencyCode={currencyCode} date={date}
              value={cashAccountId} onChange={setCashAccountId} disabled={busy || !!problem?.reload} />}
            <label className="block space-y-1">
              <span>{t(change ? "changeReason" : "reason")}</span>
              <Textarea maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
            </label>
          </fieldset>
        </> : <>
          {!cancel && <div className="space-y-1">
            <p>{refund ? t("via") + " · " + t(method === "cash" ? "cash" : "transfer") : t("applied", { number: review.targetInvoiceNumber! })}</p>
            <p className="break-all text-xl font-semibold tabular-nums">{format(amount)}</p>
            {!change && <p className="text-muted-foreground">{date} WIB</p>}
            {!change && refund && cashAccountId && <CashAccountPicker direction="outgoing" currencyCode={currencyCode}
              date={date} value={cashAccountId} onChange={setCashAccountId} disabled />}
          </div>}
          <dl className="space-y-1 rounded-lg border p-3 [&_dd]:break-words [&_dd]:font-medium [&_dd]:tabular-nums [&_dt]:text-muted-foreground">
            <dt>{t("balanceChange")}</dt>
            <dd>{format(review.availableBefore)} → {format(review.availableAfter)}</dd>
            {review.sourceRemainingBefore != null && review.sourceRemainingAfter != null && <>
              <dt className="mt-3">{t("due")} · {source.invoiceNumber}</dt>
              <dd>{format(review.sourceRemainingBefore)} → {format(review.sourceRemainingAfter)}</dd>
            </>}
            {change && !refund && review.oldTargetCreditBefore != null && review.oldTargetCreditAfter != null &&
              BigInt(review.oldTargetCreditBefore) > BigInt(review.oldTargetCreditAfter) && <>
                <dt className="mt-3">{t("available")} · {review.oldTargetInvoiceNumber}</dt>
                <dd>{format(review.oldTargetCreditBefore, review.oldTargetMinorUnit!)} → {format(review.oldTargetCreditAfter, review.oldTargetMinorUnit!)}</dd>
              </>}
            {change && !refund && !sameTarget && <><dt className="mt-3">{t("due")} · {review.oldTargetInvoiceNumber}</dt>
              <dd>{format(review.oldTargetBefore!, review.oldTargetMinorUnit!)} → {format(review.oldTargetAfter!, review.oldTargetMinorUnit!)}</dd></>}
            {!refund && !cancel && <><dt className="mt-3">{t("due")} · {review.targetInvoiceNumber}</dt>
              <dd>{format(review.targetBefore!, review.targetMinorUnit!)} → {format(review.targetAfter!, review.targetMinorUnit!)}</dd></>}
          </dl>
          <p className="break-words">{t(change ? "changeReason" : "reason")} · {reason.trim()}</p>
          {change && <p>{t(refund ? "checkRefund" : "checkReceipt")}</p>}
          {needsConfirmation ? <label className="flex items-start gap-2 rounded-md border p-3">
            <input type="checkbox" checked={confirmed} disabled={busy || !!problem?.uncertain || !!problem?.reload} className="mt-0.5 size-5 shrink-0"
              onChange={event => setConfirmed(event.target.checked)} />{t(change ? "confirmChange" : "confirmRefund")}
          </label> : <p>{t("noncash")}</p>}
        </>}
      </div>
      <div className="space-y-2 border-t p-4 text-sm">
        {!isOnline && <p>{t("offline")}</p>}
        {problem && <p role="alert" tabIndex={-1} ref={alert} className="max-h-[16dvh] overflow-y-auto text-destructive">{problem.text}</p>}
        <DialogFooter className="flex-row flex-wrap justify-end">
          <Button variant="outline" disabled={busy} className="min-h-11" onClick={() => {
            if (review && !problem?.reload && !problem?.uncertain) { setReview(null); setConfirmed(false); setProblem(null); }
            else close();
          }}>{review && !problem?.reload && !problem?.uncertain ? t("edit") : common("close")}</Button>
          {problem?.reload ? <Button className="min-h-11" onClick={() => onClose(true)}>{t("refresh")}</Button> :
            <Button disabled={busy || !isOnline || !ready} className="min-h-11" onClick={submit}>
              {busy ? common("loading") : t(problem?.uncertain ? "retry" : !review ? "review" : cancel ? "saveCancellation" :
                change ? "saveCorrection" : refund ? "saveRefund" : "saveApply")}
            </Button>}
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>;
}
