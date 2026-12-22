"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { CashOutflowCheck } from "@/components/cash-outflow-check";
import { useSync } from "@/components/sync-provider";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney } from "@/lib/money";

interface Preview {
  total: number;
  creditAmount: number;
  refundAmount: number;
  remainingAfter: number;
  items: { description: string; qty: number; amount: number; restock: boolean }[];
  previousRefundAmount?: number;
  refundDelta?: number;
  stockChanges?: { description: string; delta: number }[];
}

export interface ReturnEntry extends Omit<Preview, "items"> {
  id: string;
  status: "active" | "corrected" | "cancelled";
  reversedAt: string | null;
  reversalReason: string | null;
  replacementNumber: string | null;
  returnNumber: string;
  refundMethod: string | null;
  reason: string;
  createdAt: string;
  publicId: string | null;
  items: (Preview["items"][number] & { invoiceItemId: string; restockableQty: number })[];
}

export type ReturnRevision = { original: ReturnEntry; cancel: boolean };

export interface ReturnPlan {
  version: string;
  invoiceNumber: string;
  freeInvoice?: boolean;
  currencyCode: string;
  currencyMinorUnit: number;
  remaining: number;
  items: {
    invoiceItemId: string; description: string; qty: number;
    availableQty: number; restockableQty: number; tracked: boolean;
  }[];
  history: ReturnEntry[];
}

export type ReturnSubmission = {
  requestId: string;
  expectedVersion: string;
  items: { invoiceItemId: string; qty: number; restock: boolean }[];
  reason: string;
  refundMethod?: string;
  cashAccountId?: string;
} & ({ revisionId?: never; confirmedRefundAmount: number; confirmedRefundDelta?: never } |
  { revisionId: string; confirmedRefundDelta: number; confirmedRefundAmount?: never });

export function returnPath(base: string, revisionId?: string) {
  return revisionId ? base + "/" + encodeURIComponent(revisionId) + "/revisions" : base;
}

// One invoice line may have been allocated across multiple deliveries.
function editableLines(plan: ReturnPlan, original?: ReturnEntry) {
  const previous = new Map<string, { qty: number; eligible: number; restock: boolean }>();
  for (const line of original?.items ?? []) {
    const prior = previous.get(line.invoiceItemId);
    previous.set(line.invoiceItemId, {
      qty: (prior?.qty ?? 0) + line.qty, eligible: (prior?.eligible ?? 0) + line.restockableQty, restock: line.restock,
    });
  }
  return plan.items.map(line => {
    const old = previous.get(line.invoiceItemId);
    const originalQty = Number((old?.qty ?? 0).toFixed(6));
    return { ...line, originalQty, originalRestock: old?.restock ?? false,
      availableQty: Number((line.availableQty + originalQty).toFixed(6)),
      restockableQty: line.restockableQty + (old?.eligible ?? 0) };
  }).filter(line => line.availableQty > 0);
}

export function ReturnSummary({ plan, result }: { plan: ReturnPlan; result: Preview }) {
  const t = useTranslations("invoiceReturns");
  const proof = useTranslations("publicReturn");
  const money = (amount: number) => formatMoney(amount, plan.currencyCode, plan.currencyMinorUnit);
  const qty = new Intl.NumberFormat(useLocale(), { maximumFractionDigits: 6 });
  return <div className="space-y-3 rounded-lg bg-muted/60 p-3">
    {!!result.items.length && <ul className="space-y-2">
      {result.items.map((item, index) => <li key={index} className="break-words">
        {qty.format(item.qty)} × {item.description}{!plan.freeInvoice && " · " + money(item.amount)}
        <p className="text-xs text-muted-foreground">{t(item.restock ? "restocked" : "noStock")}</p>
      </li>)}
    </ul>}
    {plan.freeInvoice ? <p className="font-medium">{proof("goodsOnly")}</p>
    : <dl className="space-y-1 border-t pt-2 tabular-nums">
      {(["total", "creditAmount", "refundAmount", "remainingAfter"] as const).map(key => <div key={key}
        className={"flex flex-wrap justify-between gap-x-2 " + (key === "refundAmount" ? "font-semibold" : "")}>
        <dt>{t(key)}</dt><dd className="break-all">{money(result[key])}</dd>
      </div>)}
    </dl>}
  </div>;
}

