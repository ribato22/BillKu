const key = (linkId: string) => "billku:checkout-invoice:" + linkId;

export function rememberCheckoutInvoice(linkId: string, publicId: string) {
  try {
    sessionStorage.setItem(key(linkId), publicId);
  } catch {
    // Checkout also works when the browser blocks tab storage.
  }
}

export function checkoutInvoicePath(linkId: string): string | null {
  try {
    const id = sessionStorage.getItem(key(linkId));
    if (id && /^[\w-]+$/.test(id)) return "/i/" + encodeURIComponent(id);
  } catch {
    // A directly opened link has no originating invoice to return to.
  }
  return null;
}
