import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { assertPeriodOpen, isPeriodClosed } from '../common/period-lock';
import { getInvoiceBalance, invoiceBalanceSelect } from '../invoices/invoice-balance';
import { pendingCount } from '../payment-gateway/pending-payment';
import { digest } from './bank-match';
import { assertCashAccount } from './cash-account';
import { paymentViewSelect, receiptAccessSelect, receiptNumber, visibleReceiptId } from './payment-receipt';
import type { PaymentsService } from './payments.service';

export class ReviewPaymentCorrection {
  @Transform(({ obj }) => obj.targetInvoiceId)
  @IsString() @IsNotEmpty() @MaxLength(128) targetInvoiceId!: string;

  @Transform(({ obj }) => obj.amount)
  @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER) amount!: number;
}

export class ConfirmPaymentCorrection extends ReviewPaymentCorrection {
  @IsUUID('4') requestId!: string;
  @Matches(/^[a-f0-9]{64}$/) reviewVersion!: string;
  @Transform(({ obj }) => typeof obj.reason === 'string' ? obj.reason.trim() : obj.reason)
  @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;
}

type Tx = Prisma.TransactionClient;
const max = BigInt(Number.MAX_SAFE_INTEGER);
const stale = () => new ConflictException('Pembayaran atau saldo faktur berubah. Tinjau kembali sebelum mengoreksi.');
const auditId = (businessId: string, requestId: string) => 'payment-correction:' + businessId + ':' + requestId.toLowerCase();

export const correctionChecks = {
  business: { select: { closedThrough: true } },
  customer: { select: { name: true, deletedAt: true } },
  _count: { select: {
    balanceUses: true, paymentLinks: pendingCount, salesReturns: { where: { reversedAt: null } },
  } },
} as const;
const sourceFields = {
  ...paymentViewSelect, bankEntry: { select: { id: true } },
  invoice: { select: { ...correctionChecks, currencyCode: true, status: true } },
} as const;

// Matched deposits, credits and refunds have dedicated correction paths.
export function canCorrect(payment: Prisma.PaymentGetPayload<{ select: typeof sourceFields }>) {
  const { invoice } = payment;
  return !payment.gatewayLinkId && !payment.bankEntry && !payment.bankAllocation && !payment.balanceUse &&
    !payment.receiptExcessAmount && payment.amount > 0n && payment.amount <= max &&
    payment.currencyCode === invoice.currencyCode && invoice.status !== 'draft' && !invoice.customer.deletedAt &&
    !invoice._count.balanceUses && !invoice._count.paymentLinks && !invoice._count.salesReturns &&
    !isPeriodClosed(invoice.business.closedThrough, payment.date);
}

const invoiceFields = {
  ...invoiceBalanceSelect, ...correctionChecks, id: true, invoiceNumber: true, status: true,
  currencyMinorUnit: true, updatedAt: true,
} as const;
type Invoice = Prisma.InvoiceGetPayload<{ select: typeof invoiceFields }>;

function owned({ businessId, userId }: CurrentUserData) {
  return { businessId, business: { userId }, customer: { businessId } };
}

async function original(tx: Tx, user: CurrentUserData, invoiceId: string, id: string) {
  const payment = await tx.payment.findFirst({
    where: { id, invoiceId, invoice: owned(user) },
    select: { ...sourceFields, invoice: { select: invoiceFields } },
  });
  if (!payment) throw new NotFoundException('Pembayaran asal tidak ditemukan.');
  const { invoice } = payment;
  const { remaining, overpaid } = getInvoiceBalance(invoice);
  await assertPeriodOpen(tx, user.businessId, payment.date);
  if (!canCorrect(payment) || overpaid || (invoice.status === 'paid' && remaining) || remaining + payment.amount > max) {
    throw new ConflictException('Pembayaran ini tidak dapat dikoreksi secara terpisah.');
  }
  await assertCashAccount(tx, user.businessId, payment.currencyCode, payment.date, payment.cashAccountId);
  return { payment, remaining };
}

