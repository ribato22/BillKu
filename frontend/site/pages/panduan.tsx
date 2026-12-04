import Head from "next/head";
import Image from "next/image";
import Link from "next/link";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { pilotOrigin } from "@/components/landing-page";
import { loadGuide } from "../guide";

export const getStaticProps = async () => ({ props: await loadGuide() });

export default function Guide({ title, sections, html }: Awaited<ReturnType<typeof loadGuide>>) {
  return (
    <div className="min-h-screen bg-background">
      <Head>
        <title>{title} · BillKu</title>
        <meta name="description" content="Pasang BillKu dengan Docker Compose, terbitkan faktur pertama, dan uji pemulihan cadangan data usaha." />
        <link rel="canonical" href="https://billku.id/panduan/" />
      </Head>
      <header className="border-b">
        <div className="mx-auto flex min-h-16 max-w-6xl items-center justify-between px-5 lg:px-10">
          <Link href="/" className="inline-flex items-center gap-2 text-xl font-bold">
            <Image src="/icons/icon-192x192.png" alt="" width={32} height={32} />BillKu
          </Link>
          <a className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-primary hover:underline" href={pilotOrigin + "/login"}>Masuk ke BillKu online <ArrowUpRight size={16} aria-hidden /></a>
        </div>
      </header>
      <main className="mx-auto grid max-w-6xl gap-7 px-5 py-7 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-10 md:py-12 lg:px-10">
        <aside className="min-w-0">
          <Link className="inline-flex min-h-10 items-center gap-2 text-sm font-medium text-primary hover:underline" href="/"><ArrowLeft size={16} aria-hidden /> Beranda</Link>
          <details className="mt-3 rounded-md border bg-card p-3 text-sm md:hidden">
            <summary className="cursor-pointer font-semibold">Isi panduan</summary>
            <Contents sections={sections} />
          </details>
          <div className="sticky top-8 mt-7 hidden border-t pt-5 text-sm md:block">
            <p className="font-semibold">Isi panduan</p>
            <Contents sections={sections} />
          </div>
        </aside>
        <article className="install-guide min-w-0 max-w-prose" dangerouslySetInnerHTML={{ __html: html }} />
      </main>
    </div>
  );
}

function Contents({ sections }: { sections: { id: string; title: string }[] }) {
  return <nav aria-label="Isi panduan" className="mt-2 grid">
    {sections.map(section => <a className="rounded-sm py-2 text-muted-foreground hover:text-primary hover:underline"
      key={section.id} href={"#" + section.id}>{section.title}</a>)}
  </nav>;
}
