export interface ReceiptListItem {
  publicId: string;
  receiptNumber: string;
  date: string;
  amount: number;
  method: "transfer" | "cash" | "ewallet" | "qris" | "other";
}

export interface PublicReceipt extends ReceiptListItem {
  status?: "active";
  invoiceNumber: string;
  invoicePublicId: string;
  businessName: string;
  customerName: string;
  currencyCode: string;
  currencyMinorUnit: number;
  invoiceTotal: number;
  remainingAfter: number | null;
  currentRemaining: number;
}

export type CancelledReceipt = Pick<PublicReceipt,
  "publicId" | "receiptNumber" | "invoiceNumber" | "invoicePublicId" | "businessName" |
  "customerName" | "currencyCode" | "currencyMinorUnit" | "currentRemaining"
> & { status: "cancelled"; cancelledAt: string };

export type PublicReceiptDocument = PublicReceipt | CancelledReceipt;

export function receiptPath(publicId: string) {
  return "/r/" + encodeURIComponent(publicId);
}

export function receiptDate(value: string, locale: string) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "Asia/Jakarta" }).format(new Date(value));
}
