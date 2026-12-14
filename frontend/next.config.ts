import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const nextConfig: NextConfig = {
  reactCompiler: true,
  // Enable standalone output for Docker deployment
  output: 'standalone',
  // Disable image optimization (optional for dev)
  images: {
    unoptimized: true,
  },
  // Add empty turbopack config to silence warning
  turbopack: {},
  async headers() {
    const headers = [
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
    ];
    return ['/i/:publicId', '/r/:publicId', '/retur/:publicId', '/s/:publicId', '/q/:publicId', '/pay/:linkId', '/accept-invite'].map(source => ({ source, headers }));
  },
  // Proxy API requests to backend (same-origin for cookies)
  async rewrites() {
    const apiUrl = process.env.BACKEND_URL || 'http://localhost:4000';
    return [
      {
        source: '/api/:path*',
        destination: `${apiUrl}/api/:path*`,
      },
    ];
  },
};

export default async function configureNext(phase: string): Promise<NextConfig> {
  if (phase !== PHASE_DEVELOPMENT_SERVER && phase !== PHASE_PRODUCTION_BUILD) {
    return withNextIntl(nextConfig);
  }
  const { default: withPWA } = await import("@ducanh2912/next-pwa");
  return withNextIntl(withPWA({
    dest: "public",
    cacheOnFrontEndNav: true,
    aggressiveFrontEndNavCaching: true,
    reloadOnOnline: true,
    disable: process.env.NODE_ENV === "development",
    extendDefaultRuntimeCaching: true,
    workboxOptions: {
      disableDevLogs: true,
      runtimeCaching: [
        {
          urlPattern: ({ url }) => url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/"),
          handler: "NetworkOnly",
        },
      ],
    },
  })(nextConfig));
}
