import Head from "next/head";
import { Globe } from "lucide-react";
import { NextIntlClientProvider } from "next-intl";
import { LandingPage } from "@/components/landing-page";
import { Button } from "@/components/ui/button";

export type SiteLocale = "id" | "en";

export async function homeProps(locale: SiteLocale) {
  const { landing } = (await import(`../messages/${locale}.json`)).default;
  return { props: { locale, messages: { landing } } };
}

type HomeProps = Awaited<ReturnType<typeof homeProps>>["props"];

export function Home({ locale, messages }: HomeProps) {
  const english = locale === "en";
  const languageControl = (
    <Button variant="ghost" size="sm" className="min-h-10 px-2" asChild>
      <a href={english ? "/" : "/en/"} hrefLang={english ? "id" : "en"}
        aria-label={english ? "Read in Indonesian" : "Baca dalam bahasa Inggris"}>
        <Globe size={16} aria-hidden />{english ? "ID" : "EN"}
      </a>
    </Button>
  );
  return (
    <>
      <Head>
        <title>{english ? "BillKu · Invoices and installments for small businesses" : "BillKu · Faktur dan cicilan untuk UMKM"}</title>
        <meta name="description" content={messages.landing.hero.subtitle} />
        <link rel="canonical" href={english ? "https://billku.id/en/" : "https://billku.id/"} />
        <link rel="alternate" hrefLang="id" href="https://billku.id/" />
        <link rel="alternate" hrefLang="en" href="https://billku.id/en/" />
      </Head>
      <NextIntlClientProvider locale={locale} messages={messages} timeZone="Asia/Jakarta">
        <LandingPage publicSite homeHref={english ? "/en/" : "/"} languageControl={languageControl} />
      </NextIntlClientProvider>
    </>
  );
}
