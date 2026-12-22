"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { CashOutflowCheck } from "@/components/cash-outflow-check";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { toMinorUnits } from "@/lib/money";
import { orderMoney, type Installment, type PurchaseDetail, type SubmitOrder } from "./order";

export function CorrectInstallment({ order, payment, submit, back, saving, error }: {
  order: PurchaseDetail; payment: Installment; submit: SubmitOrder; back: () => void; saving: boolean; error: string;
}) {
  const t = useTranslations("purchaseOrders"), common = useTranslations("common");
  const dates = new Intl.DateTimeFormat(useLocale(), { timeZone: "Asia/Jakarta", dateStyle: "medium" });
  const [cancel, setCancel] = useState(false);
  const [cashBlocked, setCashBlocked] = useState(false);
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [date, setDate] = useState(() => jakartaDay.format(new Date()));
  const minDay = jakartaDay.format(new Date(payment.lastChangeDate));
  const today = jakartaDay.format(new Date());
  const validDay = date >= minDay && date <= today;
  const digits = order.currencyMinorUnit;
  const actualAmount = cancel ? 0 : toMinorUnits(value.trim().replace(",", "."), digits);
  const previous = BigInt(payment.actualAmount);
  const limit = BigInt(order.remainingAmount) + previous;
  const minimum = previous - BigInt(order.paidAmount);
  const valid = cancel || (Number.isSafeInteger(actualAmount) && actualAmount > 0);
  const unchanged = valid && BigInt(actualAmount) === previous;
  const tooHigh = valid && BigInt(actualAmount) > limit;
  const tooLow = valid && BigInt(actualAmount) < minimum;
  const ready = valid && !unchanged && !tooHigh && !tooLow;
  const increase = ready && BigInt(actualAmount) > previous;
  const action = t(cancel ? "cancelInstallment" : "saveCorrection");

  return <>
    <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
      <DialogTitle>{t("correctInstallment")}</DialogTitle>
      <DialogDescription className="break-words">{order.vendorName} · {order.orderNumber}</DialogDescription>
    </DialogHeader>
    <div className="min-h-0 space-y-4 overflow-y-auto px-5 py-4 text-sm">
      <div className="space-y-1 break-words">
        <p className="text-muted-foreground">{t("installment")} · {dates.format(new Date(payment.date))}</p>
        <p className="text-lg font-semibold tabular-nums">{t("effectiveAmount", { amount: orderMoney(order, payment.actualAmount) })}</p>
        {payment.note && <p>{payment.note}</p>}
      </div>
      <fieldset disabled={saving} className="grid grid-cols-2 gap-2">
        <legend className="sr-only">{t("correctInstallment")}</legend>
        {[false, true].map(remove => <label key={String(remove)}
          className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-2 py-1 has-checked:border-primary has-checked:bg-primary/5">
          <input type="radio" name="correction" className="size-4 shrink-0 accent-primary"
            checked={cancel === remove} onChange={() => setCancel(remove)} />
          {t(remove ? "cancelInstallment" : "adjustInstallment")}
        </label>)}
      </fieldset>
      {cancel ? <p className="text-destructive">{t("cancelInstallmentHint")}</p> : <>
        <label className="block space-y-1.5">
          <span>{t("revisedAmount", { code: order.currencyCode })}</span>
          <Input className="h-11" disabled={saving} required inputMode={digits ? "decimal" : "numeric"}
            value={value} onChange={event => setValue(event.target.value)} aria-invalid={!!value && !ready} />
        </label>
        {value && !ready && !tooLow && <p role="alert" className="text-destructive">{tooHigh
          ? t("installmentLimit", { amount: orderMoney(order, String(limit)) })
          : unchanged ? t("unchangedAmount") : t("amountInvalid", { digits })}</p>}
      </>}
      {tooLow && <p role="alert" className="text-destructive">
        {t("returnedPayment", { amount: orderMoney(order, String(minimum)) })}
      </p>}
      {ready && <p role="status" className="break-words rounded-lg bg-muted p-3 tabular-nums">
        {t("balanceAfterChange", { amount: orderMoney(order, String(limit - BigInt(actualAmount))) })}
      </p>}
      {payment.cashAccountId && increase && <CashOutflowCheck accountId={payment.cashAccountId}
        amount={String(BigInt(actualAmount) - previous)} digits={digits} onBlocked={setCashBlocked} />}
      <label className="block space-y-1.5"><span>{t("correctionDate")}</span>
        <Input className="h-11" type="date" value={date} min={minDay} max={today}
          disabled={saving} required onChange={event => setDate(event.target.value)} />
      </label>
      {!validDay && <p role="alert" className="text-destructive">
        {t("invalidCorrectionDate", { date: dates.format(new Date(payment.lastChangeDate)) })}
      </p>}
      <label className="block space-y-1.5"><span>{t("reason")}</span>
        <Input className="h-11" maxLength={300} required disabled={saving} value={reason}
          onChange={event => setReason(event.target.value)} />
      </label>
      <p className="text-muted-foreground">{t("paymentCorrectionHint")}</p>
    </div>
    <div className="space-y-2 border-t p-4">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="grid grid-cols-[auto_1fr] sm:flex">
        <Button className="h-11" variant="outline" disabled={saving} onClick={back}>{common("back")}</Button>
        <Button className="h-11" variant={cancel ? "destructive" : "default"}
          disabled={saving || !ready || !validDay || !reason.trim() || (increase && cashBlocked)} onClick={() => submit({
            orderId: order.id, payment: true, paymentId: payment.id,
            label: order.orderNumber + " · " + action + " · " + orderMoney(order, actualAmount),
            body: { requestId: generateId(), expectedRevision: payment.revision,
              expectedRemainingAmount: order.remainingAmount, actualAmount, date, reason: reason.trim() },
          })}>{saving ? common("loading") : action}</Button>
      </DialogFooter>
    </div>
  </>;
}
