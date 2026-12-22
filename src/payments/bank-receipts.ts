import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { bankDateRange, jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen, isPeriodClosed } from '../common/period-lock';
import { bankOwner } from './bank-imports';
import { bankDates, digest, type EntryWithReceipt, entryVersion, inInvoiceUnits, matchAuditId, rowView, withReceipt } from './bank-match';
import { receiptNumber } from './payment-receipt';

type Tx = Prisma.TransactionClient;
const stale = () => new ConflictException('Mutasi atau kuitansi berubah. Muat ulang dan periksa tautan kuitansi.');
const available = (row: EntryWithReceipt) => row.direction === 'incoming' && !row.invoiceId && !row.paymentId && !row.recordId;

export class ReceiptLinks {
  @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(128, { each: true }) paymentIds!: string[];
  @Matches(/^\d{1,10}\.[a-f0-9]{64}$/) expectedVersion!: string;
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) reviewVersion?: string;
  @Transform(({ obj }) => obj.reason) @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

// Existing transfers are identified by their own receipt and posting date.
// The allocation records only attribute the cash, never replace the payment.
async function eligibleReceipts(tx: Tx, row: EntryWithReceipt, closedThrough: string | null,
  ids?: string[], unlink = false) {
  const { businessId, accountKey, currencyCode } = row;
  const dates = await bankDates(tx, row);
  if (!ids && (isPeriodClosed(closedThrough, row.date) || dates.beforeOpening())) return [];
  const payments = await tx.payment.findMany({
    where: {
      ...(ids && { id: { in: ids } }), date: bankDateRange(row.date), method: 'transfer', currencyCode,
      gatewayLinkId: null, balanceUse: null, bankEntry: null, bankAllocation: unlink ? { entryId: row.id } : null,
      invoice: { businessId, currencyCode, customer: { businessId }, status: { in: ['sent', 'partial', 'paid'] } },
      OR: [{ cashAccountId: null }, { cashAccount: { businessId, currencyCode, kind: 'bank', accountKey } }],
    },
    select: {
      id: true, amount: true, date: true, cashAccountId: true, receiptExcessAmount: true,
      receiptPublicId: true, originalReceiptNumber: true,
      invoice: { select: { id: true, invoiceNumber: true, currencyMinorUnit: true, customerId: true,
        customer: { select: { name: true } } } },
    }, orderBy: [{ invoice: { invoiceNumber: 'asc' } }, { id: 'asc' }],
  });
  if (ids) {
    await assertPeriodOpen(tx, businessId, row.date, ...payments.map(p => p.date));
    if (!unlink) for (const payment of payments) dates.requireValid(jakartaDateKey(payment.date));
  }
  return payments.flatMap(p => {
    const paymentDate = jakartaDateKey(p.date);
    if (!ids && (isPeriodClosed(closedThrough, p.date) || dates.beforeOpening(paymentDate))) return [];
    const { id: invoiceId, invoiceNumber, currencyMinorUnit, customerId, customer } = p.invoice;
    // Convert in the opposite direction to a new posting. Both the amount
    // and any overpayment must fit the statement's original precision.
    const convert = (amount: bigint) => inInvoiceUnits({ ...row, amount, currencyMinorUnit }, row);
    const amount = convert(p.amount);
    if (!amount || amount >= row.amount || amount > BigInt(Number.MAX_SAFE_INTEGER) ||
        (p.receiptExcessAmount && (p.receiptExcessAmount >= p.amount || !convert(p.receiptExcessAmount)))) return [];
    return [{ cashAccountId: p.cashAccountId, line: { invoiceId, invoiceNumber, paymentId: p.id,
      customerId, customerName: customer.name, paymentDate, amount: Number(amount),
      receiptNumber: receiptNumber(p.receiptPublicId, p.originalReceiptNumber) } }];
  });
}

export async function receiptCandidates(tx: Tx, row: EntryWithReceipt, user: CurrentUserData, query: string) {
  const { closedThrough } = await bankOwner(tx, user);
  if (typeof query !== 'string' || query.length > 128) throw new BadRequestException('Kata pencarian terlalu panjang.');
  if (!available(row) || row.allocations.length) return [];
  const term = query.trim().toLowerCase();
  const receipts = await eligibleReceipts(tx, row, closedThrough);
  return receipts.map(r => r.line).filter(line => !term ||
    [line.customerName, line.invoiceNumber, line.receiptNumber].some(s => s.toLowerCase().includes(term)));
}

