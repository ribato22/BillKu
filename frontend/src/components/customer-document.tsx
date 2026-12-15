import type { ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { formatMoney, type MinorAmount } from "@/lib/money";

interface DocumentProps {
  children: ReactNode;
  receipt?: boolean;
  actions?: ReactNode;
}

export function CustomerDocument({ children, receipt = false, actions }: DocumentProps) {
  return <main className="bk-desk min-h-screen px-3 py-2 text-foreground sm:px-6 sm:py-6 print:min-h-0 print:bg-white print:p-0">
    <div className={receipt ? "mx-auto max-w-md" : "mx-auto max-w-3xl print:max-w-none"}>
      <Link href="/" aria-label="BillKu" className="bx-enter mb-2 inline-flex min-h-11 items-center gap-2 rounded-md text-lg font-bold tracking-tight focus-visible:outline-2 focus-visible:outline-primary sm:mb-4 print:hidden">
        <Image src="/icons/icon-192x192.png" className="rounded-md" alt="" width={30} height={30} />
        BillKu
      </Link>
      <article className={`bk-paper space-y-5 [overflow-wrap:anywhere] sm:space-y-6 print:space-y-4 print:rounded-none print:border-0 print:bg-white print:p-0 print:text-black print:shadow-none print:[&_li]:break-inside-avoid print:[&_tr]:break-inside-avoid ${receipt
        ? "bk-tear px-5 py-8 sm:px-8 sm:py-10"
        : "p-4 sm:px-10 sm:py-8"}`}>
        {children}
      </article>
      {actions && <div className="mt-4 flex flex-wrap justify-center gap-2 pb-5 print:hidden">{actions}</div>}
    </div>
  </main>;
}

export function DocumentHeader({ business, children, status }: {
  business: string;
  children: ReactNode;
  status?: ReactNode;
}) {
  return <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b pb-4 sm:pb-5 print:break-inside-avoid">
    <div className="min-w-0 grow basis-28 space-y-1">
      <p className="text-lg font-bold leading-tight tracking-tight sm:text-xl">{business}</p>
      {status}
    </div>
    <div className="ms-auto max-w-full text-end">{children}</div>
  </header>;
}

interface InvoiceLines {
  currencyCode: string;
  currencyMinorUnit: number;
  items: { description: string; qty: number | string; unitPrice: MinorAmount; total: MinorAmount }[];
}

export function InvoiceItems({ invoice }: { invoice: InvoiceLines }) {
  const t = useTranslations("payLink");
  const money = (value: MinorAmount) => formatMoney(value, invoice.currencyCode, invoice.currencyMinorUnit);
  return <div className="@container overflow-x-auto border-y print:overflow-visible">
    <table className="w-full text-right text-sm tabular-nums">
      <thead className="border-b text-muted-foreground">
        <tr>
          <th scope="col" className="py-2 pr-2 text-left font-medium">{t("itemCol")}</th>
          <th scope="col" className="hidden font-medium @md:table-cell print:table-cell">{t("qtyCol")}</th>
          <th scope="col" className="hidden pl-3 font-medium @md:table-cell print:table-cell">{t("priceCol")}</th>
          <th scope="col" className="pl-3 font-medium">{t("totalCol")}</th>
        </tr>
      </thead>
      <tbody className="divide-y">
        {invoice.items.map((item, index) => <tr key={index} className="align-top print:break-inside-avoid">
          <td className="py-3 pr-3 text-left">
            <span>{item.description}</span>
            <span className="mt-1 block text-xs text-muted-foreground @md:hidden print:hidden">{item.qty} × {money(item.unitPrice)}</span>
          </td>
          <td className="hidden pt-3 @md:table-cell print:table-cell">{item.qty}</td>
          <td className="hidden pt-3 pl-3 @md:table-cell print:table-cell">{money(item.unitPrice)}</td>
          <td className="pt-3 pl-3 font-semibold">{money(item.total)}</td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}
