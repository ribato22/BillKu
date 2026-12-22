import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CurrentUserData } from '../auth/decorators';
import { jakartaDay } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { getInvoiceBalance } from '../invoices/invoice-balance';
import { requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { bankDates, choices, digest, EntryWithReceipt, entryVersion, Invoice, invoiceSelect, inInvoiceUnits, matchAuditId, rowView, withReceipt } from './bank-match';
import { checkSource, depositSources, sourceWarning } from './bank-source';
import { PaymentsService } from './payments.service';
import { documentAmount, receiptAccessSelect, visibleReceiptId } from './payment-receipt';

export type CorrectionMode = 'unlink' | 'relink' | 'move';
export interface CorrectionInput {
  saveExcess?: boolean; expectedRemaining?: number; nearbyVersion?: string; sourceVersion?: string;
  expectedVersion: string; mode: CorrectionMode; invoiceId?: string; paymentId?: string; reason?: string; reviewVersion?: string;
}
type Effect = 'keep' | 'cancel' | 'cancelled' | 'create';
type Tx = Prisma.TransactionClient;
const stale = () => new ConflictException('Rincian berubah. Muat ulang mutasi dan periksa kembali kedua faktur.');

function side(invoice: Invoice, after: bigint, receiptEffect: Effect, receiptPublicId: string | null) {
  return { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, currencyCode: invoice.currencyCode,
    currencyMinorUnit: invoice.currencyMinorUnit, remainingBefore: documentAmount(getInvoiceBalance(invoice).remaining),
    remainingAfter: documentAmount(after), receiptEffect, receiptPublicId };
}

function validate(input: CorrectionInput, commit: boolean) {
  if (!input || !['unlink', 'relink', 'move'].includes(input.mode) ||
      typeof input.expectedVersion !== 'string' || !/^\d{1,10}\.[0-9a-f]{64}$/.test(input.expectedVersion)) {
    throw new BadRequestException('Pilih jenis koreksi dan muat versi mutasi yang sah.');
  }
  const validId = (v: unknown) => typeof v === 'string' && !!v.trim() && v.length <= 128;
  if (input.nearbyVersion !== undefined && (input.mode !== 'move' || input.paymentId !== undefined ||
      typeof input.nearbyVersion !== 'string' || !/^[0-9a-f]{64}$/.test(input.nearbyVersion))) {
    throw new BadRequestException('Periksa transfer pada tanggal berdekatan sebelum mencatat pembayaran baru.');
  }
  if (input.saveExcess === true ? (input.mode !== 'move' || input.paymentId !== undefined ||
      !Number.isSafeInteger(input.expectedRemaining) || input.expectedRemaining! < 1) :
      ((input.saveExcess !== undefined && input.saveExcess !== false) || input.expectedRemaining !== undefined)) {
    throw new BadRequestException('Periksa persetujuan saldo dan sisa tagihan tujuan.');
  }
  if ((input.mode === 'unlink' && (input.invoiceId !== undefined || input.paymentId !== undefined)) ||
      (input.mode !== 'unlink' && !validId(input.invoiceId)) || (input.mode === 'relink' && !validId(input.paymentId)) ||
      (input.paymentId !== undefined && !validId(input.paymentId))) {
    throw new BadRequestException('Pilihan faktur atau pembayaran tidak sesuai dengan jenis koreksi.');
  }
  if ((input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > 500)) ||
      (commit && (!input.reason?.trim() || typeof input.reviewVersion !== 'string' || !/^[0-9a-f]{64}$/.test(input.reviewVersion)))) {
    throw new BadRequestException('Periksa pratinjau dan isi alasan koreksi, maksimal 500 karakter.');
  }
}

export { matchAuditId };

async function invoiceFor(tx: Tx, businessId: string, id: string) {
  const invoice = await tx.invoice.findFirst({ where: { id, businessId, customer: { businessId } }, select: invoiceSelect });
  if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
  return invoice;
}

async function reversedReceipt(tx: Tx, row: EntryWithReceipt) {
  // Before versioning, an entry could only be matched once. A deleted payment's ID survives in the match audit.
  const record = await tx.auditLog.findFirst({ where: { businessId: row.businessId, resource: 'bank-reconciliation', resourceId: row.id,
    ...(row.matchVersion ? { id: matchAuditId(row.id, row.matchVersion) } : { action: 'match' }) }, select: { changes: true } });
  const paymentId: unknown = record?.changes ? JSON.parse(record.changes).paymentId : null;
  if (typeof paymentId !== 'string') return null;
  const archived = await tx.cancelledPayment.findFirst({ where: { id: paymentId, invoiceId: row.invoiceId!,
    invoice: { businessId: row.businessId } }, select: receiptAccessSelect });
  return visibleReceiptId(archived);
}

