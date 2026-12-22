"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { CashOutflowCheck } from "@/components/cash-outflow-check";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { toMinorUnits } from "@/lib/money";
import { orderMoney, type Installment, type Purchase, type PurchaseDetail, type SubmitOrder } from "./order";

export function LegacyPayment({ order, dates }: { order: Purchase; dates: Intl.DateTimeFormat }) {
  const t = useTranslations("purchaseOrders");
  if (order.legacyPaymentAmount == null || BigInt(order.legacyPaymentAmount) <= BigInt(0)) return null;
  return <span className="block text-xs text-muted-foreground tabular-nums wrap-anywhere">
    {t("legacyPayment", { amount: orderMoney(order, order.legacyPaymentAmount), date: dates.format(new Date(order.orderDate)) })}
  </span>;
}

export function SupplierLedger({ order, correct, saving }: {
  order: PurchaseDetail; correct: (payment: Installment) => void; saving: boolean;
}) {
  const t = useTranslations("purchaseOrders");
  const dates = new Intl.DateTimeFormat(useLocale(), { timeZone: "Asia/Jakarta", dateStyle: "medium" });
  const hasActivity = BigInt(order.receivedAmount ?? 0) > 0 || BigInt(order.legacyPaymentAmount ?? 0) > 0 ||
    !!order.payments?.length || !!order.returns?.length;
  const entries = new Map(order.payments?.map(entry => [entry.id, entry]));
  if (order.status === "cancelled") return null;
  return <section className="space-y-3 rounded-lg bg-muted/60 p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">{t(order.paymentTerms === "cash" ? "cash" : "credit")}</h3>
      {order.dueDate && <p className={order.overdue ? "font-medium text-destructive" : "text-muted-foreground"}>
        {t(order.overdue ? "overdue" : "dueOn", { date: dates.format(new Date(order.dueDate)) })}
      </p>}
    </div>
    {order.hasLegacyReceipts && <p className="text-muted-foreground">{t("legacyBalance")}</p>}
    {!hasActivity && !order.hasLegacyReceipts && <p className="text-muted-foreground">
      {t(order.paymentTerms === "cash" ? "cashHint" : "creditHint")}
    </p>}
    {hasActivity && <dl className="space-y-1 tabular-nums">
      <div className="flex flex-wrap justify-between gap-x-2">
        <dt>{t("receivedValue")}</dt><dd className="break-all">{orderMoney(order, order.receivedAmount)}</dd>
      </div>
      <div className="flex flex-wrap justify-between gap-x-2">
        <dt>{t("paidValue")}</dt><dd className="break-all">{orderMoney(order, order.paidAmount)}</dd>
      </div>
      {!!order.returns?.length && <div className="flex flex-wrap justify-between gap-x-2">
        <dt>{t("netPaid")}</dt><dd className="break-all">{orderMoney(order, order.netPaidAmount)}</dd>
      </div>}
      <div className="flex flex-wrap justify-between gap-x-2 pt-1 font-semibold">
        <dt>{t("balance")}</dt><dd className="break-all">{orderMoney(order, order.remainingAmount)}</dd>
      </div>
    </dl>}
    <LegacyPayment order={order} dates={dates} />
    {!!order.payments?.length && <div className="space-y-2 border-t pt-3">
      <h4 className="font-medium">{t("paymentHistory")}</h4>
      <ul className="divide-y">
        {order.payments.map(payment => {
          const original = "correctsPaymentId" in payment ? entries.get(payment.correctsPaymentId) : null;
          const installment = payment.kind === "installment" && payment.actualAmount != null ? payment : null;
          const cancelled = installment && BigInt(installment.actualAmount) === BigInt(0);
          return <li key={payment.id} className="space-y-1 py-3 first:pt-0 last:pb-0">
            <div className="flex flex-wrap justify-between gap-x-2">
              <span>{t(payment.kind === "cash" ? "cashPayment" : payment.kind)}</span>
              <span className="break-all font-medium tabular-nums">{orderMoney(order, payment.amount)}</span>
            </div>
            <p className="break-words text-xs text-muted-foreground">
              {dates.format(new Date(payment.date))} · {payment.actorName}
            </p>
            {payment.note && <p className="break-words">{payment.note}</p>}
            {original && "previousAmount" in payment && <p className="break-words text-muted-foreground">
              {t("changedInstallment", { date: dates.format(new Date(original.date)), revision: payment.revision,
                before: orderMoney(order, payment.previousAmount), after: orderMoney(order, payment.actualAmount) })}
            </p>}
            {installment && installment.revision > 0 && <p className="break-words font-medium">
              {cancelled ? t("cancelled") : t("effectiveAmount", { amount: orderMoney(order, installment.actualAmount) })}
            </p>}
            {installment && order.paymentTerms === "credit" && !cancelled &&
              <Button variant="outline" disabled={saving} className="mt-1 h-11"
                onClick={() => correct(installment)}>{t("correctInstallment")}</Button>}
          </li>;
        })}
      </ul>
    </div>}
  </section>;
}