export function InvoiceReturnForm({ plan, path, save, saving, close, reload, revision }: {
  plan: ReturnPlan; path: string; save: (body: ReturnSubmission) => void;
  saving: boolean; close: () => void; reload: () => void; revision?: ReturnRevision;
}) {
  const t = useTranslations("invoiceReturns"), common = useTranslations("common");
  const proof = useTranslations("publicReturn");
  const methods = useTranslations("paymentReceipt.methods");
  const locale = useLocale();
  const { isOnline } = useSync();
  const cancelling = revision?.cancel;
  const original = revision?.original;
  const quantities = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
  const money = (amount: number) => formatMoney(amount, plan.currencyCode, plan.currencyMinorUnit);
  const [changes, setChanges] = useState<Record<string, { input: string; restock: boolean }>>({});
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [method, setMethod] = useState("");
  const [cashAccountId, setCashAccountId] = useState("");
  const [cashBlocked, setCashBlocked] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [changed, setChanged] = useState(false);
  const [error, setError] = useState("");
  const busy = saving || checking;
  const rows = editableLines(plan, original).map(line => {
    const { input, restock } = changes[line.invoiceItemId] ?? {
      input: line.originalQty ? String(line.originalQty) : "", restock: line.originalRestock,
    };
    const qty = Number(input.replace(",", "."));
    const valid = !input || ((line.tracked ? /^\d+$/ : /^\d+([.,]\d{1,6})?$/).test(input) && qty <= line.availableQty);
    const canRestock = valid && Number.isInteger(qty) && qty > 0 && qty <= line.restockableQty;
    return { ...line, input, qty, valid, canRestock, restock: canRestock && restock };
  });
  const items = cancelling ? [] : rows.filter(row => row.qty > 0).map(({ invoiceItemId, qty, restock }) => ({ invoiceItemId, qty, restock }));
  const modified = rows.some(row => row.qty !== row.originalQty || row.restock !== row.originalRestock);
  const ready = !!reason.trim() && (cancelling || (rows.every(row => row.valid) && items.length > 0 && modified));
  const request = { items, expectedVersion: plan.version };
  const delta = preview?.refundDelta ?? preview?.refundAmount ?? 0;
  const title = cancelling ? "cancelReturn" : original ? "correctReturn" : "create";
  const saveLabel = cancelling ? "confirmCancellation" : original ? "saveRevision" : "save";

  function submit() {
    if (!preview || !navigator.onLine || busy || cashBlocked || (delta !== 0 && !confirmed) || (delta > 0 && !method)) return;
    const body = { ...request, requestId: generateId(), reason: reason.trim(), refundMethod: delta > 0 ? method : undefined,
      ...(delta > 0 && cashAccountId && { cashAccountId }) };
    save(original ? { ...body, revisionId: original.id, confirmedRefundDelta: delta }
      : { ...body, confirmedRefundAmount: preview.refundAmount });
  }

  async function check() {
    setChecking(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth(returnPath(path, original?.id) + "/preview", {
        method: "POST", body: JSON.stringify(request),
      });
      const result = await response.json().catch(() => null);
      if (response.status === 409) {
        setChanged(true);
        setError(locale === "id" && typeof result?.message === "string" ? result.message : t("changed"));
      } else if (!response.ok) {
        setError(locale === "id" && typeof result?.message === "string" ? result.message : t("previewFailed"));
      } else {
        const data = result?.data;
        if (!Number.isSafeInteger(data?.refundAmount) || data.refundAmount < 0 || !Array.isArray(data.items)) throw new Error();
        if (plan.freeInvoice && (data.total !== 0 || data.creditAmount !== 0 || data.refundAmount !== 0 || data.remainingAfter !== 0)) throw new Error();
        if (original && (!Number.isSafeInteger(data.refundDelta) || data.previousRefundAmount !== original.refundAmount ||
          data.refundAmount - data.previousRefundAmount !== data.refundDelta || !Array.isArray(data.stockChanges))) throw new Error();
        setPreview(data);
        setMethod("");
        setCashAccountId("");
        setConfirmed(false);
      }
    } catch { setError(t("previewFailed")); }
    finally { setChecking(false); }
  }

  return <>
    <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
      <DialogTitle>{t(preview ? "review" : title)}</DialogTitle>
      <DialogDescription className="break-words">
        {plan.invoiceNumber} · {original && original.returnNumber + " · "}
        {plan.freeInvoice ? proof("freeInvoice", { amount: money(0) }) : t("remaining", { amount: money(plan.remaining) })}
      </DialogDescription>
    </DialogHeader>
    <div key={preview ? "review" : "select"} className="min-h-0 space-y-4 overflow-y-auto px-5 py-4 text-sm">
      {preview ? <>
        {original && <p className="font-semibold">{t(cancelling ? "afterCancellation" : "afterRevision")}</p>}
        <ReturnSummary plan={plan} result={preview} />
        {original && <div className="space-y-1 break-words">
          {!plan.freeInvoice && <>
            <p>{t("previousRefund", { amount: money(original.refundAmount) })}</p>
            <p className="font-semibold">{delta ? t(delta > 0 ? "additionalRefund" : "refundReceived", {
              amount: money(Math.abs(delta)),
            }) : t("noTransfer")}</p>
          </>}
          {preview.stockChanges?.length ? preview.stockChanges.map((change, index) =>
            <p key={index}>{t("stockEffect", { name: change.description,
              delta: (change.delta > 0 ? "+" : "") + quantities.format(change.delta) })}</p>
          ) : <p>{t("noStock")}</p>}
        </div>}
        <p className="break-words">{t(original ? "revisionReason" : "reason")} · {reason.trim()}</p>
        {delta !== 0 ? <>
          <p>{t("refundHint")}</p>
          {delta > 0 && <label className="grid gap-2">{t("method")}
            <select className="h-11 rounded-lg border bg-background px-3" value={method}
              disabled={busy} onChange={event => { setMethod(event.target.value); setConfirmed(false); }}>
              <option value="">{t("chooseMethod")}</option>
              {["cash", "transfer", "ewallet", "qris", "other"].map(value =>
                <option key={value} value={value}>{methods(value)}</option>)}
            </select>
          </label>}
          {delta > 0 && <CashAccountPicker direction="outgoing" currencyCode={plan.currencyCode}
            date={jakartaDay.format(new Date())} value={cashAccountId} disabled={busy}
            onChange={id => { setCashAccountId(id); setConfirmed(false); }} />}
          {delta > 0 && <CashOutflowCheck accountId={cashAccountId} amount={delta}
            digits={plan.currencyMinorUnit} onBlocked={setCashBlocked} />}
          <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 font-medium">
            <input className="size-5 shrink-0 accent-primary" type="checkbox" checked={confirmed}
              disabled={busy || cashBlocked || (delta > 0 && !method)} onChange={event => setConfirmed(event.target.checked)} />
            {t(delta < 0 ? "confirmReceived" : original ? "confirmAdditional" : "confirmed", { amount: money(Math.abs(delta)) })}
          </label>
        </> : !original && !plan.freeInvoice && <p>{t("creditOnly")}</p>}
      </> : <>
        {original && <p>{t(cancelling ? "cancelHint" : "correctHint")}</p>}
        {original && cancelling && <ReturnSummary plan={plan} result={original} />}
        {!cancelling && <p>{t(plan.freeInvoice ? "goodsHint" : "hint")}</p>}
        {!cancelling && rows.map(row => <div key={row.invoiceItemId} className="space-y-2 rounded-lg border p-3">
          <p className="break-words font-semibold">{row.description}</p>
          <p className="text-muted-foreground">{t("available", { qty: quantities.format(row.availableQty) })}</p>
          <label className="grid gap-1">{t("qty")}
            <Input className="h-11" inputMode={row.tracked ? "numeric" : "decimal"} value={row.input} placeholder="0"
              disabled={busy} aria-invalid={!row.valid} onChange={event => setChanges({
                ...changes, [row.invoiceItemId]: { input: event.target.value, restock: row.originalRestock },
              })} />
          </label>
          {!row.valid && <p role="alert" className="text-destructive">{t(row.tracked ? "integer" : "decimal")}</p>}
          {row.restockableQty > 0 ? <label className="flex min-h-11 items-center gap-2">
            <input className="size-5 shrink-0 accent-primary" type="checkbox" disabled={busy || !row.canRestock}
              checked={row.restock} onChange={event => setChanges({ ...changes,
                [row.invoiceItemId]: { input: row.input, restock: event.target.checked },
              })} />
            {t("restock", { qty: quantities.format(row.restockableQty) })}
          </label> : <p className="text-muted-foreground">{t("noStock")}</p>}
        </div>)}
        <label className="grid gap-1">{t(original ? "revisionReason" : "reason")}
          <Input className="h-11" required value={reason} disabled={busy} maxLength={300} onChange={event => setReason(event.target.value)} />
        </label>
      </>}
    </div>
    <div className="space-y-2 border-t p-4">
      {!isOnline && <p role="status" className="text-sm">{t("offline")}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="grid grid-cols-[auto_1fr] sm:flex">
        <Button variant="outline" className="h-11" disabled={busy}
          onClick={() => preview ? setPreview(undefined) : close()}>{common(preview ? "back" : "cancel")}</Button>
        {changed ? <Button className="h-11" onClick={reload}>{t("reload")}</Button>
          : preview ? <Button className="h-11" variant={cancelling ? "destructive" : "default"} onClick={submit}
            disabled={busy || !isOnline || cashBlocked || (delta !== 0 && !confirmed) || (delta > 0 && !method)}>
            {saving ? common("loading") : t(saveLabel)}
          </Button> : <Button className="h-11" disabled={busy || !isOnline || !ready} onClick={check}>
            {checking ? common("loading") : t("preview")}
          </Button>}
      </DialogFooter>
    </div>
  </>;
}
