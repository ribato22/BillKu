"use client";

import { use, useEffect, useState } from "react";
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
  const common = useTranslations("common");
  const locale = useLocale();
  const [receipt, setReceipt] = useState<PublicReceiptDocument | null>(null);
  const [error, setError] = useState<"missing" | "failed" | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(API_BASE_URL + "/receipts/public/" + encodeURIComponent(publicId), {
          credentials: "omit", cache: "no-store", signal: controller.signal,
        });
        if (response.status === 404) {
          if (!controller.signal.aborted) setError("missing");
          return;
        }
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        if (!controller.signal.aborted) setReceipt(data);
      } catch {
        if (!controller.signal.aborted) setError("failed");
      }
    }
    void load();
    return () => controller.abort();
  }, [publicId, revision]);

  function refresh() {
    setReceipt(null);
    setError(null);
    setRevision(value => value + 1);
  }

  if (error) return <main className="mx-auto max-w-md space-y-3 px-5 py-16">
    <h1 className="text-2xl font-semibold">{t(error)}</h1>
    {error === "missing" ? <p>{t("missingHint")}</p> : <Button onClick={refresh}>{common("tryAgain")}</Button>}
  </main>;
  if (!receipt) return <main role="status" className="p-6 text-center">{common("loading")}</main>;

  const money = (value: MinorAmount) => formatMoney(value, receipt.currencyCode, receipt.currencyMinorUnit);
  const invoiceUrl = "/i/" + encodeURIComponent(receipt.invoicePublicId);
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
          <div className="flex flex-wrap justify-between gap-3 border-t pt-3 font-semibold"><dt>{t("currentRemaining")}</dt><dd className="tabular-nums">{money(receipt.currentRemaining)}</dd></div>
        </dl>
      </> : <>
        <dl>
          <div>
            <dt className="text-sm font-medium">{t("received")}</dt>
            <dd className="mt-1 break-words text-3xl font-semibold tabular-nums tracking-tight text-primary print:text-black">{money(receipt.amount)}</dd>
          </div>
        </dl>
        <dl className="grid gap-x-6 gap-y-4 rounded-lg border bg-muted/30 p-4 text-sm min-[380px]:grid-cols-2 sm:p-5 print:bg-white">
            <div><dt className="text-muted-foreground">{t("payer")}</dt><dd className="mt-0.5 break-words font-medium">{receipt.customerName}</dd></div>
            <div><dt className="text-muted-foreground">{t("date")}</dt><dd className="mt-0.5 font-medium">{receiptDate(receipt.date, locale)}</dd></div>
            <div><dt className="text-muted-foreground">{t("method")}</dt><dd className="mt-0.5 font-medium">{t("methods." + receipt.method)}</dd></div>
            <div><dt className="text-muted-foreground">{t("invoice")}</dt><dd className="mt-0.5 [overflow-wrap:anywhere] font-medium">{receipt.invoiceNumber}</dd></div>
        </dl>

        <dl className="space-y-3 text-sm">
          <div className="flex flex-wrap justify-between gap-x-3"><dt>{t("total")}</dt><dd className="tabular-nums">{money(receipt.invoiceTotal)}</dd></div>
          {receipt.remainingAfter !== null &&
            <div className="flex flex-wrap justify-between gap-x-3 font-medium"><dt>{t("remainingAfter")}</dt><dd className="tabular-nums">{money(receipt.remainingAfter)}</dd></div>}
          <div className="flex flex-wrap justify-between gap-x-3 border-t pt-3 font-semibold"><dt>{t("currentRemaining")}</dt><dd className="tabular-nums">{money(receipt.currentRemaining)}</dd></div>
        </dl>
        {receipt.remainingAfter === null && <p className="text-sm text-muted-foreground">{t("historical")}</p>}
      </>}
      <div className="flex flex-wrap gap-2 border-t pt-5 print:hidden">
        {receipt.status !== "cancelled" && <Button type="button" className="min-h-11" onClick={() => window.print()}><Printer aria-hidden="true" />{t("print")}</Button>}
        <Button asChild variant="outline" className="min-h-11"><Link href={invoiceUrl}>{t("viewInvoice")}<ArrowUpRight aria-hidden="true" /></Link></Button>
        <Button type="button" variant="ghost" className="min-h-11" onClick={refresh}><RefreshCw aria-hidden="true" />{t("refresh")}</Button>
      </div>
  </CustomerDocument>;
}