async function preview(tx: Tx, row: EntryWithReceipt, input: CorrectionInput) {
  if (!row.invoiceId || row.invoiceId === input.invoiceId) throw new ConflictException('Pilih mutasi yang sudah diproses dan faktur tujuan yang berbeda.');
  const keep = input.mode !== 'move';
  if (keep && (!row.paymentId || row.createdPayment)) throw new ConflictException('Jenis koreksi ini hanya tersedia untuk tautan ke pembayaran lama.');
  const original = await invoiceFor(tx, row.businessId, row.invoiceId);
  const previous = original.payments.find(p => p.id === row.paymentId);
  // A cross-date match can be released or relinked without changing the
  // original receipt. Never move cash from its own WIB day to the bank day.
  if (row.paymentId && (!previous || previous.gatewayLinkId || previous.method !== 'transfer' ||
      previous.currencyCode !== row.currencyCode || previous.amount !== inInvoiceUnits(row, original) ||
      (!keep && jakartaDay(previous.date) !== jakartaDay(row.date)))) {
    throw new ConflictException('Pembayaran asal tidak sesuai dengan transfer manual pada mutasi ini.');
  }
  if (!keep && previous && original.status === 'paid' && getInvoiceBalance(original).remaining > 0n) {
    throw new ConflictException('Rekonsiliasi saldo lama faktur asal sebelum mengoreksi pembayaran.');
  }
  if (!keep && previous) {
    requireNoPendingPayment(original.paymentLinks.length);
    if (original.balanceUses.length) throw new ConflictException('Saldo lebih dari pembayaran ini sudah digunakan.');
    const refunds = await tx.salesReturn.aggregate({ where: { businessId: row.businessId, invoiceId: row.invoiceId, reversedAt: null }, _sum: { refundAmount: true } });
    if ((refunds._sum.refundAmount ?? 0n) > getInvoiceBalance(original).totalPaid - previous.amount) {
      throw new ConflictException('Pembayaran asal sudah dipakai untuk pengembalian dana pelanggan.');
    }
  }
  const oldBalance = getInvoiceBalance(keep || !previous ? original : {
    ...original, payments: original.payments.filter(payment => payment.id !== previous.id),
  });
  const { overpaid } = getInvoiceBalance(original);
  const source = {
    ...side(original, oldBalance.remaining, !previous ? 'cancelled' : keep ? 'keep' : 'cancel',
      previous ? visibleReceiptId(previous) : await reversedReceipt(tx, row)),
    ...(overpaid !== oldBalance.overpaid && {
      excessBefore: documentAmount(overpaid), excessAfter: documentAmount(oldBalance.overpaid),
    }),
  };
  if (!input.invoiceId) return { source, target: null };
  const destination = await invoiceFor(tx, row.businessId, input.invoiceId);
  const selected = choices(row, destination, input.saveExcess).find(choice => choice.paymentId === (input.paymentId ?? null));
  if (!selected || selected.nearbyVersion !== input.nearbyVersion ||
      (input.saveExcess && (!selected.excess || selected.remaining !== input.expectedRemaining))) throw stale();
  (await bankDates(tx, row)).requireValid(selected.paymentDate);
  const existing = destination.payments.find(payment => payment.id === selected.paymentId);
  const remaining = getInvoiceBalance(destination).remaining;
  const target = {
    ...side(destination, existing ? remaining : selected.excess ? 0n : remaining - inInvoiceUnits(row, destination)!,
      existing ? 'keep' : 'create', visibleReceiptId(existing)),
    ...(selected.excess && { customerName: selected.customerName, excessBefore: 0, excessAfter: selected.excess,
      candidateVersion: selected.reviewVersion }),
  };
  return { source, target };
}

