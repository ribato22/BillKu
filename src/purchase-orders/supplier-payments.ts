import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, PurchaseOrder } from '@prisma/client';
import { jakartaDateKey, jakartaDay } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { documentAmount } from '../payments/payment-receipt';
import { requireUnmatched } from '../payments/bank-record-lock';
import { assertCashAccount } from '../payments/cash-account';
import { checkCashOutflow } from '../payments/cash-outflow';
import { CorrectSupplierPaymentDto, SupplierPaymentDto } from './dto';

export function purchaseDay(value: string) {
  const date = new Date(value + 'T00:00:00+07:00');
  if (!Number.isFinite(date.getTime()) || jakartaDateKey(date) !== value) {
    throw new BadRequestException('Tanggal pembelian tidak valid.');
  }
  return date;
}

export const supplierPayments = {
  // Fold each installment before its signed changes, even if they share a date.
  orderBy: { revision: { sort: 'asc', nulls: 'first' } },
  select: { id: true, amount: true, kind: true, date: true, note: true, actorName: true, cashAccountId: true,
    correctsPaymentId: true, revision: true, createdAt: true, requestId: true },
} satisfies Prisma.SupplierPaymentFindManyArgs;

type Payment = Prisma.SupplierPaymentGetPayload<{ select: typeof supplierPayments.select }>;

export function paymentHistory(payments: Payment[]) {
  const snapshots = new Map<string, { amount: bigint; date: Date; revision: number }>();
  for (const row of payments) {
    if (row.kind === 'installment') {
      snapshots.set(row.id, { amount: row.amount, date: row.date, revision: 0 });
    } else if (row.correctsPaymentId) {
      const prior = snapshots.get(row.correctsPaymentId)!;
      const next = { amount: prior.amount + row.amount, date: row.date, revision: row.revision! };
      // Keep a snapshot at this revision as well as the latest state of the original.
      snapshots.set(row.id, next);
      snapshots.set(row.correctsPaymentId, next);
    }
  }
  return payments.sort((a, b) => jakartaDay(b.date) - jakartaDay(a.date) ||
    b.createdAt.getTime() - a.createdAt.getTime() || (b.revision ?? 0) - (a.revision ?? 0) || b.id.localeCompare(a.id)
  ).map(({ createdAt, requestId, ...row }) => {
    const current = snapshots.get(row.id);
    return {
      ...row, amount: documentAmount(row.amount), revision: current?.revision ?? null,
      previousAmount: row.correctsPaymentId && current ? documentAmount(current.amount - row.amount) : undefined,
      actualAmount: current && documentAmount(current.amount), lastChangeDate: current?.date,
    };
  });
}

function expectedBalance(value: string | number) {
  if (typeof value === 'string' ? !/^(0|[1-9]\d{0,18})$/.test(value) : !Number.isSafeInteger(value) || value < 0) {
    throw new BadRequestException('Saldo pembelian tidak valid.');
  }
  return BigInt(value);
}

// Attribution can change later. Compare retries to the original request, not
// the payment's current account. Receipts before this feature had no account.
export async function verifySupplierAccountRetry(
  tx: Prisma.TransactionClient, businessId: string, auditId: string, cashAccountId?: string,
) {
  const event = await tx.auditLog.findFirst({ where: { id: auditId, businessId }, select: { changes: true } });
  const original = event?.changes ? JSON.parse(event.changes).cashAccountId : undefined;
  if (original !== cashAccountId) throw new ConflictException('Referensi sudah dipakai dengan rekening berbeda.');
}

// Both amounts change in the same transaction as the receipt or payment.
// A stale payment or a correction below the paid amount must roll everything back.
export async function setBalance(tx: Prisma.TransactionClient, order: PurchaseOrder, receivedAmount: bigint, paidAmount: bigint) {
  if (receivedAmount < paidAmount || paidAmount < 0n) {
    throw new ConflictException('Nilai barang setelah koreksi lebih kecil dari pembayaran pemasok yang sudah dicatat.');
  }
  const result = await tx.purchaseOrder.updateMany({
    where: { id: order.id, businessId: order.businessId, receivedAmount: order.receivedAmount, paidAmount: order.paidAmount },
    data: { receivedAmount, paidAmount },
  });
  if (!result.count) throw new ConflictException('Saldo pembelian berubah. Muat ulang pesanan.');
}

