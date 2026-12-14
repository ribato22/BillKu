"use client";

import { use, useRef, useState } from "react";
import { PublicDocumentStatus, usePublicDocument } from "@/components/public-document-status";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowRight, Check, CheckCircle2, Clock3, Copy, Landmark, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { CustomerDocument } from "@/components/customer-document";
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

  return <section aria-labelledby="bank-transfer" className="space-y-2 rounded-lg border bg-muted/30 p-4 print:bg-white">
    <h2 id="bank-transfer" className="flex items-center gap-2 font-semibold"><Landmark aria-hidden="true" size={17} className="text-primary print:text-black" />{t("transfer")}</h2>
    <p className="break-words text-sm">{transfer.bankName}
      {transfer.accountName && <> · {t("recipient")} {transfer.accountName}</>}</p>
    <label htmlFor="account-number" className="block text-sm text-muted-foreground">{t("accountNumber")}</label>
    <div className="flex flex-wrap gap-2">
      <Input id="account-number" ref={numberInput} value={transfer.accountNumber} readOnly
        onFocus={event => event.currentTarget.select()} className="h-11 w-full max-w-xs bg-card font-medium tabular-nums sm:w-56 print:hidden" />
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
  const ledger = useTranslations("billingLedger");
  const locale = useLocale();
  const { data: invoice, state, refresh: reload } = usePublicDocument<CustomerInvoice>(
    API_BASE_URL + "/invoices/public/" + encodeURIComponent(publicId),
  );

  if (!invoice) return <PublicDocumentStatus state={state} retry={reload}
    missing={t("missing")} missingHint={t("missingHint")} />;

  const money = (value: MinorAmount) => formatMoney(value, invoice.currencyCode, invoice.currencyMinorUnit);
  const date = (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(new Date(value));
  const pending = invoice.pendingPosting === true;
  const review = !pending && invoice.status === "paid" && BigInt(invoice.remaining) > BigInt(0);
  const amounts: [string, MinorAmount][] = [[p("subtotal"), invoice.subtotal]];
  if (BigInt(invoice.discountAmount) > BigInt(0)) amounts.push([t("discount"), "-" + invoice.discountAmount]);
  if (BigInt(invoice.taxAmount) > BigInt(0)) amounts.push([t("tax"), invoice.taxAmount]);
  amounts.push([p("total"), invoice.total]);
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

  return <CustomerDocument>
      <header className="space-y-2 border-b pb-5">
        <p className="bx-enter-late break-words text-sm font-semibold text-muted-foreground">{invoice.business.name}</p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="min-w-0 [overflow-wrap:anywhere] text-2xl font-semibold tracking-tight sm:text-3xl">{invoice.invoiceNumber}</h1>
          <Badge variant="secondary" className="gap-1.5 px-2.5 py-1 print:border-current print:bg-transparent">
            {invoice.status === "paid" ? <CheckCircle2 aria-hidden="true" /> : <Clock3 aria-hidden="true" />}
            {pending ? gateway("label") : invoice.status === "sent" ? ledger("issued") : statuses(invoice.status === "partial" ? "statusPartial" : "statusPaid")}
          </Badge>
        </div>
      </header>
      <section aria-label={t("amounts")} className="space-y-4">
        {pending && <p role="status" className="rounded-lg border bg-muted p-3 text-sm font-medium">{gateway("customer")}</p>}
        <dl className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
          {!review && !pending && <div className="min-w-0">
            <dt className="text-sm font-medium">{t("due")}</dt>
            <dd className="break-words text-3xl font-semibold tracking-tight text-primary tabular-nums print:text-black">{money(invoice.remaining)}</dd>
          </div>}
          <div><dt className="text-sm text-muted-foreground">{p("dueDate")}</dt><dd className="font-medium">{date(invoice.dueDate)}</dd></div>
        </dl>
        {review && <p>{t("review")}</p>}
        <div className="flex flex-wrap gap-2 print:hidden">
          {!pending && invoice.paymentLinkId && <Button asChild className="min-h-11">
            <Link href={"/pay/" + encodeURIComponent(invoice.paymentLinkId)}
              onNavigate={() => { if (invoice.paymentLinkId) rememberCheckoutInvoice(invoice.paymentLinkId, publicId); }}>
              {t("checkout")}<ArrowRight aria-hidden="true" />
            </Link>
          </Button>}
          <Button variant="outline" className="min-h-11" onClick={reload}><RefreshCw aria-hidden="true" />{t("refresh")}</Button>
        </div>
        {!pending && invoice.bankTransfer && <BankTransferDetails transfer={invoice.bankTransfer} primary={!invoice.paymentLinkId} />}
        <dl className="space-y-2 border-y py-4 text-sm">
          {amounts.map(([label, value]) => <div key={label} className="flex flex-wrap justify-between gap-x-3">
            <dt>{label}</dt><dd className="break-words text-right tabular-nums">{money(value)}</dd>
          </div>)}
        </dl>
      </section>
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div><dt className="text-muted-foreground">{p("billTo")}</dt><dd className="break-words">{invoice.customer.name}</dd></div>
        <div><dt className="text-muted-foreground">{t("issued")}</dt><dd>{date(invoice.issueDate)}</dd></div>
      </dl>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-muted-foreground"><tr className="border-b text-left">
            <th scope="col" className="py-2 pr-2 font-medium">{p("itemCol")}</th>
            <th scope="col" className="hidden font-medium sm:table-cell print:table-cell">{p("qtyCol")}</th>
            <th scope="col" className="hidden text-right font-medium sm:table-cell print:table-cell">{p("priceCol")}</th>
            <th scope="col" className="text-right font-medium">{p("totalCol")}</th>
          </tr></thead>
          <tbody className="divide-y">{invoice.items.map((item, i) => <tr key={i}>
            <td className="py-3 pr-3 align-top"><span className="[overflow-wrap:anywhere]">{item.description}</span>
              <span className="mt-1 block text-xs text-muted-foreground tabular-nums sm:hidden print:hidden">{item.qty} × {money(item.unitPrice)}</span>
            </td>
            <td className="hidden align-top pt-3 tabular-nums sm:table-cell print:table-cell">{item.qty}</td>
            <td className="hidden pt-3 text-right align-top whitespace-nowrap tabular-nums sm:table-cell print:table-cell">{money(item.unitPrice)}</td>
            <td className="pt-3 pl-2 text-right align-top font-medium whitespace-nowrap tabular-nums">{money(item.total)}</td>
          </tr>)}</tbody>
        </table>
      </div>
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
            <dl className="space-y-1 pt-1">
              <div className="flex flex-wrap justify-between gap-x-3">
                <dt>{returns("credit")}</dt><dd className="break-words tabular-nums">{money(row.creditAmount)}</dd>
              </div>
              <div className="flex flex-wrap justify-between gap-x-3">
                <dt>{returns("refund")}</dt><dd className="break-words tabular-nums">{money(row.refundAmount)}</dd>
              </div>
            </dl>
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
