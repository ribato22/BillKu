"use client";

import { use, useCallback, useEffect, useRef, useState } from "react";
import { PublicDocumentStatus, usePublicDocument } from "@/components/public-document-status";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowUpRight, CheckCircle2, Printer, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CustomerDocument } from "@/components/customer-document";
import { API_BASE_URL } from "@/lib/auth";
import { readPublicJson, type PublicReadError } from "@/lib/public-read";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { receiptDate, type PublicReceiptDocument } from "@/lib/receipts";
import styles from "./receipt-print.module.css";

export default function ReceiptPage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = use(params);
  return <CustomerReceipt key={publicId} publicId={publicId} />;
}

function CustomerReceipt({ publicId }: { publicId: string }) {
  const t = useTranslations("paymentReceipt");
  const balance = useTranslations("customerBalances");
  const invoices = useTranslations("invoices");
  const gateway = useTranslations("pendingGateway");
  const locale = useLocale();
  const [paper, setPaper] = useState("A4");
  const endpoint = API_BASE_URL + "/receipts/public/" + encodeURIComponent(publicId);
  const { data: receipt, setData, state, refresh } = usePublicDocument<PublicReceiptDocument>(endpoint);
  const check = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  const [changed, setChanged] = useState(false);
  const [failure, setFailure] = useState<PublicReadError | null>(null);
  const reload = useCallback(() => {
    check.current?.abort();
    check.current = null;
    setChanged(false);
    setChecking(false);
    setFailure(null);
    refresh();
  }, [refresh]);

  useEffect(() => {
    function resume() {
      if (document.visibilityState === "visible") reload();
      else check.current?.abort();
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) reload();
    }
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", restore);
    return () => {
      check.current?.abort();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", restore);
    };
  }, [reload]);

  async function printReceipt() {
    if (check.current || !receipt || receipt.status === "cancelled") return;
    const controller = new AbortController();
    check.current = controller;
    setChecking(true);
    const result = await readPublicJson<{ data: PublicReceiptDocument }>(endpoint, controller.signal);
    if (controller.signal.aborted || document.visibilityState !== "visible") return;
    check.current = null;
    setChecking(false);
    if ("error" in result) {
      setFailure(result.error);
      return;
    }
    const latest = result.value?.data;
    if (!latest || latest.publicId !== receipt.publicId) {
      setFailure("failed");
      return;
    }
    if (latest.status === "cancelled" || JSON.stringify(latest) !== JSON.stringify(receipt)) {
      setData(latest);
      setChanged(latest.status !== "cancelled");
      return;
    }
    setChanged(false);
    window.print();
  }

  if (!receipt || failure) return <PublicDocumentStatus state={failure ?? state} retry={reload}
    missing={t("missing")} missingHint={t("missingHint")} />;

  const money = (value: MinorAmount) => formatMoney(value, receipt.currencyCode, receipt.currencyMinorUnit);
  const english = locale.startsWith("en");
  const excess = receipt.status === "cancelled" ? BigInt(0) : BigInt(receipt.excessAmount ?? 0);
  // An earlier installment remains proof of that installment after a later payment.
  const settled = receipt.status !== "cancelled" && !receipt.pendingPosting &&
    String(receipt.remainingAfter) === "0" && String(receipt.currentRemaining) === "0";
  const current = receipt.pendingPosting
    ? <div className="border-t border-dashed pt-3"><dt className="font-semibold">{gateway("label")}</dt><dd>{gateway("customer")}</dd></div>
    : <div className="flex flex-wrap justify-between gap-x-3 border-t border-dashed pt-3 text-base font-bold text-primary print:text-black">
        <dt>{t("currentRemaining")}</dt><dd className="bk-amount ms-auto text-end">{money(receipt.currentRemaining)}</dd>
      </div>;
  const invoiceUrl = receipt.invoicePublicId ? "/i/" + encodeURIComponent(receipt.invoicePublicId) : null;
  const thermal = receipt.status !== "cancelled" && paper !== "A4";
  const actions = <>
    {changed && <p role="alert" className="w-full border-y border-dashed py-3 text-sm font-semibold">{t("changed")}</p>}
    {receipt.status !== "cancelled" && <div className="flex w-full flex-wrap items-end gap-2">
      <label className="flex min-w-36 flex-1 flex-col gap-1 text-sm font-medium">
        {t("paperSize")}
        <select className="min-h-11 rounded-md border border-input bg-card px-2 text-base focus-visible:outline-2 focus-visible:outline-ring"
          value={paper} disabled={checking} onChange={event => setPaper(event.target.value)}
          aria-describedby={thermal ? "receipt-print-hint" : undefined}>
          <option value="A4">A4</option>
          {["58", "80"].map(width => <option key={width} value={width}>{t("thermalPaper", { width })}</option>)}
        </select>
      </label>
      <Button type="button" className="min-h-11 grow" disabled={checking} aria-busy={checking} onClick={printReceipt}>
        <Printer aria-hidden="true" />{t(checking ? "checking" : "print")}
      </Button>
      {thermal && <p id="receipt-print-hint" role="status" className="w-full text-sm text-muted-foreground">{t("thermalHint", { width: paper })}</p>}
    </div>}
    {invoiceUrl && <Button asChild variant="outline" className="min-h-11"><Link href={invoiceUrl} prefetch={false}>{t("viewInvoice")}<ArrowUpRight aria-hidden="true" /></Link></Button>}
    <Button type="button" variant="ghost" className="min-h-11" onClick={reload}><RefreshCw aria-hidden="true" />{t("refresh")}</Button>
  </>;
  return <div className={thermal ? styles.roll : styles.a4} data-paper={paper}>
    <CustomerDocument receipt={receipt.status !== "cancelled"} actions={actions}>
      <header className="border-b border-dashed pb-5 text-center">
        <p className="text-xl font-bold tracking-tight">{receipt.businessName}</p>
        <h1 className="mt-3 font-mono text-sm font-bold tracking-widest uppercase">
          {t(receipt.status === "cancelled" ? "cancelledTitle" : "title")}
        </h1>
        <p className="bk-code mt-1 text-sm text-muted-foreground"><span className="sr-only">{t("number")} </span>{receipt.receiptNumber}</p>
      </header>

      {receipt.status === "cancelled" ? <>
        <div className="space-y-1 border-b border-dashed pb-5">
          <p className="font-medium">{t("cancelledOn", { date: receiptDate(receipt.cancelledAt, locale) })}</p>
          <p className="text-sm text-muted-foreground">{t("cancelledHint")}</p>
        </div>
        <dl className="space-y-3 text-sm">
          <div className="flex flex-wrap justify-between gap-3"><dt>{t("invoice")}</dt><dd className="break-all font-medium">{receipt.invoiceNumber}</dd></div>
          {current}
        </dl>
      </> : <>
        <dl className="space-y-2 print:break-inside-avoid">
          <div className="text-center">
            <dt className="flex items-center justify-center gap-2 font-semibold text-primary print:text-black">
              <CheckCircle2 aria-hidden="true" size={19} />{t("received")}
            </dt>
            <dd className="bk-amount mt-1 text-4xl font-bold tracking-tight sm:text-[2.625rem]">{money(receipt.amount)}</dd>
          </div>
          {excess > BigInt(0) && <>
            <div className="flex flex-wrap justify-between gap-x-3 border-t pt-2 text-sm">
              <dt>{english ? "Applied to this invoice" : "Untuk faktur ini"}</dt>
              <dd className="break-all font-medium tabular-nums">{money((BigInt(receipt.amount) - excess).toString())}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-3 text-sm">
              <dt>{english ? "Added to your balance at payment" : "Masuk ke saldo saat pembayaran"}</dt>
              <dd className="break-all font-medium tabular-nums">{money(excess.toString())}</dd>
            </div>
          </>}
        </dl>
        <dl className="space-y-2.5 border-y border-dashed py-5 text-sm print:break-inside-avoid [&>div]:flex [&>div]:flex-wrap [&>div]:gap-x-3 [&_dd]:ms-auto [&_dd]:text-end [&_dd]:font-mono [&_dt]:text-muted-foreground">
            <div><dt>{t("invoice")}</dt><dd>{receipt.invoiceNumber}</dd></div>
            <div><dt>{t("payer")}</dt><dd>{receipt.customerName}</dd></div>
            <div><dt>{t("date")}</dt><dd>{receiptDate(receipt.date, locale)}</dd></div>
            <div><dt>{t("method")}</dt><dd>{receipt.fromCustomerBalance ? balance("method") : t("methods." + receipt.method)}</dd></div>
        </dl>

        <dl className="space-y-3 text-sm print:break-inside-avoid">
          <div className="flex flex-wrap justify-between gap-x-3"><dt>{t("total")}</dt><dd className="bk-amount ms-auto text-end">{money(receipt.invoiceTotal)}</dd></div>
          {receipt.remainingAfter !== null &&
            <div className="flex flex-wrap justify-between gap-x-3 font-medium"><dt>{t("remainingAfter")}</dt><dd className="bk-amount ms-auto text-end">{money(receipt.remainingAfter)}</dd></div>}
          {current}
        </dl>
        {receipt.remainingAfter === null && <p className="text-sm text-muted-foreground">{t("historical")}</p>}
        {!receipt.pendingPosting && <footer className="border-t border-dashed pt-5 text-center print:break-inside-avoid">
          <span className="bk-stamp">{settled ? invoices("statusPaid") : t("receivedStamp")}</span>
          <p className="mt-3 font-editorial text-3xl italic">{t("thanks")}</p>
        </footer>}
      </>}
    </CustomerDocument>
  </div>;
}
