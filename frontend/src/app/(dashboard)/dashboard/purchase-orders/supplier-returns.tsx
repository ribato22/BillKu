"use client";

import { useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { exactMinorUnits } from "@/lib/money";
import { orderMoney, type Purchase, type PurchaseDetail, type ReceiptItem, type SubmitOrder, type SupplierReturn, type SupplierSettlement } from "./order";

type Summary = Pick<Purchase, "currencyCode" | "currencyMinorUnit" | "pendingRefundAmount" | "pendingReplacementQty">;

export function PendingReturns({ summary }: { summary: Summary }) {
  const t = useTranslations("purchaseOrders");
  const refund = BigInt(summary.pendingRefundAmount ?? 0) > 0;
  if (!refund && !summary.pendingReplacementQty) return null;
  return <span className="block space-y-1 break-words text-sm font-medium text-amber-800 sm:col-span-2 dark:text-amber-200">
    {refund && <span className="block">{t("pendingRefund", { amount: orderMoney(summary, summary.pendingRefundAmount) })}</span>}
    {summary.pendingReplacementQty > 0 && <span className="block">{t("pendingReplacement", { qty: summary.pendingReplacementQty })}</span>}
  </span>;
}

export function ReturnHistory({ order, settle, returnReplacement, correct, saving }: {
  order: PurchaseDetail; settle: (entry: SupplierReturn, part?: SupplierSettlement) => void; saving: boolean;
  returnReplacement: (line: ReceiptItem, source: SupplierSettlement) => void;
  correct: (entry: SupplierReturn) => void;
}) {
  const t = useTranslations("purchaseOrders"), methods = useTranslations("paymentReceipt.methods");
  const dates = new Intl.DateTimeFormat(useLocale(), { timeZone: "Asia/Jakarta", dateStyle: "medium" });
  if (!order.returns?.length) return null;
  const lines = new Map(order.history.flatMap(receipt => receipt.items.map(line => [line.id, line] as const)));
  const settlements = new Map(order.returns.flatMap(row => (row.settlements ?? []).map(part => [part.id, part] as const)));
  return <section aria-label={t("returnHistory")} className="space-y-2">
    <h3 className="font-semibold">{t("returnHistory")}</h3>
    <PendingReturns summary={order} />
    <ul className="divide-y rounded-lg border">
      {order.returns.map(entry => {
        const line = lines.get(entry.receiptItemId);
        const source = entry.sourceSettlementId && settlements.get(entry.sourceSettlementId);
        const parts = entry.settlements ?? [];
        const change = entry.correction;
        return <li key={entry.id} className="space-y-2 break-words p-3">
        <div className={"flex flex-wrap justify-between gap-x-3 font-medium" + (change ? " text-muted-foreground line-through" : "")}>
          <span>{change?.previousQty ?? entry.qty} × {entry.description}</span>
          <span className="tabular-nums">{orderMoney(order, change?.previousTotal ?? entry.total)}</span>
        </div>
        <p className="text-xs text-muted-foreground">{dates.format(new Date(entry.createdAt))} · {entry.actorName}</p>
        {source && <p className="text-sm font-medium">{t("replacementSource", {
          qty: source.qty, date: dates.format(new Date(source.date)),
        })}</p>}
        <p>{entry.reason}</p>
        {change ? <div className="space-y-1 rounded-md bg-muted p-2">
          <p className="font-semibold">{change.actualQty
            ? t("returnRevised", { before: change.previousQty, after: change.actualQty }) : t("returnVoided")}</p>
          <p>{change.reason}</p>
          <p className="text-xs text-muted-foreground">{dates.format(new Date(change.createdAt))} · {change.actorName}</p>
        </div> : entry.mode === "replacement" ? <p>{t("exchange")}</p> : <>
          <p>{t("creditValue", { amount: orderMoney(order, entry.creditAmount) })}</p>
          {BigInt(entry.refundAmount) > 0 && <p>{t("refundValue", { amount: orderMoney(order, entry.refundAmount) })}</p>}
        </>}
        {parts.map(part => <article key={part.id} className="space-y-1 border-l-2 pl-3">
          <p className="font-medium tabular-nums">
            {part.cancelled ? t("settlementCancelled") : entry.mode === "refund" ? t("fundsReceived", { amount: orderMoney(order, part.amount) })
              : t("goodsReceived", { qty: part.qty })}
            {part.refundMethod && " · " + methods(part.refundMethod)}
          </p>
          <p className="text-xs text-muted-foreground">{dates.format(new Date(part.date))} · {part.actorName}</p>
          {part.corrections?.map(change => <div key={change.id} className="rounded-md bg-muted p-2">
            <p className="font-medium tabular-nums">{entry.mode === "refund"
              ? t("correctedFunds", { before: orderMoney(order, change.previousAmount), after: orderMoney(order, change.actualAmount) })
              : t("correctedGoods", { before: change.previousQty, after: change.actualQty })}</p>
            <p>{change.reason}</p>
            <p className="text-xs text-muted-foreground">{dates.format(new Date(change.date))} · {change.actorName}</p>
          </div>)}
          {part.returnedQty > 0 && <p>{t("returnedUnits", { returned: part.returnedQty, available: part.returnableQty })}</p>}
          {!change && !part.cancelled && <div className="flex flex-wrap gap-2 pt-1">
            {entry.minimumSettlementDate && entry.settlementVersion &&
              <Button className="min-h-11 max-w-full whitespace-normal" variant="outline" disabled={saving}
                onClick={() => settle(entry, part)}>{t(entry.mode === "refund" ? "correctFunds" : "correctReplacement")}</Button>}
            {entry.mode === "replacement" && line && part.returnableQty > 0 && part.returnVersion &&
              <Button className="min-h-11 max-w-full whitespace-normal" variant="outline" disabled={saving}
                onClick={() => returnReplacement(line, part)}>{t("returnReplacement")}</Button>}
          </div>}
        </article>)}
        {!change && (entry.status === "pending" ? <>
          {!!parts.length && <p className="font-medium tabular-nums">{entry.mode === "refund"
            ? t("refundRemaining", { amount: orderMoney(order, entry.remainingRefundAmount) })
            : t("replacementRemaining", { qty: entry.remainingReplacementQty })}</p>}
          <Button className="h-11" disabled={saving || !entry.settlementVersion} onClick={() => settle(entry)}>
            {t(entry.mode === "refund" ? "collectRefund" : "receiveReplacement")}
          </Button>
        </> : <>
          <p className="font-medium">{t(entry.mode === "replacement" ? "replacementReceived" :
            BigInt(entry.refundAmount) > 0 ? "refundReceived" : "credited")}
            {parts.length <= 1 && entry.refundMethod && " · " + methods(entry.refundMethod)}</p>
          {!parts.length && entry.settledAt && <p className="text-xs text-muted-foreground">{dates.format(new Date(entry.settledAt))}
            {entry.settlementActorName && " · " + entry.settlementActorName}</p>}
        </>)}
        {!change && (entry.correctionVersion || entry.activeSettlement) && <div className="space-y-1">
          <Button className="min-h-11 max-w-full whitespace-normal" variant="outline"
            disabled={saving || entry.activeSettlement || !entry.correctionVersion} onClick={() => correct(entry)}>
            {t("correctReturn")}
          </Button>
          {entry.activeSettlement && <p className="text-sm text-muted-foreground">{t("returnSettlementFirst")}</p>}
        </div>}
      </li>;
      })}
    </ul>
  </section>;
}

export interface FormProps {
  order: PurchaseDetail;
  submit: SubmitOrder;
  saving: boolean;
  error: string;
  back: () => void;
}

export function FormFrame({ order, saving, error, back, title, label, valid, confirm, children, destructive }: Omit<FormProps, "submit"> & {
  title: string; label: string; valid: boolean; confirm: () => void; children: ReactNode; destructive?: boolean;
}) {
  const t = useTranslations("purchaseOrders"), common = useTranslations("common");
  const { isOnline } = useSync();
  return <>
    <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription className="break-words">{order.vendorName} · {order.orderNumber}</DialogDescription>
    </DialogHeader>
    <div className="min-h-0 space-y-4 overflow-y-auto px-5 py-4 text-sm">{children}</div>
    <div className="space-y-2 border-t p-4">
      {!isOnline && <p role="status" className="text-sm">{t("returnOffline")}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="grid grid-cols-[auto_1fr] sm:flex">
        <Button className="h-11" variant="outline" disabled={saving} onClick={back}>{common("back")}</Button>
        <Button className="min-h-11 whitespace-normal" variant={destructive ? "destructive" : "default"} disabled={!valid || !isOnline || saving}
          onClick={() => { if (navigator.onLine && valid && !saving) confirm(); }}>{saving ? common("loading") : label}</Button>
      </DialogFooter>
    </div>
  </>;
}

export function SupplierReturnForm({ line, source, submit, ...props }: FormProps & { line: ReceiptItem; source?: SupplierSettlement }) {
  const { order, saving } = props;
  const t = useTranslations("purchaseOrders");
  const locale = useLocale();
  const [mode, setMode] = useState<SupplierReturn["mode"]>("refund");
  const [input, setInput] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const item = order.items.find(row => row.id === line.itemId);
  const qty = Number(input);
  const { returnableQty, returnVersion } = source ?? line;
  const valid = !!item && /^\d+$/.test(input) && Number.isSafeInteger(qty) && qty > 0 && qty <= returnableQty;
  const tracked = line.stockDelta > 0;
  const insufficient = tracked && valid && !!item.product && item.product.currentStock < qty;
  const total = valid ? BigInt(qty) * BigInt(item.unitPrice) : BigInt(0);
  const balance = BigInt(order.remainingAmount);
  const credit = total < balance ? total : balance;
  const money = (value: bigint) => orderMoney(order, String(value));
  const replacing = mode === "replacement";
  const title = t(source ? "returnReplacement" : "returnGoods");
  return <FormFrame {...props} title={title} label={t("saveReturn")}
    valid={valid && !insufficient && !!reason.trim() && confirmed} confirm={() => submit({
      orderId: order.id, returnReceiptId: line.id,
      label: order.orderNumber + " · " + title + " · " + qty + " × " + line.description,
      body: { requestId: generateId(), expectedVersion: returnVersion, sourceSettlementId: source?.id, mode, qty, reason: reason.trim() },
    })}>
    <div className="space-y-1 break-words">
      <p className="font-semibold">{line.description}</p>
      <p>{t("returnAvailable", { qty: returnableQty })} · {item && orderMoney(order, item.unitPrice)}</p>
      <p className="text-muted-foreground">{source ? t("replacementSource", {
        qty: source.qty, date: new Date(source.date).toLocaleDateString(locale, { dateStyle: "medium", timeZone: "Asia/Jakarta" }),
      }) : t("returnHint")}</p>
    </div>
    <fieldset className="grid grid-cols-2 gap-2" disabled={saving}>
      <legend className="mb-2 font-medium">{t("returnMode")}</legend>
      {(["refund", "replacement"] as const).map(choice => <label key={choice}
        className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-2 py-1 has-checked:border-primary has-checked:bg-primary/5">
        <input className="size-4 shrink-0 accent-primary" type="radio" name="supplierReturn" checked={mode === choice}
          onChange={() => { setMode(choice); setConfirmed(false); }} />
        {t(choice === "refund" ? "refundOption" : "exchange")}
      </label>)}
    </fieldset>
    <label className="grid gap-1.5">{t("returnQty")}
      <Input className="h-11" inputMode="numeric" type="number" min={1} max={returnableQty} step={1}
        required disabled={saving} value={input} aria-invalid={!!input && (!valid || insufficient)}
        onChange={event => { setInput(event.target.value); setConfirmed(false); }} />
    </label>
    {input && !valid && <p role="alert" className="text-destructive">{t("invalidReturnQty", { qty: returnableQty })}</p>}
    {insufficient && <p role="alert" className="text-destructive">{t("stockTooLow")}</p>}
    {valid && !insufficient && <div role="status" className="space-y-1 break-words rounded-lg bg-muted p-3 tabular-nums">
      <p className="font-semibold">{t("returnTotal", { amount: money(total) })}</p>
      <p>{tracked ? t("deduct", { qty }) : t("returnUntracked")}</p>
      {replacing ? <p>{t("exchangeHint")}</p> : <>
        <p>{t("creditValue", { amount: money(credit) })}</p>
        <p>{t("balance")} · {money(balance - credit)}</p>
        {total > credit && <p className="font-medium">{t("pendingRefund", { amount: money(total - credit) })}</p>}
        {total > credit && <p>{t("pendingHint")}</p>}
      </>}
    </div>}
    <label className="grid gap-1.5">{t("returnReason")}
      <Input className="h-11" maxLength={300} required value={reason} disabled={saving} onChange={event => setReason(event.target.value)} />
    </label>
    <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3">
      <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={confirmed} disabled={saving || !valid || insufficient}
        onChange={event => setConfirmed(event.target.checked)} />{t("confirmSent")}
    </label>
  </FormFrame>;
}

export function SettleReturnForm({ entry, submit, ...props }: FormProps & { entry: SupplierReturn }) {
  const { order, saving } = props;
  const t = useTranslations("purchaseOrders"), methods = useTranslations("paymentReceipt.methods");
  const [method, setMethod] = useState("");
  const [cashAccountId, setCashAccountId] = useState("");
  const [date, setDate] = useState(() => jakartaDay.format(new Date()));
  const [confirmed, setConfirmed] = useState(false);
  const latestReceipt = entry.settlements[0]?.date;
  const minDay = entry.minimumSettlementDate ?? jakartaDay.format(new Date(latestReceipt ?? entry.createdAt));
  const today = jakartaDay.format(new Date());
  const validDay = date >= minDay && date <= today;
  const refund = entry.mode === "refund";
  const balance = BigInt(refund ? entry.remainingRefundAmount : entry.remainingReplacementQty);
  const digits = refund ? order.currencyMinorUnit : 0;
  const [input, setInput] = useState(() => {
    const raw = String(balance).padStart(digits + 1, "0");
    return digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw;
  });
  const value = BigInt(exactMinorUnits(input.trim().replace(",", "."), digits) ?? 0);
  const amount = orderMoney(order, value.toString());
  const qty = Number(value);
  const valid = value > 0 && value <= balance;
  const ready = valid && validDay && (!refund || !!method);
  const title = t(refund ? "collectRefund" : "receiveReplacement");
  const tracked = order.history.some(receipt => receipt.items.some(line => line.id === entry.receiptItemId && line.stockDelta > 0));
  return <FormFrame {...props} title={title} label={t("saveSettlement")}
    valid={confirmed && ready} confirm={() => submit({
      orderId: order.id, settleReturnId: entry.id,
      label: order.orderNumber + " · " + title + " · " + (refund ? amount : qty + " × " + entry.description),
      body: { requestId: generateId(), date, expectedVersion: entry.settlementVersion,
        ...(refund ? { amount: value.toString(), refundMethod: method, ...(cashAccountId && { cashAccountId }) } : { qty }) },
    })}>
    <div className="space-y-2 break-words rounded-lg bg-muted p-3">
      <p className="font-medium">{entry.qty} × {entry.description}</p>
      <p>{entry.reason}</p>
      <p className="font-semibold tabular-nums">{refund
        ? t("pendingRefund", { amount: orderMoney(order, entry.remainingRefundAmount) })
        : t("pendingReplacement", { qty: entry.remainingReplacementQty })}</p>
    </div>
    <p className="text-muted-foreground">{t("partialHint")}</p>
    <label className="grid gap-1.5">{refund ? t("fundsInput", { code: order.currencyCode }) : t("replacementInput")}
      <Input className="h-11" disabled={saving} required maxLength={30} inputMode={digits ? "decimal" : "numeric"}
        value={input} aria-invalid={!!input && !valid}
        onChange={event => { setInput(event.target.value); setConfirmed(false); }} />
    </label>
    {valid ? <div role="status" className="space-y-1 break-words tabular-nums">
      {!refund && <p>{tracked ? t("replacementStock", { qty }) : t("returnUntracked")}</p>}
      <p className="font-medium">{refund ? t("refundRemaining", { amount: orderMoney(order, String(balance - value)) })
        : t("replacementRemaining", { qty: Number(balance - value) })}</p>
    </div> : input && <p role="alert" className="text-destructive">{refund
      ? value > balance ? t("excessRefund") : t("amountInvalid", { digits })
      : t("invalidReturnQty", { qty: entry.remainingReplacementQty })}</p>}
    {refund && <label className="grid gap-1.5">{t("refundMethod")}
      <select required className="h-11 rounded-md border bg-background px-3" disabled={saving} value={method}
        onChange={event => { setMethod(event.target.value); setConfirmed(false); }}>
        <option value="">{t("selectMethod")}</option>
        {["cash", "transfer", "ewallet", "qris", "other"].map(option =>
          <option value={option} key={option}>{methods(option)}</option>)}
      </select>
    </label>}
    <label className="grid gap-1.5">{t("settlementDate")}
      <Input className="h-11" type="date" required value={date} disabled={saving} min={minDay} max={today}
        onChange={event => { setDate(event.target.value); setConfirmed(false); }} />
    </label>
    {!validDay && <p role="alert" className="text-destructive">{t(latestReceipt ? "invalidPartDate" : "invalidSettlementDate")}</p>}
    {refund && <CashAccountPicker direction="incoming" currencyCode={order.currencyCode} date={date}
      value={cashAccountId} onChange={id => { setCashAccountId(id); setConfirmed(false); }} disabled={saving} />}
    {valid && <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 font-medium">
      <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={confirmed}
        disabled={saving || !ready} onChange={event => setConfirmed(event.target.checked)} />
      {refund ? t("receivedFunds", { amount }) : t("receivedReplacement", { qty })}
    </label>}
  </FormFrame>;
}
