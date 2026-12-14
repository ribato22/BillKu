"use client";

import { use } from "react";
import { PublicDocumentStatus, usePublicDocument } from "@/components/public-document-status";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowUpRight, Printer, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CustomerDocument } from "@/components/customer-document";
import { API_BASE_URL } from "@/lib/auth";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { receiptDate, type PublicReceiptDocument } from "@/lib/receipts";

export default function ReceiptPage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = use(params);
  return <CustomerReceipt key={publicId} publicId={publicId} />;
}

function CustomerReceipt({ publicId }: { publicId: string }) {
  const t = useTranslations("paymentReceipt");
  const balance = useTranslations("customerBalances");
  const gateway = useTranslations("pendingGateway");
  const locale = useLocale();
  const { data: receipt, state, refresh } = usePublicDocument<PublicReceiptDocument>(
    API_BASE_URL + "/receipts/public/" + encodeURIComponent(publicId),
  );

  if (!receipt) return <PublicDocumentStatus state={state} retry={refresh}
    missing={t("missing")} missingHint={t("missingHint")} />;

  const money = (value: MinorAmount) => formatMoney(value, receipt.currencyCode, receipt.currencyMinorUnit);
  const english = locale.startsWith("en");
  const excess = receipt.status === "cancelled" ? BigInt(0) : BigInt(receipt.excessAmount ?? 0);
  const current = receipt.pendingPosting
    ? <div className="border-t pt-3"><dt className="font-semibold">{gateway("label")}</dt><dd>{gateway("customer")}</dd></div>
    : <div className="flex flex-wrap justify-between gap-3 border-t pt-3 font-semibold"><dt>{t("currentRemaining")}</dt><dd className="tabular-nums">{money(receipt.currentRemaining)}</dd></div>;
  const invoiceUrl = receipt.invoicePublicId ? "/i/" + encodeURIComponent(receipt.invoicePublicId) : null;
  return <CustomerDocument>
      <header className="space-y-2 border-b pb-5">
        <p className="bx-enter-late break-words text-sm font-semibold text-muted-foreground">{receipt.businessName}</p>
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          {t(receipt.status === "cancelled" ? "cancelledTitle" : "title")}
        </h1>
        <p className="[overflow-wrap:anywhere] text-sm text-muted-foreground">{t("number")} <span className="font-medium text-foreground">{receipt.receiptNumber}</span></p>
      </header>

      {receipt.status === "cancelled" ? <>
        <div className="space-y-1 rounded-lg border bg-muted/30 p-4">
          <p className="font-medium">{t("cancelledOn", { date: receiptDate(receipt.cancelledAt, locale) })}</p>
          <p className="text-sm text-muted-foreground">{t("cancelledHint")}</p>
        </div>
        <dl className="space-y-3 text-sm">
          <div className="flex flex-wrap justify-between gap-3"><dt>{t("invoice")}</dt><dd className="break-all font-medium">{receipt.invoiceNumber}</dd></div>
          {current}
        </dl>
      </> : <>
        <dl className="space-y-2">
          <div>
            <dt className="text-sm font-medium">{t("received")}</dt>
            <dd className="mt-1 break-words text-3xl font-semibold tabular-nums tracking-tight text-primary print:text-black">{money(receipt.amount)}</dd>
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
        <dl className="grid gap-x-6 gap-y-4 rounded-lg border bg-muted/30 p-4 text-sm min-[380px]:grid-cols-2 sm:p-5 print:bg-white">
            <div><dt className="text-muted-foreground">{t("payer")}</dt><dd className="mt-0.5 break-words font-medium">{receipt.customerName}</dd></div>
            <div><dt className="text-muted-foreground">{t("date")}</dt><dd className="mt-0.5 font-medium">{receiptDate(receipt.date, locale)}</dd></div>
            <div><dt className="text-muted-foreground">{t("method")}</dt><dd className="mt-0.5 font-medium">{receipt.fromCustomerBalance ? balance("method") : t("methods." + receipt.method)}</dd></div>
            <div><dt className="text-muted-foreground">{t("invoice")}</dt><dd className="mt-0.5 [overflow-wrap:anywhere] font-medium">{receipt.invoiceNumber}</dd></div>
        </dl>

        <dl className="space-y-3 text-sm">
          <div className="flex flex-wrap justify-between gap-x-3"><dt>{t("total")}</dt><dd className="tabular-nums">{money(receipt.invoiceTotal)}</dd></div>
          {receipt.remainingAfter !== null &&
            <div className="flex flex-wrap justify-between gap-x-3 font-medium"><dt>{t("remainingAfter")}</dt><dd className="tabular-nums">{money(receipt.remainingAfter)}</dd></div>}
          {current}
        </dl>
        {receipt.remainingAfter === null && <p className="text-sm text-muted-foreground">{t("historical")}</p>}
      </>}
      <div className="flex flex-wrap gap-2 border-t pt-5 print:hidden">
        {receipt.status !== "cancelled" && <Button type="button" className="min-h-11" onClick={() => window.print()}><Printer aria-hidden="true" />{t("print")}</Button>}
        {invoiceUrl && <Button asChild variant="outline" className="min-h-11"><Link href={invoiceUrl} prefetch={false}>{t("viewInvoice")}<ArrowUpRight aria-hidden="true" /></Link></Button>}
        <Button type="button" variant="ghost" className="min-h-11" onClick={refresh}><RefreshCw aria-hidden="true" />{t("refresh")}</Button>
      </div>
  </CustomerDocument>;
}