function destination(user: CurrentUserData, source: Invoice) {
  return {
    ...owned(user), customer: { businessId: user.businessId, deletedAt: null },
    currencyCode: source.currencyCode, currencyMinorUnit: source.currencyMinorUnit,
    status: { in: ['sent', 'partial'] }, paymentLinks: { none: pendingCount.where },
    balanceUses: { none: {} }, salesReturns: { none: { reversedAt: null } },
  } satisfies Prisma.InvoiceWhereInput;
}

export async function correctionCandidates(tx: Tx, user: CurrentUserData, invoiceId: string, id: string,
  q: string, page: number, pageSize: number) {
  if (typeof q !== 'string' || q.length > 128 || !Number.isSafeInteger(page) || page < 1 ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50 || page * pageSize > 2147483647) {
    throw new BadRequestException('Periksa pencarian dan halaman faktur.');
  }
  const { payment } = await original(tx, user, invoiceId, id);
  const term = q.trim();
  const rows = await tx.invoice.findMany({
    where: { ...destination(user, payment.invoice), id: { not: invoiceId },
      ...(term && { OR: [{ invoiceNumber: { contains: term } }, { customer: { name: { contains: term } } }] }) },
    orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
    select: { ...invoiceBalanceSelect, id: true, invoiceNumber: true, customer: { select: { name: true } } },
  });
  const eligible = rows.flatMap(row => {
    const { remaining } = getInvoiceBalance(row);
    return remaining > 0n && remaining <= max ? [{ id: row.id, invoiceNumber: row.invoiceNumber,
      customerName: row.customer.name, remaining: Number(remaining) }] : [];
  });
  return { data: eligible.slice((page - 1) * pageSize, page * pageSize), meta: { total: eligible.length, page, pageSize } };
}

function side(invoice: Invoice, before: bigint, after: bigint) {
  return { id: invoice.id, invoiceNumber: invoice.invoiceNumber, customerName: invoice.customer.name,
    before: Number(before), after: Number(after) };
}

async function review(tx: Tx, user: CurrentUserData, invoiceId: string, id: string, input: ReviewPaymentCorrection,
  confirming: boolean) {
  const { payment, remaining } = await original(tx, user, invoiceId, id);
  const { invoice } = payment;
  const amount = BigInt(input.amount);
  const same = invoiceId === input.targetInvoiceId;
  if (same && amount === payment.amount) throw new BadRequestException('Nominal pembayaran belum berubah.');
  const target = same ? null : await tx.invoice.findFirst({
    where: { ...destination(user, invoice), id: input.targetInvoiceId }, select: invoiceFields,
  });
  if (!same && !target) {
    if (confirming) throw stale();
    throw new NotFoundException('Faktur tujuan tidak tersedia untuk pembayaran ini.');
  }
  const restored = remaining + payment.amount;
  const available = target ? getInvoiceBalance(target).remaining : restored;
  if (amount > available || available > max) {
    if (confirming) throw stale();
    throw new BadRequestException('Periksa nominal dan sisa tagihan faktur tujuan.');
  }
  const preview = {
    source: side(invoice, remaining, same ? restored - amount : restored),
    target: target ? side(target, available, available - amount) : null,
    amount: input.amount, originalAmount: Number(payment.amount),
    currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
  };
  const reviewVersion = digest([user.businessId, id, payment.date, payment.method, payment.cashAccountId, payment.note,
    payment.receiptPublicId, payment.accessRevokedAt, payment.accessExpiresAt, invoice.customerId, invoice.updatedAt,
    target?.customerId, target?.updatedAt, preview]);
  return { payment, preview: { ...preview, reviewVersion } };
}

export async function previewCorrection(tx: Tx, user: CurrentUserData, invoiceId: string, id: string, input: ReviewPaymentCorrection) {
  return (await review(tx, user, invoiceId, id, input, false)).preview;
}

