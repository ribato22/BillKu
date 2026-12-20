"use client";

import { use, useEffect, useRef, useState } from "react";
import { PublicDocumentStatus, usePublicDocument } from "@/components/public-document-status";
import { PublicPdfButton } from "@/components/public-pdf-button";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowRight, Check, CheckCircle2, Clock3, Copy, Landmark, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CustomerDocument, DocumentHeader, InvoiceItems } from "@/components/customer-document";
import { API_BASE_URL } from "@/lib/auth";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { rememberCheckoutInvoice } from "@/lib/checkout-origin";
import { receiptDate, receiptPath, type ReceiptListItem } from "@/lib/receipts";

interface CustomerInvoice {
  invoiceNumber: string; issueDate: string; dueDate: string; status: "sent" | "partial" | "paid";
  notes: string | null; currencyCode: string; currencyMinorUnit: number;
  subtotal: MinorAmount; discountAmount: MinorAmount; taxAmount: MinorAmount; total: MinorAmount;
  totalPaid: MinorAmount; totalCredited: MinorAmount; remaining: MinorAmount;
  customer: { name: string }; business: { name: string; address: string | null };
  bankTransfer: { bankName: string; accountNumber: string; accountName: string | null } | null;
  items: { description: string; qty: number; unitPrice: MinorAmount; total: MinorAmount }[];
  paymentLinkId: string | null;
  pendingPosting?: boolean;
  receipts?: ReceiptListItem[];
  salesReturns?: {
    publicId: string | null; returnNumber: string; createdAt: string;
    total: MinorAmount; creditAmount: MinorAmount; refundAmount: MinorAmount;
  }[];
}

export default function CustomerInvoicePage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = use(params);
  return <PublicInvoice key={publicId} publicId={publicId} />;
}

