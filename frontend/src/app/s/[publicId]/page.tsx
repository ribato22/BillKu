"use client";

import { use, useEffect } from "react";
import { PublicDocumentStatus, usePublicDocument } from "@/components/public-document-status";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { CustomerDocument, DocumentHeader } from "@/components/customer-document";
import { API_BASE_URL } from "@/lib/auth";
import { formatMinor } from "@/lib/money";

type MinorAmount = number | string;
interface OpenInvoice {
  publicId: string | null;
  pendingPosting?: boolean;
  invoiceNumber: string;
  issueDate: string;
  dueDate: string;
  total: MinorAmount;
  totalPaid: MinorAmount;
  totalCredited: MinorAmount;
  remaining: MinorAmount;
}
interface CurrencyGroup {
  currencyCode: string;
  currencyMinorUnit: number;
  remaining: MinorAmount;
  available?: MinorAmount;
  invoices: OpenInvoice[];
}
interface Statement {
  businessName: string;
  customerName: string;
  groups: CurrencyGroup[];
}

function InvoiceGroup({ group }: { group: CurrencyGroup }) {
  const t = useTranslations("customerStatement");
  const gateway = useTranslations("pendingGateway");
  const locale = useLocale();
  const english = locale.startsWith("en");
  const digits = group.currencyMinorUnit;
  const formatter = new Intl.NumberFormat(locale, {
    style: "currency", currency: group.currencyCode, minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
  const money = (amount: MinorAmount) => formatMinor(amount, digits, formatter);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" });
  return <section aria-label={group.currencyCode}>
    <header className="bk-weave flex flex-wrap items-center justify-between gap-x-6 gap-y-2 rounded-md bg-secondary p-4 text-secondary-foreground sm:px-6 print:break-after-avoid print:border print:bg-white print:text-black">
      <h2 className="bk-code text-lg font-semibold">{group.currencyCode}</h2>
      <dl className="ms-auto min-w-0 text-end"><dt className="text-sm font-medium">{t("outstanding")}</dt>
        <dd className="bk-amount text-2xl font-bold tracking-tight sm:text-3xl">{money(group.remaining)}</dd></dl>
    </header>
    {group.available !== undefined && BigInt(group.available) > BigInt(0) && <div className="space-y-1 border-b border-dashed py-4 print:break-inside-avoid">
      <dl className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <dt className="text-sm font-medium">{english ? "Available credit" : "Saldo tersedia"}</dt>
        <dd className="break-all text-lg font-semibold tabular-nums text-primary">{money(group.available)}</dd>
      </dl>
      <p className="text-sm text-muted-foreground">{english
        ? "Overpayments are kept separately. Contact the business to apply your credit to an invoice or request a refund."
        : "Kelebihan pembayaran tidak otomatis mengurangi tagihan. Hubungi penjual untuk memakai saldo atau meminta pengembalian dana."}</p>
    </div>}
    {group.invoices.length > 0 && <ul className="divide-y">
      {group.invoices.map(invoice => <li key={invoice.invoiceNumber} className="space-y-2 py-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4">
          <h3 className="bk-code font-semibold">{invoice.publicId
            ? <Link href={"/i/" + encodeURIComponent(invoice.publicId)} prefetch={false}
                className="inline-flex min-h-11 items-center text-primary underline underline-offset-4 print:min-h-0 print:text-black print:no-underline">{invoice.invoiceNumber}</Link>
            : invoice.invoiceNumber}</h3>
          {!invoice.pendingPosting && <p className="text-sm text-muted-foreground">{t("dueDate", { date: dates.format(new Date(invoice.dueDate)) })}</p>}
        </div>
        {invoice.pendingPosting ? <div role="status" className="rounded-lg border bg-muted/50 p-3 text-sm">
          <p className="font-semibold">{gateway("label")}</p>
          <p className="mt-1">{gateway("customer")}</p>
        </div> : <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4 [&>div:nth-child(even)]:text-end sm:[&>div:not(:first-child)]:text-end">
          <div><dt className="text-muted-foreground">{t("total")}</dt><dd className="break-all tabular-nums">{money(invoice.total)}</dd></div>
          <div><dt className="text-muted-foreground">{t("paid")}</dt><dd className="break-all tabular-nums">{money(invoice.totalPaid)}</dd></div>
          <div><dt className="text-muted-foreground">{t("credit")}</dt><dd className="break-all tabular-nums">{money(invoice.totalCredited)}</dd></div>
          <div><dt className="text-muted-foreground">{t("remaining")}</dt><dd className="bk-amount font-bold text-primary print:text-black">{money(invoice.remaining)}</dd></div>
        </dl>}
      </li>)}
    </ul>}
  </section>;
}

export default function StatementPage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = use(params);
  return <CustomerStatement key={publicId} publicId={publicId} />;
}

function CustomerStatement({ publicId }: { publicId: string }) {
  const t = useTranslations("customerStatement");
  const { data: statement, state, refresh } = usePublicDocument<Statement>(
    API_BASE_URL + "/statements/public/" + encodeURIComponent(publicId),
  );
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [refresh]);

  if (!statement) return <PublicDocumentStatus state={state} retry={refresh}
    missing={t("missing")} missingHint={t("missingHint")} />;
  return <CustomerDocument>
    <DocumentHeader business={statement.businessName}>
      <h1 className="bk-title">{t("title")}</h1>
    </DocumentHeader>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="font-semibold">{statement.customerName}</p>
      <Button type="button" variant="outline" className="min-h-11 print:hidden" onClick={refresh}>{t("refresh")}</Button>
    </div>
    {statement.groups.length ? statement.groups.map(group =>
      <InvoiceGroup key={group.currencyCode} group={group} />
    ) : <p className="bk-perforation py-5 text-muted-foreground">{t("empty")}</p>}
  </CustomerDocument>;
}
