function customerUrl(path: string, origin?: string): string | undefined {
  if (!origin || !URL.canParse(origin)) return undefined;
  const url = new URL(origin);
  const localHttp = process.env.NODE_ENV !== 'production' && url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) return undefined;
  return new URL(path, url.origin).href;
}

export function publicInvoiceUrl(publicId: string | null, origin = process.env.FRONTEND_URL) {
  if (!publicId || !/^[\w-]+$/.test(publicId)) return undefined;
  return customerUrl('/i/' + publicId, origin);
}

export function checkoutReturnUrl(linkId: string, origin = process.env.FRONTEND_URL) {
  if (!/^[\w-]+$/.test(linkId)) return undefined;
  return customerUrl('/pay/' + linkId + '?return=1', origin);
}

export function publicQuotationUrl(publicId: string, origin = process.env.FRONTEND_URL) {
  if (!/^[\w-]+$/.test(publicId)) return undefined;
  return customerUrl('/q/' + publicId, origin);
}
