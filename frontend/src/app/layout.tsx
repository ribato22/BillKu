import type { Metadata, Viewport } from "next";
import { editorial, dmSans } from "@/lib/brand-fonts";
import "./globals.css";
import { Toaster } from "@/components/ui/sonner";
import { AuthProvider } from "@/components/auth-provider";
import { SyncWrapper } from "@/components/sync-wrapper";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { ThemeProvider } from "next-themes";

export const metadata: Metadata = {
  title: "BillKu - Kelola piutang, lancarkan bisnis",
  description:
    "Aplikasi billing & invoice untuk UMKM Indonesia. Kelola faktur, lacak piutang, kirim reminder pembayaran dengan mudah.",
  keywords: [
    "billing",
    "invoice",
    "piutang",
    "UMKM",
    "faktur",
    "pembayaran",
    "Indonesia",
  ],
  authors: [{ name: "BillKu" }],
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "BillKu",
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#04645b" },
    { media: "(prefers-color-scheme: dark)", color: "#152b29" },
  ],
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const locale = await getLocale();
  const messages = await getMessages();

  return (
    <html lang={locale} suppressHydrationWarning>
      <body
        className={`${editorial.variable} ${dmSans.variable} font-sans antialiased`}
      >
        <ThemeProvider attribute="class" storageKey="billku-theme" defaultTheme="light" enableSystem={false}>
          <NextIntlClientProvider messages={messages}>
            <AuthProvider>
              <SyncWrapper>
                {children}
              </SyncWrapper>
            </AuthProvider>
          </NextIntlClientProvider>
          <Toaster richColors position="top-right" />
        </ThemeProvider>
      </body>
    </html>
  );
}
