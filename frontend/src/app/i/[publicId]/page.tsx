"use client";

import { use, useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { API_BASE_URL } from "@/lib/auth";
import { formatMoney } from "@/lib/money";
import { receiptDate, receiptPath, type ReceiptListItem } from "@/lib/receipts";

interface CustomerInvoice {
  invoiceNumber: string; issueDate: string; dueDate: string; status: "sent" | "partial" | "paid";
  notes: string | null; currencyCode: string; currencyMinorUnit: number;
  subtotal: number; discountAmount: number; taxAmount: number; total: number;
  totalPaid: number; totalCredited: number; remaining: number;
  customer: { name: string }; business: { name: string; address: string | null };
  bankTransfer: { bankName: string; accountNumber: string; accountName: string | null } | null;
  items: { description: string; qty: number; unitPrice: number; total: number }[];
  paymentLinkId: string | null;
  receipts?: ReceiptListItem[];
}

export default function CustomerInvoicePage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = use(params);
  return <PublicInvoice key={publicId} publicId={publicId} />;
}

function PublicInvoice({ publicId }: { publicId: string }) {
  const t = useTranslations("customerInvoice");
  const receipts = useTranslations("paymentReceipt");
  const p = useTranslations("payLink");
  const statuses = useTranslations("invoices");
  const common = useTranslations("common");
  const locale = useLocale();
  const [invoice, setInvoice] = useState<CustomerInvoice | null>(null);
  const [error, setError] = useState<"missing" | "failed" | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(API_BASE_URL + "/invoices/public/" + encodeURIComponent(publicId), {
          signal: controller.signal, cache: "no-store", credentials: "omit",
        });
        if (response.status === 404) { if (!controller.signal.aborted) setError("missing"); return; }
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        if (!controller.signal.aborted) setInvoice(data);
      } catch {
        if (!controller.signal.aborted) setError("failed");
      }
    }
    void load();
    return () => controller.abort();
  }, [publicId, version]);

  function reload() { setInvoice(null); setError(null); setVersion(current => current + 1); }

  if (error) return <main className="mx-auto max-w-md space-y-3 px-5 py-16">
    <h1 className="text-2xl font-semibold">{t(error)}</h1>
    <p>{t(error === "missing" ? "missingHint" : "failedHint")}</p>
    {error === "failed" && <Button onClick={reload}>{common("tryAgain")}</Button>}
  </main>;
  if (!invoice) return <main role="status" className="p-6 text-center">{common("loading")}</main>;

  const money = (value: number) => formatMoney(value, invoice.currencyCode, invoice.currencyMinorUnit);
  const date = (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(new Date(value));
  const review = invoice.status === "paid" && invoice.remaining > 0;
  const amounts: [string, number][] = [[p("subtotal"), invoice.subtotal]];
  if (invoice.discountAmount > 0) amounts.push([t("discount"), -invoice.discountAmount]);
  if (invoice.taxAmount > 0) amounts.push([t("tax"), invoice.taxAmount]);
  amounts.push([p("total"), invoice.total], [t("cash"), invoice.totalPaid]);
  if (invoice.totalCredited > 0) amounts.push([t("credit"), invoice.totalCredited]);

  return <main className="min-h-screen bg-muted/40 px-3 py-6 sm:py-12 print:bg-white">
    <article className="mx-auto max-w-3xl space-y-6 rounded-lg border bg-background p-5 sm:p-9">
      <header className="space-y-2 border-b pb-5">
        <p className="font-medium">{invoice.business.name}</p>
        {invoice.business.address && <p className="whitespace-pre-line text-sm text-muted-foreground">{invoice.business.address}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="break-all text-2xl font-bold">{invoice.invoiceNumber}</h1>
          <Badge variant="outline">{statuses({ sent: "statusSent", partial: "statusPartial", paid: "statusPaid" }[invoice.status])}</Badge>
        </div>
      </header>
      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        <div><dt className="text-muted-foreground">{p("billTo")}</dt><dd>{invoice.customer.name}</dd></div>
        <div><dt className="text-muted-foreground">{t("issued")}</dt><dd>{date(invoice.issueDate)}</dd></div>
        <div><dt className="text-muted-foreground">{p("dueDate")}</dt><dd>{date(invoice.dueDate)}</dd></div>
      </dl>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="border-b text-left"><th className="py-2">{p("itemCol")}</th><th>{p("qtyCol")}</th>
            <th className="text-right">{p("priceCol")}</th><th className="text-right">{p("totalCol")}</th></tr></thead>
          <tbody>{invoice.items.map((item, i) => <tr className="border-b" key={i}>
            <td className="py-3 pr-2">{item.description}</td><td>{item.qty}</td>
            <td className="whitespace-nowrap text-right">{money(item.unitPrice)}</td><td className="whitespace-nowrap pl-2 text-right">{money(item.total)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <dl aria-label={t("amounts")} className="ml-auto max-w-sm space-y-2">
        {amounts.map(([label, value]) => <div key={label} className="flex justify-between gap-3"><dt>{label}</dt><dd>{money(value)}</dd></div>)}
        {!review && <div className="flex justify-between gap-3 border-t pt-2 font-bold"><dt>{t("due")}</dt><dd>{money(invoice.remaining)}</dd></div>}
      </dl>
      {review && <p>{t("review")}</p>}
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
      {invoice.notes && <section><h2 className="font-medium">{t("notes")}</h2><p className="whitespace-pre-line">{invoice.notes}</p></section>}
      {invoice.bankTransfer && <section className="space-y-1 rounded border p-4">
        <h2 className="font-medium">{t("transfer")}</h2><p>{invoice.bankTransfer.bankName} · {invoice.bankTransfer.accountNumber}</p>
        {invoice.bankTransfer.accountName && <p>{t("recipient")} · {invoice.bankTransfer.accountName}</p>}
      </section>}
      <div className="flex flex-wrap gap-2 print:hidden">
        {invoice.paymentLinkId && <Button asChild><Link href={"/pay/" + encodeURIComponent(invoice.paymentLinkId)}>{t("checkout")}</Link></Button>}
        <Button variant="outline" onClick={reload}>{t("refresh")}</Button>
      </div>
    </article>
  </main>;
}
