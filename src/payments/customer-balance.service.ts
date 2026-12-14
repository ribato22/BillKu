import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { getInvoiceBalance, invoiceBalanceSelect } from '../invoices/invoice-balance';
import { pendingCount, requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { PrismaService } from '../prisma/prisma.service';
import { balanceProofNumber } from './customer-balance-proof';
import { documentAmount, receiptAccessSelect, receiptNumber, visibleReceiptId } from './payment-receipt';
import { PaymentsService } from './payments.service';

export type BalanceInput = {
  requestId: string; kind: 'apply' | 'refund'; amount: number; date: string; reason: string;
  method?: 'transfer' | 'cash'; targetInvoiceId?: string; confirmed?: boolean; reviewVersion?: string;
};

const historySelect = {
  id: true, businessId: true, currencyCode: true, kind: true, amount: true, date: true, method: true, actorName: true, reason: true,
  targetPayment: { select: { ...receiptAccessSelect, invoiceId: true, invoice: { select: { invoiceNumber: true } } } },
} as const;
const invoiceSelect = {
  ...invoiceBalanceSelect, id: true, status: true, currencyMinorUnit: true, issueDate: true, invoiceNumber: true,
  customer: { select: { name: true } }, business: { select: { closedThrough: true } },
  payments: { select: { ...invoiceBalanceSelect.payments.select, date: true, id: true } },
  creditNotes: { ...invoiceBalanceSelect.creditNotes, select: { ...invoiceBalanceSelect.creditNotes.select, appliedAt: true, issueDate: true } },
  balanceUses: { select: historySelect, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }] },
  _count: { select: { paymentLinks: pendingCount } },
} as const satisfies Prisma.InvoiceSelect;

type Invoice = Prisma.InvoiceGetPayload<{ select: typeof invoiceSelect }>;
type History = Prisma.CustomerBalanceUseGetPayload<{ select: typeof historySelect }>;
const hash = (items: unknown) => createHash('sha256').update(JSON.stringify(items)).digest('hex');

function proof(use: History) {
  const payment = use.targetPayment;
  return {
    id: use.id, proofNumber: balanceProofNumber(use.id), kind: use.kind, method: use.method, date: jakartaDateKey(use.date),
    amount: Number(use.amount), actorName: use.actorName, reason: use.reason,
    targetInvoiceId: payment?.invoiceId ?? null, targetInvoiceNumber: payment?.invoice.invoiceNumber ?? null,
    receiptPublicId: visibleReceiptId(payment),
    receiptNumber: payment ? receiptNumber(payment.receiptPublicId, payment.originalReceiptNumber) : null,
  };
}

// Never spend an excess before the receipts/credits supporting it, or before a previous use.
function earliestDate(invoice: Invoice) {
  let day = jakartaDateKey(invoice.issueDate);
  const closed = invoice.business.closedThrough;
  if (closed && day.slice(0, 7) <= closed) {
    const [year, month] = closed.split('-').map(Number);
    day = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
  }
  function include(date: Date) {
    const key = jakartaDateKey(date);
    if (key > day) day = key;
  }
  for (const p of invoice.payments) if (p.currencyCode === invoice.currencyCode) include(p.date);
  for (const note of invoice.creditNotes) {
    if (note.customerId === invoice.customerId && note.businessId === invoice.businessId &&
        note.currencyCode === invoice.currencyCode && note.appliedAmount > 0n) include(note.appliedAt ?? note.issueDate);
  }
  for (const use of invoice.balanceUses) include(use.date);
  return day;
}

function convert(amount: bigint, from: number, to: number) {
  if (from < 0 || from > 9 || to < 0 || to > 9) throw new BadRequestException('Periksa presisi mata uang faktur.');
  const scaled = amount * 10n ** BigInt(to);
  const denominator = 10n ** BigInt(from);
  if (scaled % denominator || scaled / denominator > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BadRequestException('Nominal tidak dapat dipakai pada faktur tujuan tanpa pembulatan.');
  }
  return scaled / denominator;
}

function validate(input: BalanceInput, commit: boolean) {
  const date = new Date(input.date + 'T00:00:00.000Z');
  if (!Number.isFinite(date.getTime()) || jakartaDateKey(date) !== input.date || input.date > jakartaDateKey(new Date())) {
    throw new BadRequestException('Pilih tanggal transaksi WIB yang sah hingga hari ini.');
  }
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || !input.reason?.trim()) {
    throw new BadRequestException('Isi nominal positif dan alasan transaksi.');
  }
  if (input.kind === 'refund') {
    if (!input.method || input.targetInvoiceId !== undefined || (commit && input.confirmed !== true)) {
      throw new BadRequestException('Pilih metode dan konfirmasi bahwa dana sudah dikembalikan.');
    }
  } else if (input.kind !== 'apply' || !input.targetInvoiceId || input.method !== undefined) {
    throw new BadRequestException('Pilih faktur tujuan untuk memakai saldo.');
  }
  if (commit && !input.reviewVersion) throw new BadRequestException('Periksa pratinjau sebelum menyimpan.');
  return date;
}

function scope(user: CurrentUserData) {
  return { businessId: user.businessId, business: { userId: user.userId }, customer: { businessId: user.businessId } };
}

@Injectable()
export class CustomerBalanceService {
  constructor(private db: PrismaService, private payments: PaymentsService) {}

