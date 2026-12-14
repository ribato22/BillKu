import { BankStatementEntry, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { jakartaDay } from '../common/jakarta-calendar';
import { getInvoiceBalance, invoiceBalanceSelect } from '../invoices/invoice-balance';
import { documentAmount, receiptAccessSelect, receiptNumber, visibleReceiptId } from './payment-receipt';

export function digest(values: unknown) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function entryVersion(row: BankStatementEntry) {
  return row.matchVersion + '.' + digest([row.id, row.invoiceId, row.paymentId, row.createdPayment]);
}

export const withReceipt = {
  payment: { select: receiptAccessSelect },
  allocations: { include: { payment: { select: receiptAccessSelect } }, orderBy: { invoiceNumber: 'asc' } },
} as const;
export type EntryWithReceipt = Prisma.BankStatementEntryGetPayload<{ include: typeof withReceipt }>;
export const invoiceSelect = {
  ...invoiceBalanceSelect, id: true, invoiceNumber: true, status: true, currencyMinorUnit: true,
  customer: { select: { name: true } },
  paymentLinks: { where: { pendingPayment: { processedAt: null } }, select: { id: true }, take: 1 },
  payments: { select: {
    id: true, amount: true, currencyCode: true, date: true, method: true, gatewayLinkId: true, ...receiptAccessSelect,
    bankEntry: { select: { id: true } },
    bankAllocation: { select: { entryId: true } },
  } },
} as const;
export type Invoice = Prisma.InvoiceGetPayload<{ select: typeof invoiceSelect }>;
type Reason = 'recorded' | 'reference' | 'amount' | 'manual';
export interface Candidate {
  id: string; invoiceNumber: string; customerName: string; remaining: number | string;
  currencyCode: string; currencyMinorUnit: number; kind: 'payment' | 'invoice'; reason: Reason;
  paymentId: string | null; receiptNumber: string | null;
  excess?: number; reviewVersion?: string;
}
export const rank: Record<Reason, number> = { recorded: 0, reference: 1, amount: 2, manual: 3 };

export function rowView(row: EntryWithReceipt) {
  return {
    id: row.id, account: row.account, date: row.date.toISOString().slice(0, 10), reference: row.reference,
    description: row.description, amount: Number(row.amount), currencyCode: row.currencyCode, currencyMinorUnit: row.currencyMinorUnit,
    version: entryVersion(row), createdPayment: row.createdPayment,
    direction: row.direction, recordKind: row.recordKind, recordId: row.recordId, recordLabel: row.recordLabel,
    status: row.paymentId || row.recordId || row.allocations.length ? 'matched' : row.invoiceId ? 'reversed' : 'unmatched',
    allocations: row.allocations.map(({ invoiceId, invoiceNumber, amount, payment }) => ({
      invoiceId, invoiceNumber, amount: Number(amount), receiptPublicId: visibleReceiptId(payment),
      receiptNumber: receiptNumber(payment.receiptPublicId, payment.originalReceiptNumber),
    })),
    invoiceId: row.invoiceId, invoiceNumber: row.invoiceNumber, receiptPublicId: visibleReceiptId(row.payment),
  };
}

// Older invoices may use a different precision. Only an exact conversion can be posted.
export function inInvoiceUnits(row: BankStatementEntry, invoice: Pick<Invoice, 'currencyCode' | 'currencyMinorUnit'>) {
  const digits = invoice.currencyMinorUnit;
  if (digits < 0 || digits > 9 || row.currencyMinorUnit < 0 || row.currencyMinorUnit > 9 ||
      row.amount <= 0n || invoice.currencyCode !== row.currencyCode) return null;
  const shift = digits - row.currencyMinorUnit;
  if (shift >= 0) return row.amount * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return row.amount % divisor === 0n ? row.amount / divisor : null;
}

function hasInvoiceNumber(row: BankStatementEntry, number: string) {
  // Keep INV-1 from falsely suggesting INV-10.
  const escaped = number.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&');
  const pattern = new RegExp('(?:^|[^\\p{L}\\p{N}])' + escaped + '(?=$|[^\\p{L}\\p{N}])', 'iu');
  return pattern.test(row.description) || pattern.test(row.reference);
}

export function choices(row: BankStatementEntry, invoice: Invoice, includeExcess = false): Candidate[] {
  const amount = inInvoiceUnits(row, invoice);
  if (amount === null || invoice.status === 'draft') return [];
  const { remaining } = getInvoiceBalance(invoice);
  const common = { id: invoice.id, invoiceNumber: invoice.invoiceNumber, customerName: invoice.customer.name,
    remaining: documentAmount(remaining),
    currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit };
  const day = jakartaDay(row.date);
  const existing = invoice.payments.filter(p => p.currencyCode === row.currencyCode && p.amount === amount &&
    p.method === 'transfer' && !p.gatewayLinkId && !p.bankEntry && !p.bankAllocation && jakartaDay(p.date) === day);
  if (existing.length) return existing.map(p => ({ ...common, kind: 'payment', reason: 'recorded',
    paymentId: p.id, receiptNumber: receiptNumber(p.receiptPublicId, p.originalReceiptNumber) }));
  if (invoice.paymentLinks.length || invoice.status === 'paid' || remaining <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) return [];
  if (amount > remaining) {
    if (!includeExcess) return [];
    // Issue a preview only for new matches. Legacy clients, corrections and
    // split transfers cannot silently create a customer balance.
    const excess = Number(amount - remaining);
    const reviewVersion = digest([entryVersion(row), common, invoice.customerId, excess, row.date, invoice.payments.map(p => p.id).sort()]);
    return [{ ...common, kind: 'invoice', reason: 'manual', paymentId: null, receiptNumber: null, excess, reviewVersion }];
  }
  const reason = hasInvoiceNumber(row, invoice.invoiceNumber) ? 'reference' : remaining === amount ? 'amount' : 'manual';
  return [{ ...common, kind: 'invoice', reason, paymentId: null, receiptNumber: null }];
}