type ReceiptChange = {
  order: PurchaseOrder;
  actor: { id: string; email: string };
  amount: bigint;
  date: Date;
  kind: 'cash' | 'correction';
  cashAccountId?: string;
  sourceId: string;
  note: string | null;
};

export async function applyReceiptAmount(tx: Prisma.TransactionClient, change?: ReceiptChange) {
  // A replay, a pre-migration correction, or a complimentary delivery has no new financial effect.
  if (!change?.amount) return;
  const { order, actor, amount, date, kind, sourceId, note } = change;
  const cash = order.paymentTerms === 'cash';
  if (cash) await checkCashOutflow(tx, order.businessId, change.cashAccountId, amount, order.currencyMinorUnit);
  await setBalance(tx, order, order.receivedAmount + amount, cash ? order.paidAmount + amount : order.paidAmount);
  if (cash) {
    await tx.supplierPayment.create({ data: {
      purchaseOrderId: order.id, requestId: kind + ':' + sourceId, kind, amount, date, note,
      actorId: actor.id, actorName: actor.email, cashAccountId: change.cashAccountId,
    } });
  }
}

export async function recordInstallment(
  tx: Prisma.TransactionClient, businessId: string, id: string, dto: SupplierPaymentDto,
) {
  const expectedRemainingAmount = expectedBalance(dto.expectedRemainingAmount);
  if (!Number.isSafeInteger(dto.amount) || dto.amount < 1 || expectedRemainingAmount < 1n) {
    throw new BadRequestException('Nominal pembayaran atau saldo tidak valid.');
  }
  const order = await tx.purchaseOrder.findFirst({
    where: { id, businessId }, include: { business: { select: { user: { select: { id: true, email: true } } } } },
  });
  if (!order) throw new NotFoundException('Pesanan pembelian tidak ditemukan.');
  const actor = order.business.user;
  const amount = BigInt(dto.amount);
  const requestId = 'installment:' + businessId + ':' + dto.requestId.toLowerCase();
  const auditId = 'pay-supplier:' + requestId;
  const note = dto.note?.trim() || null;
  const now = new Date(Date.now());
  const date = dto.date == null ? now : purchaseDay(dto.date);
  const prior = await tx.supplierPayment.findUnique({ where: { requestId } });
  if (prior) {
    if (prior.purchaseOrderId !== id || prior.amount !== amount || prior.note !== note ||
        prior.expectedRemainingAmount !== expectedRemainingAmount ||
        (dto.date != null && jakartaDateKey(prior.date) !== dto.date)) {
      throw new ConflictException('Referensi pembayaran pemasok ini sudah digunakan.');
    }
    await verifySupplierAccountRetry(tx, businessId, auditId, dto.cashAccountId);
    return;
  }
  if (jakartaDateKey(date) < jakartaDateKey(order.orderDate) || date > now) {
    throw new BadRequestException('Tanggal pembayaran harus antara tanggal pesanan dan hari ini.');
  }
  await assertPeriodOpen(tx, businessId, date);
  await assertCashAccount(tx, businessId, order.currencyCode, date, dto.cashAccountId);
  if (order.paymentTerms !== 'credit' || order.receivedAmount - order.paidAmount !== expectedRemainingAmount ||
      amount > expectedRemainingAmount) {
    throw new ConflictException('Saldo pembelian berubah atau pembayaran melebihi utang. Periksa kembali pesanan.');
  }
  await checkCashOutflow(tx, businessId, dto.cashAccountId, amount, order.currencyMinorUnit);
  await setBalance(tx, order, order.receivedAmount, order.paidAmount + amount);
  const payment = await tx.supplierPayment.create({ data: {
    purchaseOrderId: id, requestId, kind: 'installment', amount, expectedRemainingAmount,
    date, note, actorId: actor.id, actorName: actor.email, cashAccountId: dto.cashAccountId,
  } });
  await tx.auditLog.create({ data: {
    id: auditId, businessId, userId: actor.id, action: 'pay-supplier', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ paymentId: payment.id, amount: dto.amount, currencyCode: order.currencyCode, date, note,
      cashAccountId: dto.cashAccountId }),
  } });
}