  async list(user: CurrentUserData) {
    const invoices = await this.db.invoice.findMany({
      where: { ...scope(user), status: { not: 'draft' } }, select: invoiceSelect, orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
    });
    const targets = new Map<string, { invoiceId: string; invoiceNumber: string; remaining: number | string;
      currencyMinorUnit: number; issueDate: string }[]>();
    const key = (row: Invoice) => row.customerId + ':' + row.currencyCode;
    const balances = invoices.map(row => ({ row, ...getInvoiceBalance(row) }));
    for (const { row, remaining } of balances) {
      if (!remaining || row.status === 'paid' || row._count.paymentLinks) continue;
      const items = targets.get(key(row)) ?? [];
      items.push({ invoiceId: row.id, invoiceNumber: row.invoiceNumber, remaining: documentAmount(remaining),
        currencyMinorUnit: row.currencyMinorUnit, issueDate: jakartaDateKey(row.issueDate) });
      targets.set(key(row), items);
    }
    return balances.flatMap(({ row, overpaid }) => {
      const history = row.balanceUses.filter(use => use.businessId === row.businessId && use.currencyCode === row.currencyCode);
      if (!overpaid && !history.length) return [];
      return [{ invoiceId: row.id, invoiceNumber: row.invoiceNumber, customerId: row.customerId, customerName: row.customer.name,
        currencyCode: row.currencyCode, currencyMinorUnit: row.currencyMinorUnit, available: documentAmount(overpaid),
        pendingPosting: row._count.paymentLinks > 0, earliestDate: earliestDate(row),
        targets: overpaid ? targets.get(key(row)) ?? [] : [], history: history.map(proof) }];
    });
  }

  async review(user: CurrentUserData, sourceInvoiceId: string, input: BalanceInput, commit: boolean) {
    const date = validate(input, commit);
    const { businessId, userId } = user;
    const { kind, method, targetInvoiceId, reason } = input;
    const requestId = input.requestId.toLowerCase();
    const amount = BigInt(input.amount);
    const selection = [businessId, userId, sourceInvoiceId, kind, method, targetInvoiceId, input.amount, input.date, reason];
    const payloadHash = hash([selection, input.reviewVersion]);
    return this.db.$transaction(async tx => {
      if (commit) {
        const prior = await tx.customerBalanceUse.findUnique({
          where: { businessId_requestId: { businessId, requestId } }, select: { ...historySelect, payloadHash: true },
        });
        if (prior) {
          if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi saldo sudah digunakan untuk transaksi berbeda.');
          return proof(prior);
        }
      }
      const source = await tx.invoice.findFirst({
        where: { ...scope(user), id: sourceInvoiceId, status: { not: 'draft' } }, select: invoiceSelect,
      });
      if (!source) throw new NotFoundException('Faktur asal tidak ditemukan.');
      requireNoPendingPayment(source._count.paymentLinks);
      await assertPeriodOpen(tx, businessId, date);
      if (input.date < earliestDate(source)) throw new ConflictException('Tanggal mendahului terbentuknya saldo atau transaksi saldo terakhir.');
      const available = getInvoiceBalance(source).overpaid;
      if (amount > available) throw new ConflictException('Nominal melebihi saldo pelanggan yang tersedia.');

      const target = targetInvoiceId && targetInvoiceId !== sourceInvoiceId ? await tx.invoice.findFirst({
        where: { ...scope(user), id: targetInvoiceId, customerId: source.customerId, currencyCode: source.currencyCode,
          status: { in: ['sent', 'partial'] } }, select: invoiceSelect,
      }) : null;
      if (kind === 'apply' && !target) throw new NotFoundException('Faktur tujuan pelanggan dengan mata uang yang sama tidak ditemukan.');
      if (target) {
        requireNoPendingPayment(target._count.paymentLinks);
        if (input.date < jakartaDateKey(target.issueDate)) throw new BadRequestException('Tanggal mendahului penerbitan faktur tujuan.');
      }
      const targetAmount = target ? convert(amount, source.currencyMinorUnit, target.currencyMinorUnit) : 0n;
      const remaining = target ? getInvoiceBalance(target).remaining : 0n;
      if (targetAmount > remaining) throw new ConflictException('Nominal melebihi sisa tagihan faktur tujuan.');
      const preview = {
        availableBefore: documentAmount(available), availableAfter: documentAmount(available - amount),
        targetInvoiceNumber: target?.invoiceNumber ?? null, targetMinorUnit: target?.currencyMinorUnit ?? null,
        targetAmount: target ? Number(targetAmount) : null, targetBefore: target ? documentAmount(remaining) : null,
        targetAfter: target ? documentAmount(remaining - targetAmount) : null,
      };
      const reviewVersion = hash([selection, preview, source.customerId, source.customer.name, source.invoiceNumber,
        source.currencyCode, source.currencyMinorUnit, source.balanceUses.map(use => use.id),
        source.payments.map(p => p.id).sort(), target?.payments.map(p => p.id).sort()]);
      if (!commit) return { ...preview, reviewVersion };
      if (input.reviewVersion !== reviewVersion) throw new ConflictException('Saldo atau faktur berubah. Tinjau ulang transaksi.');

      const payment = target ? await this.payments.recordInTransaction(tx, businessId, target.id, {
        method: 'other', amount: Number(targetAmount), date: date.toISOString(), note: 'Saldo pelanggan dari ' + source.invoiceNumber,
      }, userId) : null;
      const use = await tx.customerBalanceUse.create({ data: {
        businessId, sourceInvoiceId, requestId, payloadHash, kind, method, date, reason, actorName: user.email,
        currencyCode: source.currencyCode, amount, targetPaymentId: payment?.id,
      }, select: historySelect });
      await tx.auditLog.create({ data: { businessId, userId, action: kind, resource: 'customer-balance', resourceId: use.id,
        changes: JSON.stringify({ sourceInvoiceId, targetInvoiceId, targetPaymentId: payment?.id, amount: input.amount,
          currencyCode: source.currencyCode, date: input.date, method, reason, proofNumber: balanceProofNumber(use.id) }) } });
      return proof(use);
    });
  }
}
