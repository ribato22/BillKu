import { createHash, randomBytes } from 'node:crypto';

export function documentAmount(value: bigint) {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

export const paymentViewSelect = {
  id: true, invoiceId: true, amount: true, currencyCode: true, method: true,
  date: true, note: true, gatewayLinkId: true, createdAt: true, receiptPublicId: true,
} as const;

export const receiptPartiesSelect = {
  business: { select: { name: true } },
  customer: { select: { name: true, businessId: true } },
} as const;

export function receiptNumber(publicId: string) {
  // A merchant can quote the document number without disclosing its bearer link.
  return 'KWT-' + createHash('sha256').update(publicId).digest('hex').slice(0, 16).toUpperCase();
}

export function receiptSnapshot(
  invoice: { invoiceNumber: string; total: bigint; business: { name: string }; customer: { name: string } },
  remainingBefore: bigint,
  amount: bigint,
) {
  return {
    receiptPublicId: randomBytes(16).toString('hex'),
    receiptRemainingAfter: remainingBefore > amount ? remainingBefore - amount : 0n,
    receiptInvoiceTotal: invoice.total,
    receiptInvoiceNumber: invoice.invoiceNumber,
    receiptBusinessName: invoice.business.name,
    receiptCustomerName: invoice.customer.name,
  };
}