export async function correctBankEntry(tx: Tx, payments: PaymentsService, row: EntryWithReceipt, user: CurrentUserData, input: CorrectionInput, commit: boolean | 'check') {
  validate(input, !!commit);
  const { businessId, userId } = user;
  const signature = digest([input.expectedVersion, input.mode, input.invoiceId, input.paymentId, input.reviewVersion, input.reason?.trim(),
    ...(input.saveExcess ? [true, input.expectedRemaining] : []), ...(input.nearbyVersion ? [input.nearbyVersion] : []),
    ...(input.sourceVersion ? [{ sourceVersion: input.sourceVersion }] : [])]);
  const nextRevision = Number(input.expectedVersion.split('.')[0]) + 1;
  const auditId = matchAuditId(row.id, nextRevision);
  if (entryVersion(row) !== input.expectedVersion) {
    if (commit && nextRevision === row.matchVersion) {
      const audit = await tx.auditLog.findFirst({ where: { id: auditId, businessId, userId, resourceId: row.id,
        resource: 'bank-reconciliation', action: 'correct' }, select: { changes: true } });
      const saved = audit?.changes && JSON.parse(audit.changes);
      if (saved?.signature === signature && saved.resultVersion === entryVersion(row)) return rowView(row);
    }
    throw stale();
  }
  const reviewed = await preview(tx, row, input);
  const reviewVersion = digest([input.expectedVersion, input.mode, input.invoiceId, input.paymentId, reviewed,
    ...(input.nearbyVersion ? [input.nearbyVersion] : [])]);
  const warning = reviewed.target?.receiptEffect === 'create'
    ? sourceWarning(await depositSources(tx, row), reviewVersion) : undefined;
  if (!commit) return { ...reviewed, reviewVersion, ...(warning && { sourceWarning: warning }) };
  if (input.reviewVersion !== reviewVersion) throw stale();
  checkSource(warning, input.sourceVersion);
  if (commit === 'check') {
    // Linking an existing payment can leave a closed period untouched.
    if (reviewed.source.receiptEffect === 'cancel' || reviewed.target?.receiptEffect === 'create') {
      await assertPeriodOpen(tx, businessId, row.date);
    }
    return rowView(row);
  }
  // Claim the reviewed generation before any accounting change; every write rolls back if the target fails.
  const claimed = await tx.bankStatementEntry.updateMany({ where: { id: row.id, businessId, matchVersion: row.matchVersion,
    paymentId: row.paymentId, invoiceId: row.invoiceId }, data: { matchVersion: { increment: 1 } } });
  if (claimed.count !== 1) throw stale();
  const reason = input.reason!.trim();
  if (reviewed.source.receiptEffect === 'cancel') {
    await payments.cancelInTransaction(tx, businessId, row.invoiceId!, row.paymentId!, user, { reason });
  }
  let paymentId = input.paymentId ?? null;
  if (reviewed.target?.receiptEffect === 'create') {
    const amount = Number(inInvoiceUnits(row, reviewed.target));
    paymentId = (await payments.recordInTransaction(tx, businessId, input.invoiceId!,
      { date: row.date.toISOString(), amount, method: 'transfer',
        ...(input.saveExcess && { saveExcess: true, expectedRemaining: input.expectedRemaining }) }, userId)).id;
  }
  const updated = await tx.bankStatementEntry.update({ where: { id: row.id, businessId },
    data: { invoiceId: reviewed.target?.invoiceId ?? null, invoiceNumber: reviewed.target?.invoiceNumber ?? null,
      paymentId, createdPayment: reviewed.target?.receiptEffect === 'create' }, include: withReceipt });
  await tx.auditLog.create({ data: { id: auditId, businessId, userId, resource: 'bank-reconciliation', action: 'correct', resourceId: row.id,
    changes: JSON.stringify({ mode: input.mode, reason, sourceInvoiceId: row.invoiceId, sourcePaymentId: row.paymentId,
      sourceInvoiceNumber: reviewed.source.invoiceNumber, invoiceId: updated.invoiceId, invoiceNumber: updated.invoiceNumber,
      paymentId, createdPayment: updated.createdPayment, revision: updated.matchVersion,
      ...(input.nearbyVersion && { nearbyVersion: input.nearbyVersion }),
      ...(input.sourceVersion && { sourceVersion: input.sourceVersion }),
      ...(reviewed.target?.excessAfter && { excess: reviewed.target.excessAfter, currencyMinorUnit: reviewed.target.currencyMinorUnit }),
      sourceReceiptEffect: reviewed.source.receiptEffect, targetReceiptEffect: reviewed.target?.receiptEffect ?? null,
      signature, resultVersion: entryVersion(updated) }) } });
  return rowView(updated);
}
