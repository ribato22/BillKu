import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, PurchaseOrder } from '@prisma/client';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { SupplierPaymentDto } from './dto';

export function purchaseDay(value: string) {
  const date = new Date(value + 'T00:00:00+07:00');
  if (!Number.isFinite(date.getTime()) || jakartaDateKey(date) !== value) {
    throw new BadRequestException('Tanggal pembelian tidak valid.');
  }
  return date;
}

// Both amounts change in the same transaction as the receipt or payment.
// A stale payment or a correction below the paid amount must roll everything back.
async function setBalance(tx: Prisma.TransactionClient, order: PurchaseOrder, receivedAmount: bigint, paidAmount: bigint) {
  if (receivedAmount < paidAmount) {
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
  sourceId: string;
  note: string | null;
};

export async function applyReceiptAmount(tx: Prisma.TransactionClient, change?: ReceiptChange) {
  // A replay, a pre-migration correction, or a complimentary delivery has no new financial effect.
  if (!change?.amount) return;
  const { order, actor, amount, date, kind, sourceId, note } = change;
  const cash = order.paymentTerms === 'cash';
  await setBalance(tx, order, order.receivedAmount + amount, cash ? order.paidAmount + amount : order.paidAmount);
  if (cash) {
    await tx.supplierPayment.create({ data: {
      purchaseOrderId: order.id, requestId: kind + ':' + sourceId, kind, amount, date, note,
      actorId: actor.id, actorName: actor.email,
    } });
  }
}

export async function recordInstallment(
  tx: Prisma.TransactionClient, businessId: string, id: string, dto: SupplierPaymentDto,
) {
  const expected = dto.expectedRemainingAmount;
  if (!Number.isSafeInteger(dto.amount) || dto.amount < 1 ||
      (typeof expected === 'string' ? !/^[1-9]\d{0,18}$/.test(expected) : !Number.isSafeInteger(expected) || expected < 1)) {
    throw new BadRequestException('Nominal pembayaran atau saldo tidak valid.');
  }
  const order = await tx.purchaseOrder.findFirst({
    where: { id, businessId }, include: { business: { select: { user: { select: { id: true, email: true } } } } },
  });
  if (!order) throw new NotFoundException('Pesanan pembelian tidak ditemukan.');
  const actor = order.business.user;
  const amount = BigInt(dto.amount);
  const expectedRemainingAmount = BigInt(expected);
  const requestId = 'installment:' + businessId + ':' + dto.requestId.toLowerCase();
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
    return;
  }
  if (jakartaDateKey(date) < jakartaDateKey(order.orderDate) || date > now) {
    throw new BadRequestException('Tanggal pembayaran harus antara tanggal pesanan dan hari ini.');
  }
  if (order.paymentTerms !== 'credit' || order.receivedAmount - order.paidAmount !== expectedRemainingAmount ||
      amount > expectedRemainingAmount) {
    throw new ConflictException('Saldo pembelian berubah atau pembayaran melebihi utang. Periksa kembali pesanan.');
  }
  await setBalance(tx, order, order.receivedAmount, order.paidAmount + amount);
  const payment = await tx.supplierPayment.create({ data: {
    purchaseOrderId: id, requestId, kind: 'installment', amount, expectedRemainingAmount,
    date, note, actorId: actor.id, actorName: actor.email,
  } });
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'pay-supplier', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ paymentId: payment.id, amount: dto.amount, currencyCode: order.currencyCode, date, note }),
  } });
}