export function SupplierPayment({ order, submit, back, saving, error }: {
  order: PurchaseDetail; submit: SubmitOrder; back: () => void; saving: boolean; error: string;
}) {
  const t = useTranslations("purchaseOrders"), common = useTranslations("common");
  const [value, setValue] = useState("");
  const [day, setDay] = useState(() => jakartaDay.format(new Date()));
  const [note, setNote] = useState("");
  const [cashAccountId, setCashAccountId] = useState("");
  const [cashBlocked, setCashBlocked] = useState(false);
  const digits = order.currencyMinorUnit;
  const amount = toMinorUnits(value.trim().replace(",", "."), digits);
  const balance = BigInt(order.remainingAmount);
  const valid = Number.isSafeInteger(amount) && amount > 0;
  const overpaid = valid && BigInt(amount) > balance;
  const minDay = jakartaDay.format(new Date(order.orderDate));
  const today = jakartaDay.format(new Date());
  const validDay = day >= minDay && day <= today;

  function fillBalance() {
    const raw = String(balance).padStart(digits + 1, "0");
    setValue(digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw);
  }

  return <>
    <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
      <DialogTitle>{t("pay")}</DialogTitle>
      <DialogDescription className="break-words">{order.vendorName} · {order.orderNumber}</DialogDescription>
    </DialogHeader>
    <div className="min-h-0 space-y-4 overflow-y-auto px-5 py-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-muted-foreground">{t("balance")}</p>
          <p className="break-all text-xl font-semibold tabular-nums">{orderMoney(order, order.remainingAmount)}</p>
        </div>
        {balance <= BigInt(Number.MAX_SAFE_INTEGER) && <Button variant="outline" className="h-11"
          disabled={saving} onClick={fillBalance}>{t("fillBalance")}</Button>}
      </div>
      <p className="text-muted-foreground">{t("paymentHint")}</p>
      <label className="block space-y-1.5"><span>{t("paymentAmount", { code: order.currencyCode })}</span>
        <Input className="h-11" disabled={saving} required inputMode={digits ? "decimal" : "numeric"}
          value={value} onChange={e => setValue(e.target.value)} aria-invalid={!!value && (!valid || overpaid)} />
      </label>
      {overpaid ? <p role="alert" className="text-destructive">{t("overpaid")}</p> :
        valid ? <p role="status" className="break-words rounded-lg bg-muted p-3 tabular-nums">
          {t("afterPayment", { amount: orderMoney(order, String(balance - BigInt(amount))) })}
        </p> : value && <p role="alert" className="text-destructive">{t("amountInvalid", { digits })}</p>}
      <label className="block space-y-1.5"><span>{t("paymentDate")}</span>
        <Input className="h-11" type="date" value={day} min={minDay} max={today}
          disabled={saving} required onChange={e => setDay(e.target.value)} />
      </label>
      {!validDay && <p role="alert" className="text-destructive">{t("invalidPaymentDay")}</p>}
      <CashAccountPicker direction="outgoing" currencyCode={order.currencyCode} date={day}
        value={cashAccountId} onChange={setCashAccountId} disabled={saving} />
      {cashAccountId && valid && !overpaid && <CashOutflowCheck accountId={cashAccountId} amount={amount}
        digits={digits} onBlocked={setCashBlocked} />}
      <label className="block space-y-1.5"><span>{t("paymentNote")}</span>
        <Input className="h-11" maxLength={300} disabled={saving} value={note} onChange={e => setNote(e.target.value)} />
      </label>
    </div>
    <div className="space-y-2 border-t p-4">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="grid grid-cols-[auto_1fr] sm:flex">
        <Button className="h-11" variant="outline" disabled={saving} onClick={back}>{common("back")}</Button>
        <Button className="h-11" disabled={saving || !valid || overpaid || !validDay || (!!cashAccountId && cashBlocked)} onClick={() => submit({
          orderId: order.id, payment: true, label: order.orderNumber + " · " + orderMoney(order, amount),
          body: { requestId: generateId(), amount, expectedRemainingAmount: order.remainingAmount, date: day,
            note: note.trim() || undefined, ...(cashAccountId && { cashAccountId }) },
        })}>{saving ? common("loading") : t("savePayment")}</Button>
      </DialogFooter>
    </div>
  </>;
}
