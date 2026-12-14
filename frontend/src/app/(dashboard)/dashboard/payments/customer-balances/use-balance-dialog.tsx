"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, reportUnits, toMinorUnits } from "@/lib/money";
import { endpoint, type Source, type Review, type Use } from "./balance";

type Problem = { text: string; reload?: boolean; uncertain?: boolean };

export function UseBalanceDialog({ source, kind, onClose, onSaved }: {
  source: Source; kind: Use["kind"]; onClose: (reload: boolean) => void; onSaved: (item: Use) => void;
}) {
  const t = useTranslations("customerBalances");
  const common = useTranslations("common");
  const locale = useLocale();
  const { isOnline } = useSync();
  const [requestId] = useState(() => crypto.randomUUID());
  const [input, setInput] = useState("");
  const [targetId, setTargetId] = useState("");
  const [method, setMethod] = useState("transfer");
  const today = jakartaDay.format(new Date());
  const [date, setDate] = useState(today);
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const refund = kind === "refund";
  const target = source.targets.find(row => row.invoiceId === targetId);
  const earliest = target && target.issueDate > source.earliestDate ? target.issueDate : source.earliestDate;
  const { currencyCode, currencyMinorUnit: digits } = source;
  const amount = toMinorUnits(input.trim().replace(",", "."), digits);
  const format = (value: number | string, unit = digits) => formatMoney(value, currencyCode, unit);

  function amountIssue() {
    if (!(amount > 0)) return t("invalidAmount", { digits });
    if (BigInt(amount) > BigInt(source.available)) return t("exceeds");
    if (target) {
      const targetDigits = target.currencyMinorUnit;
      const precision = Math.max(digits, targetDigits);
      const scaled = reportUnits(amount, digits, precision);
      if (scaled % reportUnits(1, targetDigits, precision)) return t("precision", { digits: targetDigits });
      if (scaled > reportUnits(target.remaining, targetDigits, precision)) return t("exceedsTarget");
    }
    return "";
  }
  const issue = amountIssue();
  const validDate = date && date >= earliest && date <= today;
  const ready = !issue && (refund || target) && validDate && reason.trim() && (!refund || !review || confirmed);
  const fields = "min-h-11 w-full min-w-0 rounded-md border bg-background px-3 text-sm";
  const close = () => { if (!sending.current) onClose(!!problem?.reload || !!problem?.uncertain); };

  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    heading.current?.focus();
  }, [review]);
  useEffect(() => { if (problem) alert.current?.focus(); }, [problem]);

  async function submit() {
    if (!ready || !navigator.onLine || sending.current || problem?.reload) return;
    const body = { requestId, amount, kind, reason: reason.trim(), date,
      ...(refund ? { method } : { targetInvoiceId: targetId }),
      ...(review && { reviewVersion: review.reviewVersion, ...(refund && { confirmed }) }),
    };
    sending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const path = endpoint + "/" + encodeURIComponent(source.invoiceId) + (review ? "" : "/preview");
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
        if (!data?.id || !data.proofNumber || data.kind !== kind || Number(data.amount) !== amount ||
            (refund ? data.method !== method : data.targetInvoiceId !== targetId)) throw new Error();
        onSaved(data);
      } else {
        if (!data?.reviewVersion || BigInt(data.availableBefore) - BigInt(data.availableAfter) !== BigInt(amount)
          || BigInt(data.availableAfter) < BigInt(0) || (!refund && (!target || data.targetInvoiceNumber !== target.invoiceNumber ||
          data.targetMinorUnit !== target.currencyMinorUnit || BigInt(data.targetBefore) - BigInt(data.targetAfter) !== BigInt(data.targetAmount)))) {
          throw new Error();
        }
        setReview(data);
      }
    } catch {
      setProblem(review ? { uncertain: true, text: t("uncertain") } : { text: t("previewFailed") });
    } finally { sending.current = false; setBusy(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent showCloseButton={false} className="max-h-[92dvh] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0">
      <DialogHeader className="min-w-0 space-y-1 border-b p-4 text-left">
        <DialogTitle tabIndex={-1} ref={heading} className="outline-none">{t(review ? "review" : kind)}</DialogTitle>
        <DialogDescription className="break-words">{source.customerName} · {source.invoiceNumber}</DialogDescription>
      </DialogHeader>
      <div ref={content} className="min-w-0 space-y-4 overflow-y-auto p-4 text-sm">
        {!review ? <>
          <p className="flex flex-wrap justify-between gap-2 text-muted-foreground">{t("available")}
            <strong className="break-all text-foreground tabular-nums">{format(source.available)}</strong>
          </p>
          <p className="rounded-md bg-muted/50 p-3">{t(refund ? "recordOnly" : "noncash")}</p>
          <fieldset disabled={busy || !!problem?.reload} className="min-w-0 space-y-3">
            {refund ? <label className="block space-y-1">
              <span>{t("via")}</span>
              <select className={fields} value={method} onChange={event => setMethod(event.target.value)}>
                <option value="transfer">{t("transfer")}</option><option value="cash">{t("cash")}</option>
              </select>
            </label> : <div className="space-y-1">
              <label htmlFor="balance-target">{t("target")}</label>
              <select id="balance-target" className={fields} value={targetId} onChange={event => setTargetId(event.target.value)}>
                <option value="">{t("choose")}</option>
                {source.targets.map(row => <option key={row.invoiceId} value={row.invoiceId}>
                  {row.invoiceNumber} · {format(row.remaining, row.currencyMinorUnit)}
                </option>)}
              </select>
              {target && <p className="text-xs text-muted-foreground">{t("due")} · {format(target.remaining, target.currencyMinorUnit)}</p>}
            </div>}
            <div className="space-y-1">
              <label htmlFor="balance-amount">{t("amount")} ({currencyCode})</label>
              <Input id="balance-amount" className="min-h-11" autoComplete="off" inputMode={digits ? "decimal" : "numeric"}
                value={input} maxLength={30} onChange={event => setInput(event.target.value)} aria-invalid={!!input && !!issue} />
              {!!input && !!issue && <p role="alert" className="text-destructive">{issue}</p>}
            </div>
            <div className="space-y-1">
              <label htmlFor="balance-date">{t("date")}</label>
              <Input id="balance-date" type="date" className="min-h-11" min={earliest} max={today}
                value={date} aria-invalid={!validDate} onChange={event => setDate(event.target.value)} />
              {!validDate && <p role="alert" className="text-destructive">{t("dateRange", { earliest, today })}</p>}
            </div>
            <label className="block space-y-1">
              <span>{t("reason")}</span>
              <Textarea maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
            </label>
          </fieldset>
        </> : <>
          <div className="space-y-1">
            <p>{refund ? t("via") + " · " + t(method === "cash" ? "cash" : "transfer") : t("applied", { number: target!.invoiceNumber })}</p>
            <p className="break-all text-xl font-semibold tabular-nums">{format(amount)}</p>
            <p className="text-muted-foreground">{date} WIB</p>
          </div>
          <dl className="space-y-1 rounded-lg border p-3 [&_dd]:break-words [&_dd]:font-medium [&_dd]:tabular-nums [&_dt]:text-muted-foreground">
            <dt>{t("balanceChange")}</dt>
            <dd>{format(review.availableBefore)} → {format(review.availableAfter)}</dd>
            {!refund && <><dt className="mt-3">{t("due")} · {review.targetInvoiceNumber}</dt>
              <dd>{format(review.targetBefore!, review.targetMinorUnit!)} → {format(review.targetAfter!, review.targetMinorUnit!)}</dd></>}
          </dl>
          <p className="break-words">{t("reason")} · {reason.trim()}</p>
          {refund ? <label className="flex items-start gap-2 rounded-md border p-3">
            <input type="checkbox" checked={confirmed} disabled={busy || !!problem?.uncertain || !!problem?.reload} className="mt-0.5 size-5 shrink-0"
              onChange={event => setConfirmed(event.target.checked)} />{t("confirmRefund")}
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
              {busy ? common("loading") : t(problem?.uncertain ? "retry" : !review ? "review" : refund ? "saveRefund" : "saveApply")}
            </Button>}
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>;
}
