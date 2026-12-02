import Image from "next/image";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { ReceiptText } from "lucide-react";
import { LanguageSwitcher } from "@/components/language-switcher";
import styles from "./auth.module.css";

export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  const [t, locale] = await Promise.all([getTranslations(), getLocale()]);
  const money = new Intl.NumberFormat(locale, {
    style: "currency", currency: "IDR", minimumFractionDigits: 0, maximumFractionDigits: 0,
  });

  return (
    <div className="mx-auto flex min-h-dvh max-w-[96rem] flex-col px-5 sm:px-10 lg:px-14">
      <header className="flex min-h-16 items-center justify-between border-b sm:min-h-20">
        <Link href="/" className="inline-flex items-center gap-2 rounded-sm text-xl font-semibold tracking-tight focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary">
          <Image src="/icons/icon-192x192.png" alt="" width={32} height={32} className="rounded-lg" />
          BillKu
        </Link>
        <LanguageSwitcher />
      </header>
      <main className="grid flex-1 content-center gap-12 py-9 sm:py-12 lg:grid-cols-[1fr_1fr] lg:items-center lg:gap-16 xl:gap-24">
        <div className={`bx-enter mx-auto w-full max-w-[26rem] space-y-7 ${styles.form}`}>
          {children}
        </div>
        <aside className="relative hidden overflow-hidden rounded-2xl bg-[#123e39] px-10 py-14 text-[#f7f7ee] lg:flex lg:min-h-[32rem] lg:flex-col lg:justify-center xl:px-16">
          <p className="bx-enter max-w-[12em] text-balance font-editorial text-5xl leading-[1.08] tracking-tight xl:text-6xl">
            {t("auth.layout.tagline")}
          </p>
          <figure className="bx-enter-late mt-10 w-full max-w-sm rounded-lg bg-[#f6f4ea] p-6 text-[#233a34] shadow-lg sm:p-7">
            <figcaption className="flex items-start justify-between gap-3 border-b border-[#cad1c5] pb-4">
              <span className="space-y-1">
                <span className="block text-sm font-medium text-[#52685f]">{t("auth.layout.sampleInvoice")}</span>
                <span className="block font-mono text-lg font-semibold tracking-tight">INV-001</span>
              </span>
              <ReceiptText aria-hidden="true" className="size-6 text-[#287564]" strokeWidth={1.5} />
            </figcaption>
            <dl className="mt-4 space-y-3 text-sm">
              <div className="flex items-baseline justify-between gap-2">
                <dt>{t("paymentReceipt.total")}</dt><dd className="font-mono tabular-nums">{money.format(1250000)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt>{t("customerInvoice.cash")}</dt><dd className="font-mono tabular-nums">{money.format(500000)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2 border-t border-dashed border-[#a4b7ac] pt-3">
                <dt className="font-semibold">{t("customerInvoice.due")}</dt>
                <dd className="font-mono text-lg font-semibold tabular-nums text-[#145849]">{money.format(750000)}</dd>
              </div>
            </dl>
          </figure>
        </aside>
      </main>
      <footer className="border-t py-4 text-xs text-muted-foreground">
        © {new Date().getFullYear()} BillKu
      </footer>
    </div>
  );
}
