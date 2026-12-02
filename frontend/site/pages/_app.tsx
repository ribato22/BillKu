import Head from "next/head";
import type { AppProps } from "next/app";
import { dmSans, editorial } from "@/lib/brand-fonts";
import "../site.css";

export default function PublicSite({ Component, pageProps }: AppProps) {
  return (
    <div className={`${dmSans.variable} ${editorial.variable} font-sans antialiased`}>
      <Head><link rel="icon" type="image/png" href="/favicon-32.png" /></Head>
      <Component {...pageProps} />
    </div>
  );
}
