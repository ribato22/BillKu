"use client";

import { use, useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { API_BASE_URL } from "@/lib/auth";
import { formatMoney } from "@/lib/money";
import { receiptDate, type PublicReceipt } from "@/lib/receipts";

export default function ReceiptPage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = use(params);
  return <CustomerReceipt key={publicId} publicId={publicId} />;
}

function CustomerReceipt({ publicId }: { publicId: string }) {
  const t = useTranslations("paymentReceipt");
  const common = useTranslations("common");
  const locale = useLocale();
  const [receipt, setReceipt] = useState<PublicReceipt | null>(null);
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

  const money = (value: number) => formatMoney(value, receipt.currencyCode, receipt.currencyMinorUnit);
  const invoiceUrl = "/i/" + encodeURIComponent(receipt.invoicePublicId);
  return <main className="min-h-screen bg-muted/40 px-3 py-6 sm:py-12 print:min-h-0 print:bg-white print:p-0">
    <article className="mx-auto max-w-xl space-y-6 rounded-lg border bg-card p-5 text-card-foreground sm:p-9 print:max-w-none print:border-0 print:bg-white print:text-black">
      <header className="space-y-1 border-b pb-5">
        <p className="mb-3 break-words font-semibold">{receipt.businessName}</p>
        <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
        <p className="break-all text-sm text-muted-foreground">{t("number")} {receipt.receiptNumber}</p>
      </header>

      <dl>
        <div>
          <dt className="text-sm">{t("received")}</dt>
          <dd className="mt-1 break-words text-3xl font-semibold tabular-nums tracking-tight text-primary print:text-black">{money(receipt.amount)}</dd>
        </div>
      </dl>
      <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <div><dt className="text-muted-foreground">{t("payer")}</dt><dd className="break-words">{receipt.customerName}</dd></div>
          <div><dt className="text-muted-foreground">{t("date")}</dt><dd>{receiptDate(receipt.date, locale)}</dd></div>
          <div><dt className="text-muted-foreground">{t("method")}</dt><dd>{t("methods." + receipt.method)}</dd></div>
          <div><dt className="text-muted-foreground">{t("invoice")}</dt><dd className="break-all">{receipt.invoiceNumber}</dd></div>
      </dl>

      <dl className="space-y-3 border-y py-4 text-sm">
        <div className="flex flex-wrap justify-between gap-x-3"><dt>{t("total")}</dt><dd className="tabular-nums">{money(receipt.invoiceTotal)}</dd></div>
        {receipt.remainingAfter !== null &&
          <div className="flex flex-wrap justify-between gap-x-3 font-medium"><dt>{t("remainingAfter")}</dt><dd className="tabular-nums">{money(receipt.remainingAfter)}</dd></div>}
        <div className="flex flex-wrap justify-between gap-x-3"><dt>{t("currentRemaining")}</dt><dd className="tabular-nums">{money(receipt.currentRemaining)}</dd></div>
      </dl>
      {receipt.remainingAfter === null && <p className="text-sm text-muted-foreground">{t("historical")}</p>}
      <div className="flex flex-wrap gap-2 print:hidden">
        <Button type="button" onClick={() => window.print()}><Printer aria-hidden="true" />{t("print")}</Button>
        <Button asChild variant="outline"><Link href={invoiceUrl}>{t("viewInvoice")}</Link></Button>
        <Button type="button" variant="ghost" onClick={refresh}>{t("refresh")}</Button>
      </div>
    </article>
  </main>;
}
