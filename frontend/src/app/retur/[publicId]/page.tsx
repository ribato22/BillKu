"use client";

import { use } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowUpRight, Printer, RefreshCw } from "lucide-react";
import { CustomerDocument, DocumentHeader } from "@/components/customer-document";
import { PublicDocumentStatus, useVerifiedDocument } from "@/components/public-document-status";
import { Button } from "@/components/ui/button";
import { API_BASE_URL } from "@/lib/auth";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { receiptDate, type ReceiptListItem } from "@/lib/receipts";

interface ReturnProof {
  freeInvoice?: boolean;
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
  const { data: proof, state, refresh, checking, changed, verify } = useVerifiedDocument<ReturnProof>(
    API_BASE_URL + "/returns/public/" + encodeURIComponent(publicId),
  );
  if (!proof) return <PublicDocumentStatus state={state} retry={refresh}
    missing={t("missing")} missingHint={t("missingHint")} />;

  const money = (value: MinorAmount) => formatMoney(value, proof.currencyCode, proof.currencyMinorUnit);
  const quantity = new Intl.NumberFormat(locale, { maximumFractionDigits: 20 });
  const historical = proof.status === "corrected" || proof.status === "cancelled";
  const title = proof.status === "corrected" ? "correctedTitle" : proof.status === "cancelled" ? "cancelledTitle" : "title";
  return <CustomerDocument>
    <DocumentHeader business={proof.businessName}>
      <h1 className="bk-title">{t(title)}</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {t("number")} <span className="bk-code text-foreground">{proof.returnNumber}</span>
      </p>
    </DocumentHeader>
    {historical && <aside role="status" className="space-y-1 border-y border-dashed bg-muted p-4 text-sm print:break-inside-avoid print:border-black print:bg-white">
      {proof.reversedAt && <p className="font-medium">
        {t(proof.status === "corrected" ? "correctedOn" : "cancelledOn", { date: receiptDate(proof.reversedAt, locale) })}
      </p>}
      <p>{t(proof.freeInvoice ? "goodsArchive" : "historical")}</p>
      {proof.status === "corrected" && proof.replacementNumber &&
        <p className="[overflow-wrap:anywhere] font-medium">{t("replacement", { number: proof.replacementNumber })}</p>}
    </aside>}
    {proof.freeInvoice ? <div className="space-y-1 rounded-md bg-secondary p-4 text-secondary-foreground print:break-inside-avoid print:border print:bg-white print:text-black">
      <p className="font-semibold">{t("freeInvoice", { amount: money(0) })}</p>
      <p className="text-sm">{t("goodsOnly")}</p>
    </div> : <dl className="space-y-3 text-sm print:break-inside-avoid">
      <div className={historical ? undefined : "bk-weave mb-5 rounded-md bg-secondary p-4 text-secondary-foreground sm:px-6 sm:py-5 print:border print:bg-white print:text-black"}>
        <dt className="font-medium">{t(historical ? "originalTotal" : "total")}</dt>
        <dd className={`bk-amount mt-1 font-bold tracking-tight ${historical ? "text-xl" : "text-3xl sm:text-4xl"}`}>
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
      <div className="bk-total flex flex-wrap justify-between gap-x-3 pt-3">
        <dt>{t(historical ? "originalRemaining" : "remainingAfter")}</dt><dd className="break-words tabular-nums">{money(proof.remainingAfter)}</dd>
      </div>
    </dl>}
    <dl className="grid gap-4 border-y border-dashed py-4 text-sm min-[380px]:grid-cols-2 print:break-inside-avoid">
      <div><dt className="text-muted-foreground">{receipt("invoice")}</dt>
        <dd className="bk-code mt-0.5">{proof.invoiceNumber}</dd></div>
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
          {!proof.freeInvoice && <span className="break-words font-medium tabular-nums">{money(item.amount)}</span>}
        </li>)}
      </ul>
    </section>
    {changed && <p role="status" className="text-sm font-medium print:hidden">{t("reviewChange")}</p>}
    <div className="flex flex-wrap gap-2 border-t pt-5 print:hidden">
      <Button type="button" className="min-h-11" disabled={checking} aria-busy={checking} onClick={async () => {
        const signal = await verify();
        if (signal && !signal.aborted) window.print();
      }}>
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
