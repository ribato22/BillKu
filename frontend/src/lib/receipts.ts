import type { MinorAmount } from "./money";

export interface ReceiptListItem {
  fromCustomerBalance?: boolean;
  publicId: string;
  receiptNumber: string;
  date: string;
  amount: MinorAmount;
  method: "transfer" | "cash" | "ewallet" | "qris" | "other";
}

export interface PublicReceipt extends ReceiptListItem {
  pendingPosting?: boolean;
  excessAmount?: MinorAmount;
  status?: "active";
  invoiceNumber: string;
  invoicePublicId: string | null;
  businessName: string;
  customerName: string;
  currencyCode: string;
  currencyMinorUnit: number;
  invoiceTotal: MinorAmount;
  remainingAfter: MinorAmount | null;
  currentRemaining: MinorAmount;
}

export type CancelledReceipt = Pick<PublicReceipt,
  "publicId" | "receiptNumber" | "invoiceNumber" | "invoicePublicId" | "businessName" |
  "customerName" | "currencyCode" | "currencyMinorUnit" | "currentRemaining" | "pendingPosting"
> & { status: "cancelled"; cancelledAt: string };

export type PublicReceiptDocument = PublicReceipt | CancelledReceipt;

export function receiptPath(publicId: string) {
  return "/r/" + encodeURIComponent(publicId);
}

export function receiptDate(value: string, locale: string) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "Asia/Jakarta" }).format(new Date(value));
}