export async function correctInstallment(
  tx: Prisma.TransactionClient, businessId: string, id: string, paymentId: string, dto: CorrectSupplierPaymentDto,
) {
  const expectedRemainingAmount = expectedBalance(dto.expectedRemainingAmount);
  const reason = dto.reason?.trim();
  if (!reason || reason.length > 300 || !Number.isSafeInteger(dto.actualAmount) || dto.actualAmount < 0 ||
      !Number.isInteger(dto.expectedRevision) || dto.expectedRevision < 0 || dto.expectedRevision > 2147483646) {
    throw new BadRequestException('Periksa nominal cicilan, revisi dan alasan koreksi.');
  }
  const date = purchaseDay(dto.date);
  const payment = await tx.supplierPayment.findFirst({
    where: { id: paymentId, purchaseOrderId: id, purchaseOrder: { businessId } },
    include: {
      purchaseOrder: { include: { business: { select: { user: { select: { id: true, email: true } } } } } },
      corrections: { where: { purchaseOrderId: id }, orderBy: { revision: 'asc' }, select: { amount: true, date: true } },
    },
  });
  if (!payment) throw new NotFoundException('Pembayaran pemasok tidak ditemukan.');
  const { purchaseOrder: order, corrections } = payment;
  if (order.paymentTerms !== 'credit' || payment.kind !== 'installment') {
    throw new ConflictException('Pilih cicilan awal pada pesanan tempo untuk dikoreksi.');
  }

  // Reconstruct the amount *at the requested revision*. An exact retry must
  // still succeed after another correction or cancellation, without reposting.
  const previous = corrections.slice(0, dto.expectedRevision).reduce((sum, row) => sum + row.amount, payment.amount);
  const delta = BigInt(dto.actualAmount) - previous;
  const requestId = 'installment-correction:' + businessId + ':' + dto.requestId.toLowerCase();
  const revision = dto.expectedRevision + 1;
  const prior = await tx.supplierPayment.findUnique({ where: { requestId } });
  if (prior) {
    if (prior.purchaseOrderId !== id || prior.correctsPaymentId !== paymentId || prior.revision !== revision ||
        prior.amount !== delta || prior.expectedRemainingAmount !== expectedRemainingAmount ||
        prior.note !== reason || prior.date.getTime() !== date.getTime()) {
      throw new ConflictException('Referensi koreksi cicilan ini sudah digunakan.');
    }
    return;
  }
  if (corrections.length !== dto.expectedRevision || previous <= 0n ||
      order.receivedAmount - order.paidAmount !== expectedRemainingAmount) {
    throw new ConflictException('Cicilan atau saldo pembelian berubah. Muat ulang pesanan.');
  }
  if (!delta || delta > expectedRemainingAmount || order.paidAmount + delta < 0n) {
    throw new ConflictException('Nominal baru harus berbeda dan tidak boleh melebihi utang yang dapat dibayar.');
  }
  await requireUnmatched(tx, businessId, 'supplierPayment', paymentId);
  const lastDate = corrections.at(-1)?.date ?? payment.date;
  if (jakartaDay(date) < jakartaDay(lastDate) || date.getTime() > Date.now()) {
    throw new BadRequestException('Tanggal koreksi harus antara tanggal terakhir cicilan dan hari ini.');
  }
  // The original payment stays unchanged. Only the signed delta posts on this date.
  await assertPeriodOpen(tx, businessId, date);
  await assertCashAccount(tx, businessId, order.currencyCode, date, payment.cashAccountId);
  await checkCashOutflow(tx, businessId, payment.cashAccountId, delta, order.currencyMinorUnit);
  const actor = order.business.user;
  await setBalance(tx, order, order.receivedAmount, order.paidAmount + delta);
  const row = await tx.supplierPayment.create({ data: {
    purchaseOrderId: id, requestId, correctsPaymentId: paymentId, revision,
    kind: dto.actualAmount ? 'installment_correction' : 'installment_cancellation',
    amount: delta, expectedRemainingAmount, date, note: reason, actorId: actor.id, actorName: actor.email,
  } });
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'correct-supplier-payment', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ paymentId, correctionId: row.id, revision, previousAmount: documentAmount(previous),
      actualAmount: dto.actualAmount, currencyCode: order.currencyCode, date, reason }),
  } });
}
