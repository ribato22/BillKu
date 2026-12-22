"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import { CashOutflowCheck } from "@/components/cash-outflow-check";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { exactMinorUnits } from "@/lib/money";
import { orderMoney, type SupplierReturn, type SupplierSettlement } from "./order";
import { FormFrame, type FormProps } from "./supplier-returns";

export function CorrectSettlement({ entry, part, submit, ...props }: FormProps & {
  entry: SupplierReturn; part: SupplierSettlement;
}) {
  const { order, saving } = props;
  const t = useTranslations("purchaseOrders"), methods = useTranslations("paymentReceipt.methods");
  const dates = new Intl.DateTimeFormat(useLocale(), { timeZone: "Asia/Jakarta", dateStyle: "medium" });
  const [cancel, setCancel] = useState(false);
  const [cashBlocked, setCashBlocked] = useState(false);
  const [input, setInput] = useState("");
  const [reason, setReason] = useState("");
  const [date, setDate] = useState(() => jakartaDay.format(new Date()));
  const [confirmed, setConfirmed] = useState(false);
  const today = jakartaDay.format(new Date());
  const validDay = date >= entry.minimumSettlementDate && date <= today;
  const refund = entry.mode === "refund";
  const digits = refund ? order.currencyMinorUnit : 0;
  const previous = BigInt(refund ? part.amount : part.qty);
  const waiting = BigInt(refund ? entry.remainingRefundAmount : entry.remainingReplacementQty);
  const limit = previous + waiting;
  const amount = cancel ? "0" : exactMinorUnits(input.trim().replace(",", "."), digits);
  const actual = BigInt(amount ?? 0);
  const delta = actual - previous;
  const tracked = !refund && order.history.some(receipt =>
    receipt.items.some(line => line.id === entry.receiptItemId && line.stockDelta > 0));
  const product = tracked ? order.items.find(item => item.id === entry.itemId)?.product : null;
  const money = (value: bigint) => orderMoney(order, String(value));
  const describe = (value: bigint) => refund ? money(value) : t("units", { qty: Number(value) });
  const error = !cancel && actual === BigInt(0) ? (refund ? t("amountInvalid", { digits }) : t("invalidReturnQty", { qty: Number(limit) }))
    : actual === previous ? t("settlementUnchanged")
    : actual > limit ? t("settlementLimit", { value: describe(limit) })
    : !refund && actual < BigInt(part.returnedQty) ? t("replacementMinimum", { qty: part.returnedQty })
    : product && delta < 0 && BigInt(product.currentStock) + delta < 0 ? t("stockTooLow")
    : "";
  const title = t(refund ? "correctFunds" : "correctReplacement");
  const reduction = refund && !error && delta < 0;
  const label = t(cancel ? "cancelSettlement" : "saveCorrection");

  return <FormFrame {...props} title={title} label={label} destructive={cancel}
    valid={!error && validDay && !!reason.trim() && confirmed && !(reduction && cashBlocked)} confirm={() => submit({
      orderId: order.id, settleReturnId: entry.id, settlementId: part.id,
      label: order.orderNumber + " · " + title + " · " + describe(previous) + " → " + describe(actual),
      body: { requestId: generateId(), expectedVersion: entry.settlementVersion, reason: reason.trim(), date,
        ...(refund ? { actualAmount: String(actual) } : { actualQty: Number(actual), expectedReturnedQty: part.returnedQty }) },
    })}>
    <div className="space-y-1 break-words">
      <p className="font-semibold">{entry.description} · {dates.format(new Date(part.date))}</p>
      <p>{entry.reason}</p>
      <p className="font-medium tabular-nums">{t("settlementValue", { value: describe(previous) })}
        {part.refundMethod && " · " + methods(part.refundMethod)}</p>
    </div>
    <fieldset disabled={saving} className="grid grid-cols-2 gap-2">
      <legend className="sr-only">{title}</legend>
      {[false, true].map(remove => <label key={String(remove)}
        className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-2 py-1 has-checked:border-primary has-checked:bg-primary/5">
        <input type="radio" name="settlement-correction" className="size-4 shrink-0 accent-primary" checked={cancel === remove}
          onChange={() => { setCancel(remove); setConfirmed(false); }} />
        {t(remove ? "cancelSettlement" : refund ? "adjustInstallment" : "adjustReplacement")}
      </label>)}
    </fieldset>
    {cancel ? <p className="text-destructive">{t("cancelSettlementHint")}</p> :
      <label className="grid gap-1.5">{refund ? t("revisedAmount", { code: order.currencyCode }) : t("revisedQty")}
        <Input className="h-11" disabled={saving} required maxLength={30} value={input}
          inputMode={digits ? "decimal" : "numeric"} aria-invalid={!!input && !!error}
          onChange={event => { setInput(event.target.value); setConfirmed(false); }} />
      </label>}
    {(cancel || input) && error && <p role="alert" className="text-destructive">{error}</p>}
    {!error && <div role="status" className="space-y-1 break-words rounded-lg bg-muted p-3 tabular-nums">
      {refund ? <>
        <p>{t(delta > 0 ? "cashIncrease" : "cashDecrease", { amount: money(delta > 0 ? delta : -delta) })}</p>
        <p>{t("netPaid")} · {money(BigInt(order.netPaidAmount) - delta)}</p>
        <p className="font-semibold">{t("refundRemaining", { amount: money(waiting - delta) })}</p>
      </> : <>
        <p>{tracked ? t(delta > 0 ? "replacementStock" : "deduct", { qty: Math.abs(Number(delta)) }) : t("returnUntracked")}</p>
        <p className="font-semibold">{t("replacementRemaining", { qty: Number(waiting - delta) })}</p>
      </>}
      <p className="text-muted-foreground">{t("settlementHint")}</p>
    </div>}
    {part.cashAccountId && reduction && <CashOutflowCheck accountId={part.cashAccountId}
      amount={String(-delta)} digits={digits} onBlocked={setCashBlocked} />}
    <label className="grid gap-1.5">{t("correctionDate")}
      <Input className="h-11" type="date" value={date} min={entry.minimumSettlementDate} max={today} disabled={saving}
        required onChange={event => { setDate(event.target.value); setConfirmed(false); }} />
    </label>
    {!validDay && <p role="alert" className="text-destructive">
      {t("invalidCorrectionDate", { date: dates.format(new Date(entry.minimumSettlementDate)) })}
    </p>}
    <label className="grid gap-1.5">{t("reason")}
      <Input className="h-11" maxLength={300} required value={reason} disabled={saving}
        onChange={event => setReason(event.target.value)} />
    </label>
    <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 font-medium">
      <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={confirmed} disabled={saving || !!error || !validDay}
        onChange={event => setConfirmed(event.target.checked)} />
      {t("confirmSettlementChange")}
    </label>
  </FormFrame>;
}
