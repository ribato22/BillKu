"use client";

import { useState, type ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ArrowRight, ArrowUpRight, Check, FileText, Layers, ReceiptText, Users, WifiOff, MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatMoney } from "@/lib/money";

function InvoiceExample() {
  const t = useTranslations("landing.example");
  const [paid, setPaid] = useState(false);
  const total = 1_250_000;
  const installment = 500_000;
  const received = paid ? total : installment;
  const payment = paid ? total - installment : installment;

  return (
    <figure className="example-desk mx-auto w-full min-w-0 max-w-xl">
      <figcaption className="sr-only">{t("caption")}</figcaption>
      <div className="example-papers">
        <div className="example-invoice bk-paper">
          <div className="bk-weave flex items-center justify-between gap-2 bg-[#064e46] text-white">
            <span className="flex items-center gap-2 font-semibold">
              <svg viewBox="0 0 32 32" width="28" height="28" fill="#b6edcf" aria-hidden="true">
                {[0, 90, 180, 270].map(angle => (
                  <path key={angle} transform={`rotate(${angle} 16 16)`} d="M15 15C6 15 2 10 2 2c8 0 13 4 13 13Z" />
                ))}
              </svg>
              Studio Sela
            </span>
            <div className="text-right">
              <p className="font-editorial text-4xl leading-none">{t("invoice")}</p>
              <p className="bk-code mt-1 text-xs text-white/85">INV-024</p>
            </div>
          </div>
          <dl className="example-rows text-sm">
            <div><dt>{t("customer")}</dt><dd className="font-semibold">Kedai Sore</dd></div>
            <div><dt>{t("lineItem")}</dt><dd>{formatMoney(total)}</dd></div>
            <div><dt>{t("received")}</dt><dd>{formatMoney(received)}</dd></div>
            <div className="bk-total" aria-live="polite" aria-atomic="true">
              <dt>{t("balance")}</dt><dd className="text-primary">{formatMoney(total - received)}</dd>
            </div>
          </dl>
          <p className="example-signature font-editorial text-primary italic">{t("thanks")}</p>
        </div>
        <div className="example-slip">
          <div className="bk-tear text-center">
            <p className="bk-code text-xs">{t("receipt")} · {paid ? "002" : "001"}</p>
            <p className="bk-perforation mt-2 pt-2 text-xs text-muted-foreground">{t(paid ? "finalPayment" : "firstPayment")}</p>
            <strong data-receipt-amount className="bk-amount block">{formatMoney(payment)}</strong>
            <span key={String(paid)} className="bk-stamp">{t(paid ? "paid" : "stamp")}</span>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
        <span className="text-sm font-medium text-muted-foreground" id="example-status">{t("switchLabel")}</span>
        <div className="flex rounded-md border border-input/75 bg-card p-0.5" role="group" aria-labelledby="example-status">
          {[false, true].map(value => (
            <button key={String(value)} type="button" aria-pressed={paid === value} onClick={() => setPaid(value)}
              className="example-tab inline-flex min-h-11 items-center gap-1.5 rounded-sm px-3 text-sm font-semibold hover:bg-secondary focus-visible:z-10 aria-pressed:bg-primary aria-pressed:text-primary-foreground">
              <Check size={15} aria-hidden className={paid === value ? "" : "invisible"} />{t(value ? "paid" : "partial")}
            </button>
          ))}
        </div>
      </div>
    </figure>
  );
}

const features = [
  { key: "invoice", Icon: FileText }, { key: "receivables", Icon: ReceiptText },
  { key: "reports", Icon: Layers }, { key: "whatsapp", Icon: MessageCircle },
  { key: "offline", Icon: WifiOff }, { key: "team", Icon: Users },
] as const;

export const pilotOrigin = "https://web-production-f92324ef.up.railway.app";

type LandingProps = {
  languageControl: ReactNode;
  homeHref?: string;
  publicSite?: boolean;
};

