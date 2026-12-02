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
  const total = 1200000;
  const received = paid ? total : 400000;

  return (
    <figure className="example-desk bx-enter-late relative isolate min-w-0 overflow-hidden rounded-2xl bg-[#123f38] px-4 py-5 text-white sm:px-8 sm:py-7">
      <figcaption className="relative mb-5 flex items-center gap-2 text-sm font-medium text-white/90">
        <FileText size={16} aria-hidden /> {t("caption")}
      </figcaption>
      <div className="example-paper relative mx-auto max-w-md rounded-sm bg-[#fcfaf4] px-5 py-6 text-[#172d28] sm:px-8 sm:py-8">
        <div className="flex items-start justify-between gap-4 border-b border-[#bec7b9] pb-5">
          <div>
            <p className="font-editorial text-4xl italic leading-none">{t("invoice")}</p>
            <p className="mt-2 font-mono text-[11px] tracking-wide text-[#4f6256]">INV-024</p>
          </div>
          <span className="text-right text-sm font-semibold">Studio Sela</span>
        </div>
        <div className="my-5 flex justify-between gap-4 text-sm">
          <span>{t("lineItem")}</span><span className="tabular-nums">{formatMoney(total)}</span>
        </div>
        <div className="flex justify-between gap-4 text-sm">
          <span>{t("received")}</span><span className="tabular-nums">{formatMoney(received)}</span>
        </div>
        <div aria-hidden className="my-4 h-1 overflow-hidden rounded-full bg-[#d8e2d6]">
          <div className="example-progress h-full origin-left rounded-full bg-[#19715a]" style={{ transform: paid ? "scaleX(1)" : "scaleX(0.333333)" }} />
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-2" aria-live="polite" aria-atomic="true">
          <span className="text-sm font-medium">{t("balance")}</span>
          <strong className="text-2xl tracking-tight tabular-nums sm:text-3xl">{formatMoney(total - received)}</strong>
        </div>
      </div>
      <div className="relative mt-6 flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm text-white/90" id="example-status">{t("switchLabel")}</span>
        <div className="flex rounded-lg border border-white/25 p-0.5" role="group" aria-labelledby="example-status">
          {[false, true].map(value => (
            <button key={String(value)} type="button" aria-pressed={paid === value} onClick={() => setPaid(value)}
              className="example-tab inline-flex min-h-10 items-center gap-1 rounded-md px-3 text-sm font-medium text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white aria-pressed:bg-[#e2f0db] aria-pressed:text-[#173a2f]">
              <Check size={14} aria-hidden className={paid === value ? "" : "invisible"} />{t(value ? "paid" : "partial")}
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
      <header className="border-b bg-background">
        <div className="mx-auto flex min-h-16 max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-1 sm:px-8 lg:min-h-20 lg:px-12">
          <Link href={homeHref} className="inline-flex items-center gap-2 rounded-sm text-xl font-bold tracking-tight text-foreground">
            <Image src="/icons/icon-192x192.png" alt="" width={32} height={32} className="rounded-lg" />BillKu
          </Link>
          <nav className="ml-auto flex items-center gap-1 sm:gap-3">
            {languageControl}
            <Button variant="ghost" className={publicSite ? "px-2 sm:px-4" : undefined} asChild><Link href={accountBase + "/login"}>{t(publicSite ? "hero.demoLogin" : "hero.login")}</Link></Button>
            <Button className={publicSite ? "px-2 sm:px-4" : undefined} asChild><Link href={accountBase + "/register"}>{t(publicSite ? "hero.demoSignup" : "hero.cta")}</Link></Button>
          </nav>
        </div>
      </header>
      <main>
        <section aria-labelledby="landing-title" className="mx-auto grid max-w-7xl items-center gap-9 px-5 py-10 sm:px-8 sm:py-14 lg:grid-cols-[1.05fr_1fr] lg:gap-16 lg:px-12 lg:py-20">
          <div className="bx-enter min-w-0">
            <h1 id="landing-title" className="text-balance text-[clamp(2.85rem,6.3vw,5.75rem)] font-semibold leading-[0.97] tracking-[-0.04em]">
              {t("hero.title")} <span className="block font-editorial font-normal italic text-primary">{t("hero.titleHighlight")}</span>
            </h1>
            <p className="mt-5 max-w-lg text-pretty text-base leading-relaxed text-muted-foreground sm:text-lg">{t("hero.subtitle")}</p>
            <div className="mt-8 grid max-w-xl gap-4 border-t pt-5 sm:grid-cols-2 sm:gap-6">
              <div>
                <Button size="lg" className="h-auto min-h-12 w-full whitespace-normal text-center sm:w-auto" asChild>
                  <a href={publicSite ? "/panduan/" : "https://github.com/ribato22/BillKu#quick-start"} aria-describedby="self-host-details">
                    {t("hero.selfHost")} <ArrowUpRight aria-hidden />
                  </a>
                </Button>
                <p id="self-host-details" className="mt-2 text-sm leading-relaxed text-muted-foreground">{t("hero.selfHostDetails")}</p>
              </div>
              <div>
                <Button size="lg" variant="outline" className="h-auto min-h-12 w-full whitespace-normal sm:w-auto" asChild>
                  <a href={publicSite ? pilotOrigin + "/" : pilotOrigin + "/register"} aria-describedby="demo-details">
                    {t("hero.demo")} <ArrowRight aria-hidden />
                  </a>
                </Button>
                <p id="demo-details" className="mt-2 text-sm leading-relaxed text-muted-foreground">{t("hero.demoDetails")}</p>
              </div>
            </div>
          </div>
          <InvoiceExample />
        </section>
        <section aria-labelledby="features-title" className="border-y bg-card">
          <div className="mx-auto max-w-7xl px-5 py-12 sm:px-8 lg:px-12 lg:py-16">
            <h2 id="features-title" className="text-balance text-3xl font-semibold tracking-tight sm:text-4xl">{t("features.title")}</h2>
            <dl className="mt-5 grid gap-x-10 md:grid-cols-2 lg:grid-cols-3">
              {features.map(({ key, Icon }) => (
                <div key={key} className="border-b py-5">
                  <dt className="flex items-center gap-2.5 font-semibold"><Icon size={19} strokeWidth={1.7} className="text-primary" aria-hidden />{t(`features.${key}.title`)}</dt>
                  <dd className="mt-2 text-sm leading-relaxed text-muted-foreground">{t(`features.${key}.desc`)}</dd>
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
