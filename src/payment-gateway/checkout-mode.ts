type Checkout = { checkoutSandbox: boolean | null; paymentUrl: string; config: { isSandbox: boolean } };

export function checkoutMode(link: Checkout) {
  // Older Snap links only recorded the provider's redirect URL.
  if (link.checkoutSandbox != null) return link.checkoutSandbox;
  if (/^https:\/\/app\.sandbox\.midtrans\.com\//i.test(link.paymentUrl)) return true;
  if (/^https:\/\/app\.midtrans\.com\//i.test(link.paymentUrl)) return false;
  return link.config.isSandbox;
}

export function matchesCheckoutMode(link: Checkout) {
  return checkoutMode(link) === link.config.isSandbox;
}