// Never persist a customer bearer link in the audit. Recheck the replacement
// when reading a lost response, even after later corrections or link rotation.
async function currentResult(tx: Tx, user: CurrentUserData, invoiceId: string, paymentId: string) {
  const payment = await tx.payment.findFirst({
    where: { id: paymentId, invoiceId, invoice: owned(user) },
    select: { ...receiptAccessSelect, invoice: { select: { invoiceNumber: true } } },
  });
  if (!payment) return { status: 'deleted' as const };
  return { status: 'saved' as const, invoiceId, invoiceNumber: payment.invoice.invoiceNumber, paymentId,
    receiptPublicId: visibleReceiptId(payment), receiptNumber: receiptNumber(payment.receiptPublicId, payment.originalReceiptNumber) };
}

export async function correctionResult(tx: Tx, user: CurrentUserData, invoiceId: string, id: string,
  requestId: string, signature?: string) {
  const audit = await tx.auditLog.findUnique({ where: { id: auditId(user.businessId, requestId) } });
  if (!audit) {
    if (!signature && !await tx.invoice.count({ where: { ...owned(user), id: invoiceId } })) {
      throw new NotFoundException('Faktur tidak ditemukan.');
    }
    return { status: 'missing' as const };
  }
  const saved = audit.changes && JSON.parse(audit.changes);
  if (audit.resource !== 'payment' || audit.action !== 'correct' || audit.userId !== user.userId ||
      audit.businessId !== user.businessId || audit.resourceId !== id || saved?.invoiceId !== invoiceId ||
      (signature && saved.signature !== signature)) throw stale();
  return currentResult(tx, user, saved.targetInvoiceId, saved.replacementPaymentId);
}

export async function correctPayment(tx: Tx, payments: PaymentsService, user: CurrentUserData,
  invoiceId: string, id: string, input: ConfirmPaymentCorrection) {
  const { businessId, userId } = user;
  const { amount, requestId, reviewVersion, reason, targetInvoiceId } = input;
  const signature = digest([invoiceId, id, targetInvoiceId, amount, reason, reviewVersion]);
  const previous = await correctionResult(tx, user, invoiceId, id, requestId, signature);
  if (previous.status !== 'missing') return previous;
  const { payment, preview } = await review(tx, user, invoiceId, id, input, true);
  if (reviewVersion !== preview.reviewVersion) throw stale();
  await payments.cancelInTransaction(tx, businessId, invoiceId, id, user, { reason });
  // The correction audit owns the request key, independently of ordinary
  // payment requests. Reusing an existing payment would lose this receipt.
  const next = await payments.recordInTransaction(tx, businessId, targetInvoiceId, {
    amount, date: payment.date.toISOString(), method: payment.method,
    cashAccountId: payment.cashAccountId ?? undefined, note: payment.note ?? undefined,
  }, userId);
  if (payment.accessRevokedAt || payment.accessExpiresAt) {
    await tx.payment.update({ where: { id: next.id, invoiceId: targetInvoiceId },
      data: { accessRevokedAt: payment.accessRevokedAt, accessExpiresAt: payment.accessExpiresAt } });
  }
  await tx.auditLog.create({ data: {
    id: auditId(businessId, requestId), businessId, userId, action: 'correct', resource: 'payment', resourceId: id,
    changes: JSON.stringify({ invoiceId, targetInvoiceId, replacementPaymentId: next.id, signature, reason, reviewVersion,
      amount, originalAmount: preview.originalAmount, currencyCode: preview.currencyCode, currencyMinorUnit: preview.currencyMinorUnit,
      invoiceNumber: preview.source.invoiceNumber, receiptNumber: receiptNumber(payment.receiptPublicId, payment.originalReceiptNumber),
      correctedTo: { invoiceNumber: (preview.target ?? preview.source).invoiceNumber, receiptNumber: next.receiptNumber } }),
  } });
  return currentResult(tx, user, targetInvoiceId, next.id);
}
