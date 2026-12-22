"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { useSync } from "@/components/sync-provider";
import { SubmissionActions } from "@/components/submission-actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { CashOutflowCheck } from "@/components/cash-outflow-check";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { clearSubmission, readSubmission, retainSubmission } from "@/lib/submission-recovery";
import { jakartaDay } from "@/lib/jakarta-date";
import { generateId } from "@/lib/id";
import { formatMoney, reportUnits, toMinorUnits } from "@/lib/money";
import { endpoint, validReview, type Review, type Use } from "./balance";
import { checkBalance, snapshot, type BalanceAttempt, type Selection } from "./balance-attempt";

type Problem = { text: string; reload?: boolean };

function amountInput(amount: Use["amount"] | undefined, digits: number) {
  if (!amount) return "";
  const text = String(amount).padStart(digits + 1, "0");
  return digits ? text.slice(0, -digits) + "." + text.slice(-digits) : text;
}

export function UseBalanceDialog({ source, kind, change, storageKey, initial, onClose, onSaved }: Selection & {
  storageKey: string; initial: BalanceAttempt | null; onClose: (reload: boolean) => void; onSaved: (item: Use | null) => void;
}) {
  const t = useTranslations("customerBalances");
  const common = useTranslations("common");
  const locale = useLocale();
  const { isOnline } = useSync();
  const original = change?.original;
  const cancel = change?.action === "cancel";
  const refund = kind === "refund";
  const { currencyCode, currencyMinorUnit: digits } = source;
  const [pending, setPending] = useState(initial);
  const [missing, setMissing] = useState(false);
  const [requestId] = useState(() => initial?.body.requestId ?? generateId());
  const [input, setInput] = useState(() => amountInput(initial?.body.amount ?? original?.amount, digits));
  const [targetId, setTargetId] = useState(cancel ? "" : initial?.body.targetInvoiceId ?? original?.targetInvoiceId ?? "");
  const [method, setMethod] = useState(initial?.body.method ?? original?.method ?? "transfer");
  const [cashAccountId, setCashAccountId] = useState(initial?.body.cashAccountId ?? initial?.review.cashAccountId ?? original?.cashAccountId ?? "");
  const [accountKind, setAccountKind] = useState<"bank" | "cash">();
  const [cashBlocked, setCashBlocked] = useState(false);
  const today = jakartaDay.format(new Date());
  const [date, setDate] = useState(initial?.body.date ?? original?.date ?? today);
  const [reason, setReason] = useState(initial?.body.reason ?? "");
  const [review, setReview] = useState<Review | null>(initial?.review ?? null);
  const [confirmed, setConfirmed] = useState(initial?.body.confirmed ?? false);
  const [problem, setProblem] = useState<Problem | null>(initial ? { text: t("uncertain") } : null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const target = source.targets.find(row => row.invoiceId === targetId);
  const sameTarget = !!targetId && targetId === original?.targetInvoiceId;
  const earliest = target && target.issueDate > source.earliestDate ? target.issueDate : source.earliestDate;
  const amount = cancel ? 0 : toMinorUnits(input.trim().replace(",", "."), digits);
  const accountChanged = cashAccountId !== (original?.cashAccountId ?? "");
  const mismatch = refund && original && !cancel && !review && !!cashAccountId &&
    (accountChanged || method !== original.method) && accountKind !== (method === "cash" ? "cash" : "bank");
  const shortfall = review?.accountImpacts?.find(row => row.kind === "cash" &&
    BigInt(row.after) < BigInt(0) && BigInt(row.after) < BigInt(row.before));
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
  const unchanged = original && !cancel && Number(original.amount) === amount &&
    (refund ? method === original.method && !accountChanged : sameTarget);
  const validDate = !!change || (date && date >= earliest && date <= today);
  const needsConfirmation = !!change || refund;
  const ready = !cashBlocked && !shortfall && !mismatch && !issue && !unchanged && !original?.reversal && (cancel || refund || target || sameTarget) &&
    validDate && reason.trim() && (!needsConfirmation || !review || confirmed);
  const fields = "min-h-11 w-full min-w-0 rounded-md border bg-background px-3 text-sm";
  const close = () => { if (!sending.current) onClose(!!problem?.reload || !!pending); };

  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    heading.current?.focus();
  }, [review]);
  useEffect(() => { if (problem) alert.current?.focus(); }, [problem]);

  function saved(attempt: BalanceAttempt, data: Use | {
    action: string; originalProofNumber: string; replacement: Use | null;
  }) {
    if (!data || (change ? !("action" in data) || data.action !== change.action ||
      data.originalProofNumber !== change.original.proofNumber : "action" in data)) throw new Error();
    const item = "replacement" in data ? data.replacement : data;
    if (cancel ? item !== null : !item?.id || !item.proofNumber || item.kind !== kind || Number(item.amount) !== amount ||
        (refund ? item.method !== method || (item.cashAccountId ?? "") !== cashAccountId : item.targetInvoiceId !== targetId)) throw new Error();
    clearSubmission(storageKey, attempt);
    onSaved(item);
  }

  async function check(discard: boolean) {
    if (!pending || !navigator.onLine || sending.current) return;
    sending.current = true;
    setBusy(true);
    setMissing(false);
    try {
      const data = await checkBalance(pending);
      if (data.status === "saved") return saved(pending, data.result);
      if (data.status === "missing" && !discard) {
        setMissing(true);
        setProblem({ text: locale === "id" ? "Transaksi belum ditemukan. Periksa rincian sebelum mengirim ulang."
          : "Transaction not found. Review the details before resending." });
        return;
      }
      clearSubmission(storageKey, pending);
      if (data.status === "deleted") toast.info(locale === "id" ? "Transaksi sudah berubah. Periksa riwayat saldo."
        : "The transaction changed. Check the balance history.");
      onClose(true);
    } catch {
      setProblem({ text: t("uncertain") });
    } finally { sending.current = false; setBusy(false); }
  }

  async function submit() {
    if (!(pending ? missing : ready) || !navigator.onLine || sending.current || problem?.reload) return;
    const body = pending?.body ?? { requestId, reason: reason.trim(),
      ...(change ? { action: change.action } : { kind, date }),
      ...(!cancel && refund && cashAccountId && { cashAccountId }),
      ...(!cancel && { amount, ...(refund ? { method } : { targetInvoiceId: targetId }) }),
      ...(needsConfirmation && review && { confirmed }),
    };
    const attempt = pending ?? (review && snapshot({ source, change, kind, review, body: { ...body, reviewVersion: review.reviewVersion } }));
    if (attempt && !retainSubmission(storageKey, attempt, pending ? "resume" : "new")) {
      if (pending || readSubmission(storageKey)) {
        toast.info(t("changed"));
        onClose(true);
      } else setProblem({ text: locale === "id" ? "Aktifkan penyimpanan peramban untuk mencatat transaksi."
        : "Enable browser storage to record the transaction." });
      return;
    }
    setMissing(false);
    sending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const path = endpoint + "/" + encodeURIComponent(source.invoiceId) +
        (original ? "/uses/" + encodeURIComponent(original.id) + "/change" : "") + (review ? "" : "/preview");
      const response = await authService.fetchWithAuth(path, { method: "POST", body: JSON.stringify(attempt?.body ?? body) });
      const result = await response.json().catch(() => null);
      if ([400, 403, 404, 409, 422].includes(response.status)) {
        if (attempt) clearSubmission(storageKey, attempt);
        setPending(null);
        const message = locale === "id" && typeof result?.message === "string" ? result.message : t("changed");
        setProblem({ text: message, reload: !!review || response.status !== 400 });
        return;
      }
      if (!response.ok) throw new Error();
      const data = result?.data;
      if (attempt) {
        saved(attempt, data);
      } else {
        if (!validReview(data, source, amount, targetId, original, body)) throw new Error();
        setReview(data);
      }
    } catch {
      setPending(attempt);
      setProblem({ text: t(attempt ? "uncertain" : "previewFailed") });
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
            {!cancel && refund && <CashAccountPicker direction="outgoing" currencyCode={currencyCode} date={date}
              value={cashAccountId} onChange={setCashAccountId} disabled={busy || !!problem?.reload}
              required={!!original?.cashAccountId} onSelectedKind={setAccountKind} />}
            {mismatch && <p role="alert" className="text-destructive">{t(method === "cash" ? "chooseCash" : "chooseBank")}</p>}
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
            {refund && cashAccountId && <CashAccountPicker direction="outgoing" currencyCode={currencyCode}
              date={date} value={cashAccountId} onChange={setCashAccountId} disabled />}
          </div>}
          {!pending && !change && refund && <CashOutflowCheck accountId={cashAccountId} amount={amount}
            digits={digits} onBlocked={setCashBlocked} />}
          <dl className="space-y-1 rounded-lg border p-3 [&_dd]:break-words [&_dd]:font-medium [&_dd]:tabular-nums [&_dt]:text-muted-foreground">
            <dt>{t("balanceChange")}</dt>
            <dd>{format(review.availableBefore)} → {format(review.availableAfter)}</dd>
            {review.accountImpacts?.map(row => <Fragment key={row.id}>
              <dt className="mt-3 wrap-anywhere">{row.account}</dt>
              <dd>{format(row.before, row.currencyMinorUnit)} → {format(row.after, row.currencyMinorUnit)}</dd>
              {row.alreadyCounted && <dd className="text-xs text-muted-foreground">{t("alreadyCounted")}</dd>}
            </Fragment>)}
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
          {shortfall && <p role="alert" className="text-destructive">{t("shortfall", {
            amount: format(String(-BigInt(shortfall.after)), shortfall.currencyMinorUnit),
          })}</p>}
          <p className="break-words">{t(change ? "changeReason" : "reason")} · {reason.trim()}</p>
          {change && <p>{t(refund ? "checkRefund" : "checkReceipt")}</p>}
          {needsConfirmation ? <label className="flex items-start gap-2 rounded-md border p-3">
            <input type="checkbox" checked={confirmed} disabled={busy || cashBlocked || !!shortfall || !!pending || !!problem?.reload} className="mt-0.5 size-5 shrink-0"
              onChange={event => setConfirmed(event.target.checked)} />{t(change ? "confirmChange" : "confirmRefund")}
          </label> : <p>{t("noncash")}</p>}
        </>}
      </div>
      <div className="space-y-2 border-t p-4 text-sm">
        {!isOnline && <p>{t("offline")}</p>}
        {problem && <p role="alert" tabIndex={-1} ref={alert} className="max-h-[16dvh] overflow-y-auto text-destructive">{problem.text}</p>}
        <DialogFooter className="flex-row flex-wrap justify-end">
          <Button variant="outline" disabled={busy} className="min-h-11" onClick={() => {
            if (review && !problem?.reload && !pending) { setReview(null); setConfirmed(false); setProblem(null); }
            else close();
          }}>{review && !problem?.reload && !pending ? t("edit") : common("close")}</Button>
          {pending ? <SubmissionActions disabled={busy || !isOnline} label={t("retry")} missing={missing} check={check} resend={submit} /> :
            problem?.reload ? <Button className="min-h-11" onClick={() => onClose(true)}>{t("refresh")}</Button> :
            <Button disabled={busy || !isOnline || !ready} className="min-h-11" onClick={submit}>
              {busy ? common("loading") : t(!review ? "review" : cancel ? "saveCancellation" :
                change ? "saveCorrection" : refund ? "saveRefund" : "saveApply")}
            </Button>}
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>;
}
