import { ConflictException } from '@nestjs/common';
import { BankStatementEntry, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { bankDayDistance, bankWindowDays, jakartaDateKey } from '../common/jakarta-calendar';
import { getInvoiceBalance, invoiceBalanceSelect } from '../invoices/invoice-balance';
import { documentAmount, receiptAccessSelect, receiptNumber, visibleReceiptId } from './payment-receipt';

export function digest(values: unknown) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function entryVersion(row: BankStatementEntry) {
  return row.matchVersion + '.' + digest([row.id, row.invoiceId, row.paymentId, row.createdPayment]);
}

export function matchAuditId(entryId: string, version: number) {
  return 'bank-match:' + entryId + ':' + version;
}

// Imports may predate registration of a bank. When registered, the account
// must cover both the statement day and the original posting day in WIB.
export async function bankDates(tx: Prisma.TransactionClient, row: BankStatementEntry) {
  const { businessId, currencyCode, accountKey } = row;
  const account = await tx.openingBalance.findUnique({
    where: { businessId_currencyCode_kind_accountKey: { businessId, currencyCode, kind: 'bank', accountKey } },
    select: { date: true },
  });
  const start = account && jakartaDateKey(account.date);
  const statement = jakartaDateKey(row.date);
  const beforeOpening = (posting = statement) => !!start && (statement < start || posting < start);
  return {
    beforeOpening,
    requireValid(posting?: string) {
      if (beforeOpening(posting)) throw new ConflictException('Tanggal transaksi mendahului saldo awal rekening.');
    },
  };
}

export const withReceipt = {
  payment: { select: { ...receiptAccessSelect, date: true } },
  allocations: { include: { payment: { select: { ...receiptAccessSelect, amount: true, receiptExcessAmount: true } } }, orderBy: { invoiceNumber: 'asc' } },
} as const;
export type EntryWithReceipt = Prisma.BankStatementEntryGetPayload<{ include: typeof withReceipt }>;
export const invoiceSelect = {
  ...invoiceBalanceSelect, id: true, invoiceNumber: true, status: true, currencyMinorUnit: true,
  customer: { select: { name: true } },
  paymentLinks: { where: { pendingPayment: { processedAt: null } }, select: { id: true }, take: 1 },
  payments: { select: {
    id: true, amount: true, currencyCode: true, date: true, method: true, gatewayLinkId: true, ...receiptAccessSelect,
    bankEntry: { select: { id: true } },
    cashAccount: { select: { businessId: true, currencyCode: true, kind: true, accountKey: true } },
    bankAllocation: { select: { entryId: true } },
  } },
} as const;
export type Invoice = Prisma.InvoiceGetPayload<{ select: typeof invoiceSelect }>;
type Reason = 'recorded' | 'reference' | 'amount' | 'manual';
export interface Candidate {
  id: string; invoiceNumber: string; customerName: string; remaining: number | string;
  currencyCode: string; currencyMinorUnit: number; kind: 'payment' | 'invoice'; reason: Reason;
  paymentId: string | null; receiptNumber: string | null;
  paymentDate?: string; dayDistance?: number; nearbyVersion?: string; excess?: number; reviewVersion?: string;
}
export const rank: Record<Reason, number> = { recorded: 0, reference: 1, amount: 2, manual: 3 };

// Allocation amounts use statement precision, while receipt splits use invoice precision.
export function allocationExcess(_row: EntryWithReceipt, allocation: EntryWithReceipt['allocations'][number]) {
  const { amount, receiptExcessAmount } = allocation.payment;
  if (!receiptExcessAmount) return 0;
  const scaled = receiptExcessAmount * allocation.amount;
  if (amount <= receiptExcessAmount || scaled % amount !== 0n) throw new Error('Invalid bank allocation precision');
  return Number(scaled / amount);
}

export function rowView(row: EntryWithReceipt) {
  return {
    id: row.id, account: row.account, date: jakartaDateKey(row.date), reference: row.reference,
    description: row.description, amount: Number(row.amount), currencyCode: row.currencyCode, currencyMinorUnit: row.currencyMinorUnit,
    version: entryVersion(row), createdPayment: row.createdPayment,
    direction: row.direction, recordKind: row.recordKind, recordId: row.recordId, recordLabel: row.recordLabel,
    status: row.paymentId || row.recordId || row.allocations.length ? 'matched' : row.invoiceId ? 'reversed' : 'unmatched',
    allocations: row.allocations.map(allocation => {
      const { invoiceId, invoiceNumber, amount, payment } = allocation;
      const excess = allocationExcess(row, allocation);
      return { invoiceId, invoiceNumber, amount: Number(amount), receiptPublicId: visibleReceiptId(payment),
        receiptNumber: receiptNumber(payment.receiptPublicId, payment.originalReceiptNumber), ...(excess && { excess }) };
    }),
    invoiceId: row.invoiceId, invoiceNumber: row.invoiceNumber, receiptPublicId: visibleReceiptId(row.payment),
    paymentDate: row.payment ? jakartaDateKey(row.payment.date) : null,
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

// An unassigned transfer may still be this deposit. An explicit account at
// another bank cannot be this deposit, even with the same amount and WIB day.
export function matchesManualTransfer(row: BankStatementEntry, amount: bigint, p: Invoice['payments'][number]) {
  return p.currencyCode === row.currencyCode && p.amount === amount && p.method === 'transfer' &&
    !p.gatewayLinkId && !p.bankEntry && !p.bankAllocation && bankDayDistance(p.date, row.date) <= bankWindowDays &&
    (!p.cashAccount || (p.cashAccount.kind === 'bank' && p.cashAccount.accountKey === row.accountKey &&
      p.cashAccount.businessId === row.businessId && p.cashAccount.currencyCode === row.currencyCode));
}

export function choices(row: BankStatementEntry, invoice: Invoice, includeExcess = false): Candidate[] {
  const amount = inInvoiceUnits(row, invoice);
  if (amount === null || invoice.status === 'draft') return [];
  const { remaining } = getInvoiceBalance(invoice);
  const common = { id: invoice.id, invoiceNumber: invoice.invoiceNumber, customerName: invoice.customer.name,
    remaining: documentAmount(remaining),
    currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit };
  const existing = invoice.payments.filter(p => matchesManualTransfer(row, amount, p)).sort((a, b) => a.id.localeCompare(b.id));
  const recorded: Candidate[] = existing.map(p => ({ ...common, kind: 'payment', reason: 'recorded',
    paymentId: p.id, paymentDate: jakartaDateKey(p.date), dayDistance: bankDayDistance(p.date, row.date),
    receiptNumber: receiptNumber(p.receiptPublicId, p.originalReceiptNumber) }));
  if (recorded.some(p => p.dayDistance === 0) || invoice.paymentLinks.length || invoice.status === 'paid' ||
      remaining <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER) || (amount > remaining && !includeExcess)) return recorded;

  // Different bank and receipt days may represent a second payment. Require a
  // fresh explicit choice bound to the statement, balance and nearby transfers.
  const create: Candidate = { ...common, kind: 'invoice', paymentId: null, receiptNumber: null,
    reason: hasInvoiceNumber(row, invoice.invoiceNumber) ? 'reference' : remaining === amount ? 'amount' : 'manual' };
  if (existing.length) {
    create.nearbyVersion = digest([entryVersion(row), row.date, row.accountKey, amount.toString(), common, invoice.customerId,
      existing.map(p => [p.id, p.date, p.cashAccount?.accountKey, p.receiptPublicId, p.originalReceiptNumber])]);
  }
  if (amount > remaining) {
    create.reason = 'manual';
    create.excess = Number(amount - remaining);
    create.reviewVersion = digest([entryVersion(row), common, invoice.customerId, create.excess, row.date, invoice.payments.map(p => p.id).sort()]);
  }
  return [...recorded, create];
}
