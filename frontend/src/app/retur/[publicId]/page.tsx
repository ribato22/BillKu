"use client";

import { use } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowUpRight, Printer, RefreshCw } from "lucide-react";
import { CustomerDocument } from "@/components/customer-document";
import { PublicDocumentStatus, usePublicDocument } from "@/components/public-document-status";
import { Button } from "@/components/ui/button";
import { API_BASE_URL } from "@/lib/auth";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { receiptDate, type ReceiptListItem } from "@/lib/receipts";

interface ReturnProof {
  status: "active" | "corrected" | "cancelled"; reversedAt: string | null; replacementNumber: string | null;
  businessName: string; customerName: string; invoiceNumber: string; invoicePublicId: string | null;
  currencyCode: string; currencyMinorUnit: number; returnNumber: string; createdAt: string;
  total: MinorAmount; creditAmount: MinorAmount; refundAmount: MinorAmount; remainingAfter: MinorAmount;
  refundMethod: ReceiptListItem["method"] | null;
  items: { description: string; qty: number; amount: MinorAmount }[];
}

export default function ReturnPage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = use(params);
  return <CustomerReturn key={publicId} publicId={publicId} />;
}

function CustomerReturn({ publicId }: { publicId: string }) {
  const t = useTranslations("publicReturn");
  const receipt = useTranslations("paymentReceipt");
  const locale = useLocale();
  const { data: proof, state, refresh } = usePublicDocument<ReturnProof>(
    API_BASE_URL + "/returns/public/" + encodeURIComponent(publicId),
  );
  if (!proof) return <PublicDocumentStatus state={state} retry={refresh}
    missing={t("missing")} missingHint={t("missingHint")} />;

  const money = (value: MinorAmount) => formatMoney(value, proof.currencyCode, proof.currencyMinorUnit);
  const quantity = new Intl.NumberFormat(locale, { maximumFractionDigits: 20 });
  const historical = proof.status === "corrected" || proof.status === "cancelled";
  const title = proof.status === "corrected" ? "correctedTitle" : proof.status === "cancelled" ? "cancelledTitle" : "title";
  return <CustomerDocument>
    <header className="space-y-2 border-b pb-5">
      <p className="bx-enter-late break-words text-sm font-semibold text-muted-foreground">{proof.businessName}</p>
      <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{t(title)}</h1>
      <p className="[overflow-wrap:anywhere] text-sm text-muted-foreground">
        {t("number")} <span className="font-medium text-foreground">{proof.returnNumber}</span>
      </p>
    </header>
    {historical && <aside role="status" className="space-y-1 rounded-lg border bg-muted/30 p-4 text-sm print:border-black print:bg-white">
      {proof.reversedAt && <p className="font-medium">
        {t(proof.status === "corrected" ? "correctedOn" : "cancelledOn", { date: receiptDate(proof.reversedAt, locale) })}
      </p>}
      <p>{t("historical")}</p>
      {proof.status === "corrected" && proof.replacementNumber &&
        <p className="[overflow-wrap:anywhere] font-medium">{t("replacement", { number: proof.replacementNumber })}</p>}
    </aside>}
    <dl className="space-y-3 text-sm">
      <div>
        <dt className="font-medium">{t(historical ? "originalTotal" : "total")}</dt>
        <dd className={`mt-1 break-words font-semibold tabular-nums tracking-tight print:text-black ${historical ? "text-xl" : "text-3xl text-primary"}`}>
          {money(proof.total)}
        </dd>
      </div>
      <div className="flex flex-wrap justify-between gap-x-3">
        <dt>{t("credit")}</dt><dd className="break-words font-medium tabular-nums">{money(proof.creditAmount)}</dd>
      </div>
      <div className="flex flex-wrap justify-between gap-x-3">
        <dt>{t("refund")}</dt><dd className="break-words font-medium tabular-nums">{money(proof.refundAmount)}</dd>
      </div>
      {proof.refundMethod && <div className="flex flex-wrap justify-between gap-x-3">
        <dt>{t("method")}</dt><dd>{receipt("methods." + proof.refundMethod)}</dd>
      </div>}
      <div className="flex flex-wrap justify-between gap-x-3 border-t pt-3 font-semibold">
        <dt>{t(historical ? "originalRemaining" : "remainingAfter")}</dt><dd className="break-words tabular-nums">{money(proof.remainingAfter)}</dd>
      </div>
    </dl>
    <dl className="grid gap-4 rounded-lg border bg-muted/30 p-4 text-sm min-[380px]:grid-cols-2 print:bg-white">
      <div><dt className="text-muted-foreground">{receipt("invoice")}</dt>
        <dd className="mt-0.5 [overflow-wrap:anywhere] font-medium">{proof.invoiceNumber}</dd></div>
      <div><dt className="text-muted-foreground">{t("date")}</dt>
        <dd className="mt-0.5 font-medium">{receiptDate(proof.createdAt, locale)}</dd></div>
      <div className="min-[380px]:col-span-2"><dt className="text-muted-foreground">{t("customer")}</dt>
        <dd className="mt-0.5 break-words font-medium">{proof.customerName}</dd></div>
    </dl>
    <section aria-labelledby="returned-items">
      <h2 id="returned-items" className="font-semibold">{t("items")}</h2>
      <ul className="mt-2 divide-y text-sm">
        {proof.items.map((item, index) => <li key={index} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-3">
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <p>{item.description}</p>
            <p className="text-muted-foreground">{t("quantity", { value: quantity.format(item.qty) })}</p>
          </div>
          <span className="break-words font-medium tabular-nums">{money(item.amount)}</span>
        </li>)}
      </ul>
    </section>
    <div className="flex flex-wrap gap-2 border-t pt-5 print:hidden">
      <Button type="button" className="min-h-11" onClick={() => window.print()}>
        <Printer aria-hidden />{t(historical ? "printArchive" : "print")}
      </Button>
      {proof.invoicePublicId && <Button asChild variant="outline" className="min-h-11">
        <Link href={"/i/" + encodeURIComponent(proof.invoicePublicId)} prefetch={false}>
          {receipt("viewInvoice")}<ArrowUpRight aria-hidden />
        </Link>
      </Button>}
      <Button type="button" variant="ghost" className="min-h-11" onClick={refresh}>
        <RefreshCw aria-hidden />{t("refresh")}
      </Button>
    </div>
  </CustomerDocument>;
}
