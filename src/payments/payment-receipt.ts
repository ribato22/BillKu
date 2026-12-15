import { createHash, randomBytes } from 'node:crypto';
import { hasLinkAccess, LinkAccess, linkAccessSelect } from '../customers/link-access';

export function documentAmount(value: bigint) {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

export const receiptAccessSelect = {
  receiptPublicId: true, originalReceiptNumber: true, ...linkAccessSelect,
} as const;

export const paymentViewSelect = {
  cashAccountId: true,
  receiptExcessAmount: true,
  balanceUse: { select: { id: true } },
  bankAllocation: { select: { entryId: true } },
  id: true, invoiceId: true, amount: true, currencyCode: true, method: true,
  date: true, note: true, gatewayLinkId: true, createdAt: true, ...receiptAccessSelect,
} as const;

export const receiptPartiesSelect = {
  business: { select: { name: true } },
  customer: { select: { name: true, businessId: true } },
} as const;

export function receiptNumber(publicId: string, originalReceiptNumber?: string | null) {
  // A merchant can quote the document number without disclosing its bearer link.
  return originalReceiptNumber ?? 'KWT-' + createHash('sha256').update(publicId).digest('hex').slice(0, 16).toUpperCase();
}

type ReceiptAccess = LinkAccess & { receiptPublicId: string; originalReceiptNumber: string | null };

export function visibleReceiptId(payment?: (LinkAccess & { receiptPublicId: string }) | null) {
  return payment && hasLinkAccess(payment) ? payment.receiptPublicId : null;
}

export function paymentView<T extends ReceiptAccess & { balanceUse?: unknown; bankAllocation?: unknown; receiptExcessAmount?: bigint | null }>(payment: T) {
  const { receiptPublicId, originalReceiptNumber, accessRevokedAt, accessExpiresAt, balanceUse, bankAllocation, receiptExcessAmount, ...fields } = payment;
  return {
    ...(receiptExcessAmount && { excessAmount: documentAmount(receiptExcessAmount) }),
    ...(balanceUse ? { fromCustomerBalance: true } : {}),
    ...(balanceUse || bankAllocation ? { canCancel: false } : {}),
    ...fields, receiptPublicId: visibleReceiptId(payment),
    receiptNumber: receiptNumber(receiptPublicId, originalReceiptNumber),
  };
}

export function receiptSnapshot(
  invoice: { invoiceNumber: string; total: bigint; business: { name: string }; customer: { name: string } },
  remainingBefore: bigint,
  amount: bigint,
) {
  return {
    receiptPublicId: randomBytes(16).toString('hex'),
    receiptRemainingAfter: remainingBefore > amount ? remainingBefore - amount : 0n,
    receiptExcessAmount: amount > remainingBefore ? amount - remainingBefore : null,
    receiptInvoiceTotal: invoice.total,
    receiptInvoiceNumber: invoice.invoiceNumber,
    receiptBusinessName: invoice.business.name,
    receiptCustomerName: invoice.customer.name,
  };
}