export function LandingPage({ languageControl, homeHref = "/", publicSite = false }: LandingProps) {
  const t = useTranslations("landing");
  const accountBase = publicSite ? pilotOrigin : "";

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b bg-card">
        <div className="mx-auto flex min-h-16 max-w-7xl flex-wrap items-center justify-between gap-1 px-3 py-1 sm:px-8 lg:min-h-20 lg:px-12">
          <Link href={homeHref} className="inline-flex items-center gap-2 rounded-sm text-xl font-bold tracking-tight text-foreground">
            <Image src="/icons/icon-192x192.png" alt="" width={32} height={32} className="rounded-lg" />BillKu
          </Link>
          <nav className="ml-auto flex items-center gap-1 sm:gap-3">
            {languageControl}
            <Button variant="ghost" className="px-2 sm:px-4" asChild><Link href={accountBase + "/login"}>{t("hero.login")}</Link></Button>
            <Button className="px-2 sm:px-4" asChild><Link href={accountBase + "/register"}>{t("hero.cta")}</Link></Button>
          </nav>
        </div>
      </header>
      <main>
        <section aria-labelledby="landing-title" className="landing-hero">
          <div className="mx-auto grid max-w-7xl items-center gap-9 px-5 py-9 sm:px-8 sm:py-14 lg:grid-cols-[1fr_1.08fr] lg:gap-12 lg:px-12 lg:py-16">
            <div className="mx-auto w-full min-w-0 max-w-xl">
              <h1 id="landing-title" className="font-editorial text-[clamp(3.1rem,12.8vw,5.5rem)] leading-[0.98] tracking-[-0.028em] lg:text-[clamp(4.75rem,7.15vw,6rem)]">
                {t("hero.title")} <span className="block text-primary italic">{t("hero.titleHighlight")}</span>
              </h1>
              <p className="mt-5 max-w-md text-pretty text-base leading-relaxed text-muted-foreground sm:text-lg">{t("hero.subtitle")}</p>
              <div className="mt-7 grid gap-4 sm:grid-cols-[0.93fr_1.07fr] sm:gap-6">
                <div>
                  <Button size="lg" className="h-auto min-h-12 w-full whitespace-normal text-center sm:w-auto" asChild>
                    <Link href={accountBase + "/register"} aria-describedby="account-details">
                      {t(publicSite ? "hero.online" : "hero.registerHere")} <ArrowRight aria-hidden />
                    </Link>
                  </Button>
                  <p id="account-details" className="mt-2 text-sm leading-snug text-muted-foreground">{t(publicSite ? "hero.onlineDetails" : "hero.registerHereDetails")}</p>
                </div>
                <div>
                  <Button size="lg" variant="outline" className="h-auto min-h-12 w-full whitespace-normal sm:w-auto" asChild>
                    <a href={publicSite ? "/panduan/" : "https://github.com/ribato22/BillKu#quick-start"} aria-describedby="self-host-details">
                      {t("hero.selfHost")} <ArrowUpRight aria-hidden />
                    </a>
                  </Button>
                  <p id="self-host-details" className="mt-2 text-sm leading-snug text-muted-foreground">{t("hero.selfHostDetails")}</p>
                </div>
              </div>
            </div>
            <InvoiceExample />
          </div>
        </section>
        <section aria-labelledby="features-title" className="border-y bg-card">
          <div className="mx-auto grid max-w-7xl gap-6 px-5 py-10 sm:px-8 lg:grid-cols-[1fr_2.25fr] lg:gap-14 lg:px-12 lg:py-16">
            <h2 id="features-title" className="text-balance font-editorial text-4xl leading-[1.08] tracking-tight sm:text-5xl">{t("features.title")}</h2>
            <dl className="grid gap-x-9 sm:grid-cols-2">
              {features.map(({ key, Icon }) => (
                <div key={key} className="border-t py-5">
                  <dt className="flex items-center gap-2.5 font-semibold"><Icon size={19} strokeWidth={1.7} className="text-primary" aria-hidden />{t(`features.${key}.title`)}</dt>
                  <dd className="mt-2 text-sm leading-snug text-muted-foreground">{t(`features.${key}.desc`)}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>
      </main>
      <footer className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-5 py-7 text-sm text-muted-foreground sm:px-8 lg:px-12">
        <span>{t("footer.copyright", { year: new Date().getFullYear() })}</span>
        <a href="https://github.com/ribato22/BillKu" className="inline-flex items-center gap-1.5 rounded-sm text-primary underline-offset-4 hover:underline">GitHub <ArrowUpRight size={15} aria-hidden /></a>
      </footer>
    </div>
  );
}