export async function linkReceipts(tx: Tx, row: EntryWithReceipt, user: CurrentUserData, input: ReceiptLinks, commit: boolean | 'check') {
  const { closedThrough } = await bankOwner(tx, user);
  const { businessId, userId } = user;
  const { id, matchVersion } = row;
  const { expectedVersion, paymentIds } = input;
  if (!Array.isArray(paymentIds) || paymentIds.length === 1 || paymentIds.length > 20 ||
      paymentIds.some(v => typeof v !== 'string' || !v.trim() || v.length > 128) || new Set(paymentIds).size !== paymentIds.length ||
      (commit && !input.reviewVersion)) throw new BadRequestException('Pilih 2–20 kuitansi berbeda dan periksa pratinjau.');
  const unlink = !paymentIds.length;
  const reason = input.reason?.trim();
  if (unlink && commit && !reason) throw new BadRequestException('Isi alasan melepas tautan kuitansi.');
  const signature = digest([expectedVersion, [...paymentIds].sort(), input.reviewVersion, reason]);
  if (entryVersion(row) !== expectedVersion) {
    if (commit && Number(expectedVersion.split('.')[0]) + 1 === matchVersion) {
      const prior = await tx.auditLog.findFirst({ where: { id: matchAuditId(id, matchVersion), businessId, userId,
        resource: 'bank-reconciliation', resourceId: id }, select: { changes: true } });
      if (prior?.changes && JSON.parse(prior.changes).receiptSignature === signature) return rowView(row);
    }
    throw stale();
  }
  // The marker keeps legacy allocations, which created payments, separate.
  if (!available(row) || (unlink ? row.recordKind !== 'receipts' || row.allocations.length < 2
    : row.recordKind || row.allocations.length)) throw stale();
  const ids = unlink ? row.allocations.map(a => a.paymentId) : paymentIds;
  const reviewed = await eligibleReceipts(tx, row, closedThrough, ids, unlink);
  if (reviewed.length !== ids.length) throw stale();
  const lines = reviewed.map(r => r.line);
  if (new Set(lines.map(l => l.customerId)).size !== 1 || new Set(lines.map(l => l.invoiceId)).size !== lines.length) {
    throw new BadRequestException('Pilih kuitansi dari faktur berbeda untuk satu pelanggan yang sama.');
  }
  if (lines.reduce((total, line) => total + BigInt(line.amount), 0n) !== row.amount) {
    throw new BadRequestException('Total kuitansi harus tepat sama dengan nominal mutasi.');
  }
  const reviewVersion = digest([expectedVersion, row.accountKey, row.date, row.currencyCode, row.currencyMinorUnit, reviewed]);
  if (!commit) return { reviewVersion, lines };
  if (reviewVersion !== input.reviewVersion) throw stale();
  if (commit === 'check') return rowView(row);
  const claimed = await tx.bankStatementEntry.updateMany({
    where: { id, businessId, matchVersion, invoiceId: null, paymentId: null, recordId: null },
    data: { recordKind: unlink ? null : 'receipts', matchVersion: { increment: 1 } },
  });
  if (!claimed.count) throw stale();
  if (unlink) {
    const removed = await tx.bankAllocation.deleteMany({ where: { entryId: id, paymentId: { in: ids } } });
    if (removed.count !== ids.length) throw stale();
  } else {
    await tx.bankAllocation.createMany({ data: lines.map(({ paymentId, invoiceId, invoiceNumber, amount }) =>
      ({ entryId: id, paymentId, invoiceId, invoiceNumber, amount })) });
  }
  const changes = { mode: unlink ? 'unlinkReceipts' : 'linkReceipts', reason, receiptSignature: signature,
    lines: lines.map(({ invoiceNumber, paymentId, receiptNumber, amount }) => ({ invoiceNumber, paymentId, receiptNumber,
      previousAmount: unlink ? amount : 0, amount: unlink ? 0 : amount, receiptEffect: 'keep' })) };
  await tx.auditLog.create({ data: { id: matchAuditId(id, matchVersion + 1), businessId, userId,
    action: unlink ? 'correct' : 'match', resource: 'bank-reconciliation', resourceId: id, changes: JSON.stringify(changes) } });
  return rowView(await tx.bankStatementEntry.findUniqueOrThrow({ where: { id, businessId }, include: withReceipt }));
}