function BankTransferDetails({ transfer, primary }: { transfer: NonNullable<CustomerInvoice["bankTransfer"]>; primary: boolean }) {
  const t = useTranslations("customerInvoice");
  const numberInput = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState<"accountCopied" | "copyAccountManually" | null>(null);

  async function copyNumber() {
    try {
      await navigator.clipboard.writeText(transfer.accountNumber);
      setNotice("accountCopied");
    } catch {
      numberInput.current?.focus();
      numberInput.current?.select();
      setNotice("copyAccountManually");
    }
  }

  return <section aria-labelledby="bank-transfer" className="space-y-2 border-b border-dashed pb-4 print:break-inside-avoid">
    <h2 id="bank-transfer" className="flex items-center gap-2 font-semibold"><Landmark aria-hidden="true" size={17} className="text-primary print:text-black" />{t("transfer")}</h2>
    <p className="break-words text-sm">{transfer.bankName}
      {transfer.accountName && <> · {t("recipient")} {transfer.accountName}</>}</p>
    <label htmlFor="account-number" className="block text-sm text-muted-foreground">{t("accountNumber")}</label>
    <div className="flex flex-wrap gap-2">
      <Input id="account-number" ref={numberInput} value={transfer.accountNumber} readOnly
        onFocus={event => event.currentTarget.select()} className="h-11 min-w-48 max-w-xs flex-1 bg-card font-mono font-medium tabular-nums print:hidden" />
      <span className="hidden font-medium tabular-nums print:inline">{transfer.accountNumber}</span>
      <Button type="button" variant={primary ? "default" : "outline"} className="min-h-11 print:hidden" onClick={copyNumber}>
        {notice === "accountCopied" ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {t("copyAccountNumber")}
      </Button>
    </div>
    <p role="status" className="text-sm text-muted-foreground print:hidden">
      {notice && <span key={notice} className="bx-enter block">{t(notice)}</span>}
    </p>
  </section>;
}

function PublicInvoice({ publicId }: { publicId: string }) {
  const gateway = useTranslations("pendingGateway");
  const t = useTranslations("customerInvoice");
  const receipts = useTranslations("paymentReceipt");
  const returns = useTranslations("publicReturn");
  const p = useTranslations("payLink");
  const statuses = useTranslations("invoices");
  const documents = useTranslations("customerLinks");
  const ledger = useTranslations("billingLedger");
  const locale = useLocale();
  const endpoint = API_BASE_URL + "/invoices/public/" + encodeURIComponent(publicId);
  const { data: invoice, state, refresh: reload } = usePublicDocument<CustomerInvoice>(endpoint);

  useEffect(() => {
    // Returning from a banking app can restore a cached page and make it visible
    // in the same frame. Drop the old payment details before fetching fresh data.
    let frame: number | undefined;
    function resume() {
      if (document.visibilityState !== "visible" || frame !== undefined) return;
      reload();
      frame = requestAnimationFrame(() => { frame = undefined; });
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) resume();
    }
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", restore);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", restore);
    };
  }, [reload]);

  if (!invoice) return <PublicDocumentStatus state={state} retry={reload}
    missing={t("missing")} missingHint={t("missingHint")} />;

  const money = (value: MinorAmount) => formatMoney(value, invoice.currencyCode, invoice.currencyMinorUnit);
  const date = (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(new Date(value));
  const pending = invoice.pendingPosting === true;
  const review = !pending && invoice.status === "paid" && BigInt(invoice.remaining) > BigInt(0);
  const settled = !pending && !review && invoice.status === "paid";
  const collectible = !pending && invoice.status !== "paid" && BigInt(invoice.remaining) > BigInt(0);
  const amounts: [string, MinorAmount, boolean?][] = [[p("subtotal"), invoice.subtotal]];
  const discounted = BigInt(invoice.discountAmount) > BigInt(0);
  if (discounted) amounts.push([t("discount"), "-" + invoice.discountAmount],
    [t("afterDiscount"), (BigInt(invoice.subtotal) - BigInt(invoice.discountAmount)).toString()]);
  if (discounted || BigInt(invoice.taxAmount) > BigInt(0)) amounts.push([t("tax"), invoice.taxAmount]);
  amounts.push([p("total"), invoice.total, true]);
  if (!pending) amounts.push([t("cash"), invoice.totalPaid]);
  const proofs = invoice.salesReturns ?? [];
  if (BigInt(invoice.totalCredited) > BigInt(0)) {
    const hasReturnCredit = proofs.some(row => BigInt(row.creditAmount) > BigInt(0));
    amounts.push([hasReturnCredit ? returns("creditIncluded") : t("credit"), invoice.totalCredited]);
  }
  const refunded = proofs.reduce((sum, row) => sum + BigInt(row.refundAmount), BigInt(0));
  if (!pending && refunded > BigInt(0)) {
    amounts.push([returns("refund"), refunded.toString()], [returns("netPaid"), (BigInt(invoice.totalPaid) - refunded).toString()]);
  }

  return <CustomerDocument actions={!pending && !review &&
    <PublicPdfButton endpoint={endpoint} number={invoice.invoiceNumber} refresh={reload} />}>
      <DocumentHeader business={invoice.business.name} status={!review &&
        <p className={`inline-flex items-center gap-1.5 text-sm font-semibold print:text-black ${settled ? "text-primary" : pending || invoice.status === "partial" ? "text-(--partial)" : "text-muted-foreground"}`}>
          {settled ? <CheckCircle2 aria-hidden="true" size={15} /> : <Clock3 aria-hidden="true" size={15} />}
          {pending ? gateway("label") : invoice.status === "sent" ? ledger("issued") : statuses(invoice.status === "partial" ? "statusPartial" : "statusPaid")}
        </p>
      }>
        <p className="bk-title">{documents("invoice")}</p>
        <h1 className="bk-code mt-1 text-sm text-muted-foreground">{invoice.invoiceNumber}</h1>
      </DocumentHeader>
      <dl className="grid grid-cols-2 gap-3 text-sm print:break-inside-avoid">
        <div><dt className="text-muted-foreground">{p("billTo")}</dt><dd className="mt-1 font-semibold">{invoice.customer.name}</dd></div>
        <div className="text-end"><dt className="text-muted-foreground">{t("issued")}</dt><dd className="mt-1 font-semibold">{date(invoice.issueDate)}</dd></div>
      </dl>
      <section aria-label={t("amounts")} className="space-y-4">
        <div className="bk-weave flex flex-wrap items-center justify-between gap-3 rounded-md bg-secondary p-4 text-secondary-foreground sm:px-6 sm:py-5 print:break-inside-avoid print:border print:bg-white print:text-black">
          <div className="min-w-0">
            {pending && <p role="status" className="font-medium">{gateway("customer")}</p>}
            {review && <p>{t("review")}</p>}
            <dl>
              {!review && !pending && <div>
                <dt className="text-sm font-medium">{t("due")}</dt>
                <dd className="bk-amount text-3xl font-bold tracking-tight sm:text-4xl">{money(invoice.remaining)}</dd>
              </div>}
              <div className="mt-1 flex flex-wrap gap-x-1 text-sm"><dt>{p("dueDate")}</dt><dd className="font-medium">{date(invoice.dueDate)}</dd></div>
            </dl>
          </div>
          <div className="flex w-full flex-wrap gap-2 sm:w-auto print:hidden">
            {collectible && invoice.paymentLinkId && <Button asChild className="min-h-11 flex-auto max-sm:px-2">
              <Link href={"/pay/" + encodeURIComponent(invoice.paymentLinkId)}
                onNavigate={() => { if (invoice.paymentLinkId) rememberCheckoutInvoice(invoice.paymentLinkId, publicId); }}>
                {t("checkout")}<ArrowRight aria-hidden="true" />
              </Link>
            </Button>}
            <Button variant="outline" title={t("refresh")} className="min-h-11 min-w-11 bg-card px-2 text-foreground" onClick={reload}>
              <RefreshCw aria-hidden="true" /><span className={collectible && invoice.paymentLinkId ? "sr-only" : ""}>{t("refresh")}</span>
            </Button>
          </div>
        </div>
        {collectible && invoice.bankTransfer && <BankTransferDetails transfer={invoice.bankTransfer} primary={!invoice.paymentLinkId} />}
        <dl className="ms-auto space-y-2 text-sm sm:max-w-sm print:break-inside-avoid">
          {amounts.map(([label, value, isTotal]) => <div key={label} className={`flex flex-wrap justify-between gap-x-3 ${isTotal ? "bk-total pt-2" : ""}`}>
            <dt>{label}</dt><dd className="bk-amount ms-auto text-right">{money(value)}</dd>
          </div>)}
        </dl>
      </section>
      <InvoiceItems invoice={invoice} />
      {!!invoice.receipts?.length && <section aria-labelledby="invoice-receipts">
        <h2 id="invoice-receipts" className="font-semibold">{receipts("list")}</h2>
        <ul className="mt-2 divide-y border-y">
          {invoice.receipts.map(receipt => <li key={receipt.publicId}>
            <Link href={receiptPath(receipt.publicId)} prefetch={false}
              className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 rounded-sm py-3 text-sm hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-primary">
              <span className="min-w-0"><span className="sr-only">{receipts("open")} </span>
                <span className="break-all font-medium text-primary underline underline-offset-4">{receipt.receiptNumber}</span>
                <span className="mt-0.5 block text-muted-foreground">{receiptDate(receipt.date, locale)}</span>
              </span>
              <span className="font-medium tabular-nums">{money(receipt.amount)}</span>
            </Link>
          </li>)}
        </ul>
      </section>}
      {!!proofs.length && <section aria-labelledby="invoice-returns">
        <h2 id="invoice-returns" className="font-semibold">{returns("list")}</h2>
        <ul className="mt-2 divide-y border-y text-sm">
          {proofs.map(row => <li key={row.returnNumber} className="space-y-1 py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              {row.publicId ? <Link href={"/retur/" + encodeURIComponent(row.publicId)} prefetch={false}
                className="inline-flex min-h-11 min-w-0 items-center break-all font-medium text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-primary">
                <span className="sr-only">{returns("open")} </span>{row.returnNumber}
              </Link> : <span className="break-all font-medium">{row.returnNumber}</span>}
              <span className="break-words font-semibold tabular-nums">{money(row.total)}</span>
            </div>
            <p className="text-muted-foreground">{receiptDate(row.createdAt, locale)}</p>
            {BigInt(invoice.total) === BigInt(0) ? <p>{returns("goodsOnly")}</p> : <dl className="space-y-1 pt-1">
              <div className="flex flex-wrap justify-between gap-x-3">
                <dt>{returns("credit")}</dt><dd className="break-words tabular-nums">{money(row.creditAmount)}</dd>
              </div>
              <div className="flex flex-wrap justify-between gap-x-3">
                <dt>{returns("refund")}</dt><dd className="break-words tabular-nums">{money(row.refundAmount)}</dd>
              </div>
            </dl>}
          </li>)}
        </ul>
      </section>}
      {invoice.notes && <section><h2 className="font-medium">{t("notes")}</h2><p className="whitespace-pre-line">{invoice.notes}</p></section>}
      {invoice.business.address && <footer className="space-y-1 border-t pt-4 text-sm">
        <p className="break-words font-medium">{invoice.business.name}</p>
        <p className="whitespace-pre-line break-words text-muted-foreground">{invoice.business.address}</p>
      </footer>}
  </CustomerDocument>;
}
