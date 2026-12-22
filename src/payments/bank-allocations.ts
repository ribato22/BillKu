import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDay } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { getInvoiceBalance } from '../invoices/invoice-balance';
import { requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { matchAuditId } from './bank-correction';
import { checkSource, depositSources, sourceWarning } from './bank-source';
import { allocationExcess, bankDates, digest, EntryWithReceipt, entryVersion, inInvoiceUnits, Invoice, invoiceSelect, matchesManualTransfer, rowView, withReceipt } from './bank-match';
import { documentAmount } from './payment-receipt';
import type { PaymentsService } from './payments.service';

type Tx = Prisma.TransactionClient;
export type AllocationInput = {
  allocations: { invoiceId: string; amount: number }[];
  excessInvoiceId?: string;
  expectedVersion: string;
  reviewVersion?: string;
  sourceVersion?: string;
  reason?: string;
};

const max = BigInt(Number.MAX_SAFE_INTEGER);
const stale = () => new ConflictException('Data mutasi atau faktur berubah. Muat ulang dan periksa pembagian transfer.');
const eligible = (row: EntryWithReceipt) => row.direction === 'incoming' && !row.invoiceId && !row.paymentId && !row.recordId &&
  row.recordKind !== 'receipts';

function beforeAllocation(row: EntryWithReceipt, invoice: Invoice) {
  const previous = row.allocations.find(a => a.invoiceId === invoice.id);
  const without = previous ? { ...invoice, payments: invoice.payments.filter(p => p.id !== previous.paymentId) } : invoice;
  return { previous, available: getInvoiceBalance(without).remaining };
}

export async function allocationCandidates(tx: Tx, row: EntryWithReceipt, query: string) {
  if (!eligible(row)) return [];
  if (typeof query !== 'string' || query.length > 128) throw new BadRequestException('Kata pencarian terlalu panjang.');
  const term = query.trim();
  const { businessId, currencyCode } = row;
  const invoices = await tx.invoice.findMany({
    where: { businessId, currencyCode, customer: { businessId }, paymentLinks: { none: { pendingPayment: { processedAt: null } } },
      OR: [{ status: { in: ['sent', 'partial'] } }, { id: { in: row.allocations.map(a => a.invoiceId) } }],
      ...(term && { AND: [{ OR: [{ invoiceNumber: { contains: term } }, { customer: { name: { contains: term } } },
        { id: { in: row.allocations.map(a => a.invoiceId) } }] }] }) },
    select: invoiceSelect, orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
  });
  return invoices.flatMap(invoice => {
    const { available } = beforeAllocation(row, invoice);
    const digits = invoice.currencyMinorUnit;
    if (digits < 0 || digits > 9 || row.currencyMinorUnit < 0 || row.currencyMinorUnit > 9) return [];
    const step = 10n ** BigInt(Math.max(0, row.currencyMinorUnit - digits));
    const factor = 10n ** BigInt(Math.max(0, digits - row.currencyMinorUnit));
    // Cap at the largest representable posting. Never round a submitted amount.
    const capacity = (available < max ? available : max) / factor * step;
    if (!capacity) return [];
    return [{ invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, customerId: invoice.customerId,
      customerName: invoice.customer.name, available: documentAmount(capacity), step: Number(step),
      canReceiveExcess: available % factor === 0n && available + factor <= max && capacity < row.amount }];
  });
}

function validate(row: EntryWithReceipt, input: AllocationInput, commit: boolean) {
  const { allocations, expectedVersion, reason, reviewVersion, excessInvoiceId } = input;
  if (!Array.isArray(allocations) || allocations.length === 1 || allocations.length > 20 ||
      typeof expectedVersion !== 'string' || !/^\d{1,10}\.[a-f0-9]{64}$/.test(expectedVersion) ||
      (commit && (typeof reviewVersion !== 'string' || !/^[a-f0-9]{64}$/.test(reviewVersion))) ||
      (reason !== undefined && (typeof reason !== 'string' || reason.length > 500))) {
    throw new BadRequestException('Pilih 2–20 faktur dan periksa pratinjau pembagian.');
  }
  const amounts = new Map<string, number>();
  let total = 0n;
  for (const item of allocations) {
    if (!item || typeof item.invoiceId !== 'string' || !item.invoiceId.trim() || item.invoiceId.length > 128 ||
        amounts.has(item.invoiceId) || !Number.isSafeInteger(item.amount) || item.amount < 1) {
      throw new BadRequestException('Setiap faktur hanya boleh dipilih sekali dengan nominal positif.');
    }
    amounts.set(item.invoiceId, item.amount);
    total += BigInt(item.amount);
  }
  if (excessInvoiceId !== undefined) {
    if (!amounts.has(excessInvoiceId) || total >= row.amount || row.amount > max) {
      throw new BadRequestException('Pilih satu faktur dalam pembagian untuk menyimpan sisa transfer sebagai saldo pelanggan.');
    }
  } else if (amounts.size && total !== row.amount) {
    throw new BadRequestException('Jumlah pembagian harus tepat sama dengan nilai transfer.');
  }
  return { amounts, surplus: excessInvoiceId === undefined ? 0 : Number(row.amount - total) };
}

async function review(tx: Tx, row: EntryWithReceipt, amounts: Map<string, number>, surplus: number, excessInvoiceId?: string) {
  if (!eligible(row) || (!amounts.size && !row.allocations.length)) throw stale();
  await assertPeriodOpen(tx, row.businessId, row.date);
  if (amounts.size) (await bankDates(tx, row)).requireValid();
  const ids = [...new Set([...amounts.keys(), ...row.allocations.map(a => a.invoiceId)])].sort();
  const { businessId, currencyCode } = row;
  const invoices = await tx.invoice.findMany({ where: { id: { in: ids }, businessId, customer: { businessId } },
    select: invoiceSelect, orderBy: { id: 'asc' } });
  if (invoices.length !== ids.length) throw new NotFoundException('Faktur tidak ditemukan.');
  const customers = new Set<string>();
  const lines = [];
  for (const invoice of invoices) {
    const { id: invoiceId, invoiceNumber, currencyMinorUnit } = invoice;
    const { previous, available } = beforeAllocation(row, invoice);
    const applied = amounts.get(invoiceId) ?? 0;
    const excess = invoiceId === excessInvoiceId ? surplus : 0;
    const amount = applied + excess;
    if (amount) customers.add(invoice.customerId);
    if (customers.size > 1) throw new BadRequestException('Pilih faktur dari satu pelanggan yang sama.');
    if (invoice.status === 'draft' || invoice.currencyCode !== currencyCode || (!previous && invoice.status === 'paid')) throw stale();
    requireNoPendingPayment(invoice.paymentLinks.length);
    const previousAmount = Number(previous?.amount ?? 0);
    const previousExcess = previous ? allocationExcess(row, previous) : 0;
    const unchanged = amount === previousAmount && excess === previousExcess;
    const receiptEffect = !previous ? 'create' : !amount ? 'cancel' : unchanged ? 'keep' : 'replace';
    const balance = getInvoiceBalance(invoice);
    if (previous) {
      const payment = invoice.payments.find(p => p.id === previous.paymentId);
      if (!payment || payment.gatewayLinkId || payment.bankEntry || payment.bankAllocation?.entryId !== row.id ||
          payment.method !== 'transfer' || payment.currencyCode !== currencyCode || jakartaDay(payment.date) !== jakartaDay(row.date) ||
          payment.amount !== inInvoiceUnits({ ...row, amount: previous.amount }, invoice)) throw stale();
      if (receiptEffect !== 'keep') {
        if (invoice.balanceUses.length) throw new ConflictException('Saldo lebih dari pembayaran ini sudah digunakan.');
        const refunds = await tx.salesReturn.aggregate({ where: { invoiceId, businessId, reversedAt: null }, _sum: { refundAmount: true } });
        if ((refunds._sum.refundAmount ?? 0n) > balance.totalPaid - payment.amount) {
          throw new ConflictException('Pembayaran ini sudah dipakai untuk pengembalian dana pelanggan.');
        }
      }
    }
    const posting = amount ? inInvoiceUnits({ ...row, amount: BigInt(amount) }, invoice) : 0n;
    if (posting === null || posting > max || (!excess && posting > available && receiptEffect !== 'keep')) {
      throw new ConflictException('Nominal melebihi sisa tagihan atau tidak sesuai presisi mata uang.');
    }
    // The transfer and the invoice may have different minor units. Require an exact payoff
    // in the original invoice units before adding the surplus to the same receipt.
    if (excess && !unchanged && (posting <= available || inInvoiceUnits({ ...row, amount: BigInt(applied) }, invoice) !== available)) {
      throw new ConflictException('Lunasi faktur yang dipilih sebelum menyimpan kelebihan transfer sebagai saldo pelanggan.');
    }
    const fullDeposit = inInvoiceUnits(row, invoice);
    if (posting && receiptEffect !== 'keep' && invoice.payments.some(p =>
      matchesManualTransfer(row, posting, p) || (fullDeposit !== null && matchesManualTransfer(row, fullDeposit, p)))) {
      throw new ConflictException('Ada transfer manual dengan nominal sama pada tanggal berdekatan di ' + invoiceNumber + '. Periksa kuitansi terlebih dahulu.');
    }
    lines.push({ invoiceId, invoiceNumber, customerName: invoice.customer.name, currencyMinorUnit, previousAmount, amount,
      remainingBefore: documentAmount(balance.remaining),
      remainingAfter: documentAmount(receiptEffect === 'keep' ? balance.remaining : excess ? 0n : available - posting), receiptEffect,
      ...(previousExcess > 0 && { previousExcess }), ...(excess > 0 && { excess, expectedRemaining: Number(available) }),
      posting: Number(posting), customerId: invoice.customerId });
  }
  if (lines.every(line => line.receiptEffect === 'keep')) throw new BadRequestException('Belum ada perubahan pembagian.');
  return lines;
}

export async function allocate(tx: Tx, payments: PaymentsService, row: EntryWithReceipt, user: CurrentUserData,
  input: AllocationInput, commit: boolean | 'check') {
  const { amounts, surplus } = validate(row, input, !!commit);
  const { businessId, userId } = user;
  const { id, matchVersion } = row;
  const reason = input.reason?.trim();
  const signature = digest([input.expectedVersion, [...amounts].sort(([a], [b]) => a.localeCompare(b)), input.reviewVersion, reason,
    ...(input.excessInvoiceId ? [input.excessInvoiceId] : []), ...(input.sourceVersion ? [{ sourceVersion: input.sourceVersion }] : [])]);
  if (entryVersion(row) !== input.expectedVersion) {
    if (commit && Number(input.expectedVersion.split('.')[0]) + 1 === matchVersion) {
      const prior = await tx.auditLog.findFirst({ where: { id: matchAuditId(id, matchVersion), businessId, userId,
        resource: 'bank-reconciliation', resourceId: id }, select: { changes: true } });
      if (prior?.changes && JSON.parse(prior.changes).allocationSignature === signature) return rowView(row);
    }
    throw stale();
  }
  const lines = await review(tx, row, amounts, surplus, input.excessInvoiceId);
  const reviewVersion = digest([input.expectedVersion, lines]);
  const warning = amounts.size ? sourceWarning(await depositSources(tx, row), reviewVersion) : undefined;
  if (!commit) return { reviewVersion, lines, ...(warning && { sourceWarning: warning }) };
  if (reviewVersion !== input.reviewVersion) throw stale();
  checkSource(warning, input.sourceVersion);
  const correcting = row.allocations.length !== 0;
  if (correcting && !reason) throw new BadRequestException('Isi alasan koreksi pembagian transfer.');
  if (commit === 'check') return rowView(row);
  const claimed = await tx.bankStatementEntry.updateMany({ where: { id, businessId, matchVersion, invoiceId: null, recordId: null },
    data: { matchVersion: { increment: 1 } } });
  if (!claimed.count) throw stale();
  for (const line of lines) {
    if (line.receiptEffect === 'keep') continue;
    const { invoiceId, invoiceNumber, amount, posting } = line;
    if (line.previousAmount) {
      const removed = await tx.bankAllocation.delete({ where: { entryId_invoiceId: { entryId: id, invoiceId } } });
      await payments.cancelInTransaction(tx, businessId, invoiceId, removed.paymentId, user, { reason: reason! });
    }
    if (amount) {
      const payment = await payments.recordInTransaction(tx, businessId, invoiceId,
        { date: row.date.toISOString(), amount: posting, method: 'transfer',
          ...(line.excess && { saveExcess: true, expectedRemaining: line.expectedRemaining }) }, userId);
      await tx.bankAllocation.create({ data: { entryId: id, invoiceId, invoiceNumber, amount, paymentId: payment.id } });
    }
  }
  const mode = !correcting ? 'allocate' : amounts.size ? 'reallocate' : 'unallocate';
  const changes = { mode, reason, allocationSignature: signature,
    ...(input.sourceVersion && { sourceVersion: input.sourceVersion }),
    lines: lines.map(({ invoiceNumber, previousAmount, amount, previousExcess, excess, receiptEffect }) =>
      ({ invoiceNumber, previousAmount, amount, previousExcess, excess, receiptEffect })) };
  await tx.auditLog.create({ data: { id: matchAuditId(id, matchVersion + 1), businessId, userId, action: correcting ? 'correct' : 'match',
    resource: 'bank-reconciliation', resourceId: id, changes: JSON.stringify(changes) } });
  return rowView(await tx.bankStatementEntry.findUniqueOrThrow({ where: { id, businessId }, include: withReceipt }));
}
