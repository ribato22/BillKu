"use client";

import { use, useEffect } from "react";
import { PublicDocumentStatus, usePublicDocument } from "@/components/public-document-status";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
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
  return <section aria-label={group.currencyCode} className="overflow-hidden rounded-lg border bg-card text-card-foreground">
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2 border-b bg-muted/40 px-4 py-4 sm:px-6">
      <h2 className="text-lg font-semibold">{group.currencyCode}</h2>
      <dl className="text-end"><dt className="text-sm text-muted-foreground">{t("outstanding")}</dt>
        <dd className="break-all text-xl font-semibold tabular-nums">{money(group.remaining)}</dd></dl>
    </header>
    {group.available !== undefined && BigInt(group.available) > BigInt(0) && <div className="space-y-1 border-b px-4 py-4 sm:px-6">
      <dl className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <dt className="text-sm font-medium">{english ? "Available credit" : "Saldo tersedia"}</dt>
        <dd className="break-all text-lg font-semibold tabular-nums text-primary">{money(group.available)}</dd>
      </dl>
      <p className="text-sm text-muted-foreground">{english
        ? "Overpayments are kept separately. Contact the business to apply your credit to an invoice or request a refund."
        : "Kelebihan pembayaran tidak otomatis mengurangi tagihan. Hubungi penjual untuk memakai saldo atau meminta pengembalian dana."}</p>
    </div>}
    {group.invoices.length > 0 && <ul className="divide-y">
      {group.invoices.map(invoice => <li key={invoice.invoiceNumber} className="space-y-3 px-4 py-4 sm:px-6">
        <div className="space-y-1">
          <h3 className="break-all font-semibold">{invoice.publicId
            ? <Link href={"/i/" + encodeURIComponent(invoice.publicId)} prefetch={false}
                className="text-primary underline underline-offset-4">{invoice.invoiceNumber}</Link>
            : invoice.invoiceNumber}</h3>
          {!invoice.pendingPosting && <p className="text-sm text-muted-foreground">{t("dueDate", { date: dates.format(new Date(invoice.dueDate)) })}</p>}
        </div>
        {invoice.pendingPosting ? <div role="status" className="rounded-lg border bg-muted/50 p-3 text-sm">
          <p className="font-semibold">{gateway("label")}</p>
          <p className="mt-1">{gateway("customer")}</p>
        </div> : <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div><dt className="text-muted-foreground">{t("total")}</dt><dd className="break-all tabular-nums">{money(invoice.total)}</dd></div>
          <div><dt className="text-muted-foreground">{t("paid")}</dt><dd className="break-all tabular-nums">{money(invoice.totalPaid)}</dd></div>
          <div><dt className="text-muted-foreground">{t("credit")}</dt><dd className="break-all tabular-nums">{money(invoice.totalCredited)}</dd></div>
          <div><dt className="text-muted-foreground">{t("remaining")}</dt><dd className="break-all font-semibold tabular-nums">{money(invoice.remaining)}</dd></div>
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
  return <main className="min-h-screen bg-muted/30 px-3 py-6 sm:py-12">
    <article className="mx-auto max-w-3xl space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-4 px-1">
        <div className="min-w-0 space-y-1">
          <p className="break-words text-sm font-medium text-muted-foreground">{statement.businessName}</p>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{t("title")}</h1>
          <p className="break-words">{statement.customerName}</p>
        </div>
        <Button type="button" variant="outline" onClick={refresh}>{t("refresh")}</Button>
      </header>
      {statement.groups.length ? statement.groups.map(group =>
        <InvoiceGroup key={group.currencyCode} group={group} />
      ) : <p className="rounded-lg border bg-card p-6">{t("empty")}</p>}
    </article>
  </main>;
}
