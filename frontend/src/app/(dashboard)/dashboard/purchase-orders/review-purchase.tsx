"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { PackageCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { CashOutflowCheck } from "@/components/cash-outflow-check";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { orderMoney, receiptCost, type Installment, type PurchaseDetail, type ReceiptItem, type SubmitOrder, type SupplierReturn, type SupplierSettlement } from "./order";
import { ReturnHistory, SupplierReturnForm, SettleReturnForm } from "./supplier-returns";
import { SupplierLedger, SupplierPayment } from "./supplier-payment";
import { CorrectInstallment } from "./correct-installment";
import { CorrectSettlement } from "./correct-settlement";
import { CorrectSupplierReturn } from "./correct-supplier-return";

export function ReviewPurchase({ order, submit, close, saving, error }: {
  order: PurchaseDetail; submit: SubmitOrder; close: () => void; saving: boolean; error: string;
}) {
  const t = useTranslations("purchaseOrders"), common = useTranslations("common");
  const locale = useLocale();
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium" });
  const times = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
  const [mode, setMode] = useState<"review" | "receive" | "correct" | "cancel" | "pay">("review");
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [cashAccountId, setCashAccountId] = useState("");
  const [cashBlocked, setCashBlocked] = useState(false);
  const [correction, setCorrection] = useState<ReceiptItem & { billable: boolean }>();
  const [installment, setInstallment] = useState<Installment>();
  const [returning, setReturning] = useState<{ line: ReceiptItem; source?: SupplierSettlement }>();
  const [changingReturn, setChangingReturn] = useState<SupplierReturn>();
  const [settling, setSettling] = useState<{ entry: SupplierReturn; part?: SupplierSettlement }>();
  const [actual, setActual] = useState("");
  const [reason, setReason] = useState("");
  const canReceive = order.status === "draft" || order.status === "sent";
  const balance = BigInt(order.remainingAmount ?? 0);
  const canPay = order.paymentTerms === "credit" && balance > 0 && order.status !== "cancelled";
  const remaining = order.items.filter(item => item.remainingQty > 0);
  const received = remaining.map(item => ({
    itemId: item.id, qty: Number(quantities[item.id] || 0), expectedReceivedQty: item.receivedQty,
    expectedStockProductId: item.product?.trackStock ? item.product.id : null,
  }));
  const costs = remaining.map((item, index) => receiptCost(item, order.currencyCode, received[index].qty));
  const validReceipt = received.some(row => row.qty > 0) && received.every((row, index) =>
    Number.isInteger(row.qty) && row.qty >= 0 && row.qty <= remaining[index].remainingQty &&
      (!row.qty || !costs[index]?.mismatch));
  const receiptValue = validReceipt ? received.reduce((total, row, index) =>
    total + BigInt(row.qty) * BigInt(remaining[index].unitPrice), BigInt(0)) : BigInt(0);
  const paysCash = order.paymentTerms === "cash" && receiptValue > BigInt(0);
  const validCorrection = correction && actual !== "" && Number.isInteger(Number(actual))
    && Number(actual) >= (correction.returnedQty ?? 0) && Number(actual) < correction.actualQty && !!reason.trim();
  const correctedPrice = order.items.find(item => item.id === correction?.itemId)?.unitPrice;
  const reversal = correction?.billable && validCorrection && correctedPrice !== undefined
    ? BigInt(correction.actualQty - Number(actual)) * BigInt(correctedPrice) : BigInt(0);
  const exceedsBalance = order.paymentTerms === "credit" && reversal > balance;
  const orderId = order.id, label = order.orderNumber;

  function startCorrection(line: ReceiptItem, billable: boolean) {
    setCorrection({ ...line, billable });
    setReason("");
    setActual("");
    setMode("correct");
  }

  if (mode === "pay") return <SupplierPayment order={order} submit={submit} saving={saving}
    error={error} back={() => setMode("review")} />;
  if (installment) return <CorrectInstallment order={order} payment={installment} submit={submit} saving={saving}
    error={error} back={() => setInstallment(undefined)} />;
  if (returning) return <SupplierReturnForm order={order} {...returning} submit={submit} saving={saving}
    error={error} back={() => setReturning(undefined)} />;
  if (changingReturn) return <CorrectSupplierReturn order={order} entry={changingReturn} submit={submit} saving={saving}
    error={error} back={() => setChangingReturn(undefined)} />;
  if (settling?.part) return <CorrectSettlement order={order} entry={settling.entry} part={settling.part}
    submit={submit} saving={saving} error={error} back={() => setSettling(undefined)} />;
  if (settling) return <SettleReturnForm order={order} entry={settling.entry} submit={submit} saving={saving}
    error={error} back={() => setSettling(undefined)} />;

  return <>
    <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
      <DialogTitle className="break-words">{mode === "review" ? order.vendorName : t(mode)}</DialogTitle>
      <DialogDescription>{order.orderNumber} · {t(order.partial ? "partial" : order.status)}</DialogDescription>
    </DialogHeader>
    <div key={mode} className="min-h-0 space-y-4 overflow-y-auto px-5 py-4 text-sm">
      {mode === "review" && <>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p>{t("orderDate")} · {dates.format(new Date(order.orderDate))}</p>
            {order.expectedDate && <p className="text-muted-foreground">{t("due", { date: dates.format(new Date(order.expectedDate)) })}</p>}
          </div>
          <p className="break-all text-lg font-semibold tabular-nums">{orderMoney(order, order.total)}</p>
        </div>
        {order.notes && <p className="break-words">{order.notes}</p>}
        <ReturnHistory order={order} settle={(entry, part) => setSettling({ entry, part })} saving={saving} correct={setChangingReturn}
          returnReplacement={(line, source) => setReturning({ line, source })} />
        <SupplierLedger order={order} correct={setInstallment} saving={saving} />
        <ul className="divide-y rounded-lg border">
          {order.items.map(item => <li key={item.id} className="space-y-1 p-3">
            <p className="break-words font-medium">{item.description}</p>
            <p className="text-muted-foreground">{item.qty} × {orderMoney(order, item.unitPrice)}</p>
            {order.status !== "cancelled" && <p>{t("progress", { received: item.receivedQty, ordered: item.qty })}</p>}
          </li>)}
        </ul>
        {order.legacyReceived && <p className="text-muted-foreground">{t("legacy")}</p>}
        {!!order.history.length && <section className="space-y-3">
          <h3 className="font-semibold">{t("history")}</h3>
          {order.history.map(event => <article key={event.id} className="space-y-2 border-l-2 pl-3">
            <p className="break-words text-xs text-muted-foreground">{times.format(new Date(event.createdAt))} WIB · {event.actorName}</p>
            {event.billable === false && <p className="text-muted-foreground">{t("legacyEvent")}</p>}
            {event.items.map(line => <div key={line.id} className="space-y-2">
              <p className="break-words font-medium">{line.description} · {t("original", { qty: line.qty })}</p>
              {line.corrections.map(change => <div key={change.id} className="rounded-md bg-muted p-2">
                <p>{t("adjusted", { from: change.previousQty, to: change.actualQty })}</p>
                <p className="break-words">{change.reason}</p>
                <p className="break-words text-xs text-muted-foreground">{times.format(new Date(change.createdAt))} WIB · {change.actorName}</p>
              </div>)}
              {line.returnedQty > 0 && <p className="text-muted-foreground">
                {t("returnedUnits", { returned: line.returnedQty, available: line.returnableQty })}
              </p>}
              <div className="flex flex-wrap gap-2">
                {event.billable && line.returnableQty > 0 && line.returnVersion &&
                  <Button className="h-11" variant="outline" disabled={saving} onClick={() => setReturning({ line })}>{t("returnGoods")}</Button>}
                {line.actualQty > (line.returnedQty ?? 0) && <Button className="h-11" variant="outline"
                  disabled={saving} onClick={() => startCorrection(line, event.billable)}>{t("correct")}</Button>}
              </div>
            </div>)}
          </article>)}
        </section>}
        {canReceive && order.history.length === 0 && <div className="flex flex-wrap gap-2">
          {order.status === "draft" && <Button variant="outline" disabled={saving}
            onClick={() => submit({ orderId, label, status: "sent" })}>{t("markOrdered")}</Button>}
          <Button variant="ghost" disabled={saving} onClick={() => setMode("cancel")}>{t("cancel")}</Button>
        </div>}
      </>}
      {mode === "cancel" && <p>{t("cancelHint", { vendor: order.vendorName })}</p>}
      {mode === "receive" && <>
        <p>{t("receiveHint")}</p>
        <Button variant="outline" disabled={saving} onClick={() => setQuantities(
          Object.fromEntries(remaining.map(item => [item.id, String(item.remainingQty)])),
        )}>{t("fillRemaining")}</Button>
        {remaining.map((item, index) => <div key={item.id} className="space-y-2 rounded-lg border p-3">
          <p className="break-words font-medium">{item.description}</p>
          <p>{t("remaining", { qty: item.remainingQty })} · {orderMoney(order, item.unitPrice)}</p>
          <label className="block space-y-1.5"><span>{t("receiving")}</span>
            <Input type="number" className="h-11" inputMode="numeric" min={0} max={item.remainingQty} step={1}
              placeholder="0" value={quantities[item.id] ?? ""} disabled={saving}
              onChange={event => setQuantities({ ...quantities, [item.id]: event.target.value })} />
          </label>
          <p className="text-muted-foreground">{item.product?.trackStock ? t("stock", {
            qty: item.product.currentStock, unit: item.product.unit,
          }) : t("untracked")}</p>
          {costs[index]?.mismatch && <p role="alert" className="text-destructive">
            {t("currencyMismatch", { current: costs[index].mismatch, order: order.currencyCode })}
          </p>}
          {costs[index]?.unknown && <p className="text-muted-foreground">{t("unknownCost")}</p>}
          {costs[index]?.price && <p className="break-words text-muted-foreground">
            {t("weightedCost", { price: orderMoney(order, costs[index].price) })}
          </p>}
        </div>)}
        {paysCash && <CashAccountPicker direction="outgoing" currencyCode={order.currencyCode}
          date={jakartaDay.format(new Date())} value={cashAccountId} onChange={setCashAccountId} disabled={saving} />}
        {paysCash && cashAccountId && <CashOutflowCheck accountId={cashAccountId} amount={String(receiptValue)}
          digits={order.currencyMinorUnit} onBlocked={setCashBlocked} />}
      </>}
      {mode === "correct" && correction && <>
        <p className="break-words font-medium">{correction.description} · {t("recorded", { qty: correction.actualQty })}</p>
        <label className="block space-y-1.5"><span>{t("actual")}</span>
          <Input className="h-11" type="number" inputMode="numeric" required min={correction.returnedQty ?? 0} max={correction.actualQty - 1}
            value={actual} disabled={saving} onChange={event => setActual(event.target.value)} />
        </label>
        <label className="block space-y-1.5"><span>{t("reason")}</span>
          <Input className="h-11" required maxLength={300} disabled={saving} value={reason} onChange={event => setReason(event.target.value)} />
        </label>
        <p className="text-muted-foreground">{t("correctHint")}</p>
        {correction.returnedQty > 0 && <p className="font-medium">{t("receiptMinimum", { qty: correction.returnedQty })}</p>}
        {exceedsBalance && <p role="alert" className="text-destructive">{t("correctionBlocked")}</p>}
        {validCorrection && <p role="status" className="rounded-lg bg-muted p-3">
          {correction.stockDelta ? t("deduct", { qty: correction.actualQty - Number(actual) }) : t("untracked")}
          {reversal > 0 && !exceedsBalance && <span className="block break-words">
            {t(order.paymentTerms === "cash" ? "reverseCash" : "reverseCredit", { amount: orderMoney(order, String(reversal)) })}
          </span>}
        </p>}
      </>}
    </div>
    <div className="space-y-2 border-t p-4">
      {mode === "receive" && validReceipt && <p role="status" className="break-words text-sm font-medium tabular-nums">
        {t(order.paymentTerms === "cash" ? "receiveCash" : "receiveCredit", { amount: orderMoney(order, String(receiptValue)) })}
      </p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="flex-col sm:flex-row">
        <Button className="h-11" variant="outline" disabled={saving} onClick={() => mode === "review" ? close() : setMode("review")}>
          {mode === "review" ? common("close") : common("back")}
        </Button>
        {mode === "review" && canReceive && <Button className="h-11" disabled={saving}
          onClick={() => setMode("receive")}><PackageCheck />{t("receive")}</Button>}
        {mode === "review" && canPay && <Button className="h-11" variant={canReceive ? "secondary" : "default"}
          disabled={saving} onClick={() => setMode("pay")}>{t("pay")}</Button>}
        {mode === "cancel" && <Button className="h-11" variant="destructive" disabled={saving}
          onClick={() => submit({ orderId, label, status: "cancelled" })}>{t("cancel")}</Button>}
        {mode === "receive" && <Button className="h-11" disabled={saving || !validReceipt || (paysCash && !!cashAccountId && cashBlocked)}
          onClick={() => submit({ orderId, label, body: { requestId: generateId(), items: received.filter(row => row.qty > 0),
            ...(paysCash && cashAccountId && { cashAccountId }) } })}>
          {saving ? common("loading") : t("saveReceipt")}
        </Button>}
        {mode === "correct" && correction && <Button className="h-11" disabled={saving || !validCorrection || exceedsBalance} onClick={() => submit({
          orderId, label, receiptItemId: correction.id,
          body: { requestId: generateId(), expectedQty: correction.actualQty, actualQty: Number(actual), reason: reason.trim() },
        })}>{saving ? common("loading") : t("saveCorrection")}</Button>}
      </DialogFooter>
    </div>
  </>;
}
