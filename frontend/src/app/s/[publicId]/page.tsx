"use client";

import { use, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { API_BASE_URL } from "@/lib/auth";
import { formatMinor } from "@/lib/money";

type MinorAmount = number | string;
interface OpenInvoice {
  publicId: string;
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
  invoices: OpenInvoice[];
}
interface Statement {
  businessName: string;
  customerName: string;
  groups: CurrencyGroup[];
}

function InvoiceGroup({ group }: { group: CurrencyGroup }) {
  const t = useTranslations("customerStatement");
  const locale = useLocale();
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
    <ul className="divide-y">
      {group.invoices.map(invoice => <li key={invoice.publicId} className="space-y-3 px-4 py-4 sm:px-6">
        <div className="space-y-1">
          <h3><Link href={"/i/" + encodeURIComponent(invoice.publicId)} prefetch={false}
            className="break-all font-semibold text-primary underline underline-offset-4">{invoice.invoiceNumber}</Link></h3>
          <p className="text-sm text-muted-foreground">{t("dueDate", { date: dates.format(new Date(invoice.dueDate)) })}</p>
        </div>
        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div><dt className="text-muted-foreground">{t("total")}</dt><dd className="break-all tabular-nums">{money(invoice.total)}</dd></div>
          <div><dt className="text-muted-foreground">{t("paid")}</dt><dd className="break-all tabular-nums">{money(invoice.totalPaid)}</dd></div>
          <div><dt className="text-muted-foreground">{t("credit")}</dt><dd className="break-all tabular-nums">{money(invoice.totalCredited)}</dd></div>
          <div><dt className="text-muted-foreground">{t("remaining")}</dt><dd className="break-all font-semibold tabular-nums">{money(invoice.remaining)}</dd></div>
        </dl>
      </li>)}
    </ul>
  </section>;
}

export default function StatementPage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = use(params);
  return <CustomerStatement key={publicId} publicId={publicId} />;
}

function CustomerStatement({ publicId }: { publicId: string }) {
  const t = useTranslations("customerStatement");
  const common = useTranslations("common");
  const [statement, setStatement] = useState<Statement | null>(null);
  const [error, setError] = useState<"missing" | "failed" | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    setStatement(null);
    setError(null);
    setRevision(value => value + 1);
  }, []);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(API_BASE_URL + "/statements/public/" + encodeURIComponent(publicId), {
          credentials: "omit", cache: "no-store", signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.status === 404) { setError("missing"); return; }
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        if (!controller.signal.aborted) setStatement(data);
      } catch {
        if (!controller.signal.aborted) setError("failed");
      }
    }
    void load();
    return () => controller.abort();
  }, [publicId, revision]);

  if (error) return <main className="mx-auto max-w-md space-y-3 px-5 py-16">
    <h1 className="text-2xl font-semibold">{t(error)}</h1>
    {error === "missing" ? <p>{t("missingHint")}</p> : <Button onClick={refresh}>{common("tryAgain")}</Button>}
  </main>;
  if (!statement) return <main role="status" className="p-6 text-center">{common("loading")}</main>;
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
