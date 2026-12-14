import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Kind } from './bank-records';

export async function requireUnmatched(tx: Prisma.TransactionClient, businessId: string, recordKind: Kind, recordId: string) {
  if (await tx.bankStatementEntry.findFirst({ where: { businessId, recordKind, recordId }, select: { id: true } })) {
    throw new ConflictException('Lepaskan pencocokan di Rekonsiliasi Bank sebelum mengubah transaksi ini.');
  }
}

export async function requireSupplierUnmatched(tx: Prisma.TransactionClient, businessId: string, orderId: string,
  kind: 'supplierPayment' | 'supplierRefund', requestId: string) {
  const payment = await tx.supplierPayment.findFirst({ where: { purchaseOrderId: orderId, requestId }, select: { id: true } });
  if (payment) await requireUnmatched(tx, businessId, kind, payment.id);
}
