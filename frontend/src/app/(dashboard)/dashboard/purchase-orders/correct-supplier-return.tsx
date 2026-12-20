import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import type { MinorAmount } from "@/lib/money";
import { orderMoney, orderPath, type SupplierReturn } from "./order";
import { FormFrame, type FormProps } from "./supplier-returns";

type ReturnReview = {
  previousQty: number; actualQty: number; stockDelta: number;
  previousDebt: MinorAmount; remainingAmount: MinorAmount;
  creditAmount: MinorAmount; refundAmount: MinorAmount; total: MinorAmount;
  reviewVersion: string;
};

export function CorrectSupplierReturn({ entry, submit, ...props }: FormProps & { entry: SupplierReturn }) {
  const { order, saving, back } = props;
  const t = useTranslations("purchaseOrders");
  const locale = useLocale();
  const [cancel, setCancel] = useState(false);
  const [input, setInput] = useState("");
  const [review, setReview] = useState<ReturnReview>();
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const actualQty = cancel ? 0 : Number(input);
  const same = actualQty === entry.qty;
  const valid = cancel || (/^\d+$/.test(input) && Number.isSafeInteger(actualQty) && !same &&
    actualQty > 0 && actualQty <= entry.maxCorrectableQty);
  const title = t(cancel ? "cancelReturn" : "correctReturn");
  const target = { orderId: order.id, correctReturnId: entry.id,
    label: order.orderNumber + " · " + title + " · " + entry.qty + " → " + actualQty + " × " + entry.description };
  const change = { actualQty, expectedVersion: entry.correctionVersion };
  const money = (value: MinorAmount) => orderMoney(order, value);

  async function preview() {
    setChecking(true);
    setProblem("");
    try {
      const res = await authService.fetchWithAuth(orderPath(target) + "/preview", {
        method: "POST", cache: "no-store", body: JSON.stringify(change),
      });
      const { data, message } = await res.json();
      if (!res.ok || !data?.reviewVersion || data.previousQty !== entry.qty || data.actualQty !== actualQty) {
        setProblem(locale === "id" && typeof message === "string" ? message : t("returnReviewError"));
        return;
      }
      setReview(data);
    } catch {
      setProblem(t("returnReviewError"));
    } finally {
      setChecking(false);
    }
  }

  function confirm() {
    if (!review) { void preview(); return; }
    submit({ ...target, body: { ...change, requestId: generateId(), reviewVersion: review.reviewVersion, reason: reason.trim() } });
  }

  return <FormFrame {...props} title={title} saving={saving || checking} error={problem || props.error}
    label={t(review ? cancel ? "saveReturnCancellation" : "saveReturnCorrection" : "reviewReturn")}
    valid={review ? confirmed && !!reason.trim() : valid} confirm={confirm} destructive={!!review && cancel}
    back={() => {
      if (!review) { back(); return; }
      setReview(undefined);
      setConfirmed(false);
    }}>
    <div className="space-y-1 break-words">
      <p className="font-semibold">{entry.qty} × {entry.description} · {money(entry.total)}</p>
      <p>{entry.reason}</p>
      <p className="text-muted-foreground">{t(entry.mode === "refund" ? "refundOption" : "exchange")}</p>
    </div>
    {!review ? <>
      <fieldset className="grid grid-cols-2 gap-2" disabled={checking}>
        <legend className="mb-2 font-medium">{t("returnChangeType")}</legend>
        {[false, true].map(remove => <label key={String(remove)}
          className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-2 py-1 has-checked:border-primary has-checked:bg-primary/5">
          <input type="radio" name="return-correction" className="size-4 shrink-0 accent-primary" checked={cancel === remove}
            onChange={() => { setCancel(remove); setProblem(""); }} />
          {t(remove ? "cancelReturn" : "adjustReplacement")}
        </label>)}
      </fieldset>
      {cancel ? <p className="text-destructive">{t("cancelReturnHint")}</p> :
        <label className="grid gap-1.5">{t("revisedReturnQty")}
          <Input className="h-11" inputMode="numeric" maxLength={10} required disabled={checking} value={input}
            aria-invalid={!!input && !valid} onChange={event => { setInput(event.target.value); setProblem(""); }} />
        </label>}
      {!cancel && input && !valid && <p role="alert" className="text-destructive">
        {same ? t("sameReturnQty") : t("invalidReturnQty", { qty: entry.maxCorrectableQty })}
      </p>}
    </> : <>
      <div role="status" className="space-y-1 break-words rounded-lg bg-muted p-3 tabular-nums">
        <p className="font-semibold">{t("returnQty")} · {review.previousQty} → {review.actualQty}</p>
        <p>{t("returnTotal", { amount: money(review.total) })}</p>
        <p>{entry.tracksStock ? t(review.stockDelta > 0 ? "replacementStock" : "deduct", { qty: Math.abs(review.stockDelta) })
          : t("returnUntracked")}</p>
        <p className="font-medium">{t("balance")} · {money(review.previousDebt)} → {money(review.remainingAmount)}</p>
        {entry.mode === "replacement" ? <p>{t("replacementRemaining", { qty: review.actualQty })}</p> :
          <p>{t("returnRefundChange", { before: money(entry.refundAmount), after: money(review.refundAmount) })}</p>}
        <p className="text-muted-foreground">{t("returnCashHint")}</p>
      </div>
      <label className="grid gap-1.5">{t("reason")}
        <Input className="h-11" maxLength={300} required value={reason} disabled={saving}
          onChange={event => { setReason(event.target.value); setConfirmed(false); }} />
      </label>
      <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 font-medium">
        <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={confirmed} disabled={saving}
          onChange={event => setConfirmed(event.target.checked)} />
        {t("confirmReturnChange")}
      </label>
    </>}
  </FormFrame>;
}
