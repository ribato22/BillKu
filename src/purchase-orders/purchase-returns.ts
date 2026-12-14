import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, PurchaseOrder, PurchaseReceiptItem } from '@prisma/client';
import { createHash } from 'node:crypto';
import { jakartaDay } from '../common/jakarta-calendar';
import { documentAmount } from '../payments/payment-receipt';
import { moveStock } from '../products/stock-ledger';
import { PurchaseReturnDto, SettlePurchaseReturnDto, supplierRefundMethods } from './dto';
import { purchaseDay, setBalance } from './supplier-payments';

type Tx = Prisma.TransactionClient;
const owner = { select: { user: { select: { id: true, email: true } } } };
const digest = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

export function returnVersion(order: PurchaseOrder, line: PurchaseReceiptItem, returnedQty: number) {
  return digest([order.id, order.currencyCode, String(order.receivedAmount), String(order.paidAmount),
    line.id, line.itemId, line.stockProductId, line.actualQty, returnedQty]);
}

export async function recordPurchaseReturn(
  tx: Tx, businessId: string, id: string, receiptItemId: number, dto: PurchaseReturnDto,
) {
  const reason = dto.reason?.trim();
  if (!Number.isInteger(receiptItemId) || receiptItemId < 1 || receiptItemId > 2147483647 ||
      !Number.isInteger(dto.qty) || dto.qty < 1 || dto.qty > 2147483647 ||
      !['replacement', 'refund'].includes(dto.mode) || !reason || reason.length > 300) {
    throw new BadRequestException('Periksa baris penerimaan, jumlah, jenis, dan alasan retur.');
  }
  const line = await tx.purchaseReceiptItem.findFirst({
    where: { id: receiptItemId, receipt: { purchaseOrder: { id, businessId } }, item: { purchaseOrderId: id } },
    include: { item: true, returns: { select: { qty: true } },
      receipt: { include: { purchaseOrder: { include: { business: owner } } } } },
  });
  if (!line) throw new NotFoundException('Penerimaan tidak ditemukan.');
  const order = line.receipt.purchaseOrder;
  const actor = order.business.user;
  const requestId = 'purchase-return:' + businessId + ':' + dto.requestId.toLowerCase();
  const payloadHash = digest([id, receiptItemId, actor.id, dto.expectedVersion, dto.qty, dto.mode, reason]);
  const prior = await tx.purchaseReturn.findUnique({ where: { requestId } });
  if (prior) {
    if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi retur ini sudah digunakan.');
    return;
  }
  const returned = line.returns.reduce((sum, row) => sum + row.qty, 0);
  if (!line.receipt.billable) throw new ConflictException('Nilai penerimaan lama belum tercatat untuk retur.');
  if (dto.expectedVersion !== returnVersion(order, line, returned) || dto.qty > line.actualQty - returned) {
    throw new ConflictException('Saldo atau jumlah yang dapat diretur berubah. Muat ulang pesanan.');
  }
  const total = line.item.unitPrice * BigInt(dto.qty);
  const remaining = order.receivedAmount - order.paidAmount;
  const refund = dto.mode === 'refund';
  const creditAmount = refund ? (total < remaining ? total : remaining) : 0n;
  const refundAmount = refund ? total - creditAmount : 0n;
  const automatic = refund && refundAmount === 0n;
  const createdAt = new Date(Date.now());
  // Release the paid portion into a supplier claim. Cash is unchanged until
  // the actual refund is recorded. Replacements leave the whole invoice intact.
  if (refund) await setBalance(tx, order, order.receivedAmount - total, order.paidAmount - refundAmount);
  const row = await tx.purchaseReturn.create({ data: {
    purchaseOrderId: id, receiptItemId, requestId, payloadHash, mode: dto.mode, qty: dto.qty,
    total, creditAmount, refundAmount, reason, actorId: actor.id, actorName: actor.email, createdAt,
    ...(automatic && { settledAt: createdAt, settlementActorId: actor.id, settlementActorName: actor.email }),
  } });
  if (line.stockProductId) await moveStock(tx, {
    businessId, productId: line.stockProductId, delta: -row.qty, kind: 'purchase_return', actorId: actor.id,
    reference: order.orderNumber, currencyCode: order.currencyCode, reason, sourceId: row.id, reverseSource: String(line.id),
    previouslyReversed: line.qty - line.actualQty + returned,
  });
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'return-purchase', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ returnId: row.id, receiptItemId, qty: row.qty, mode: row.mode, reason,
      currencyCode: order.currencyCode, total: documentAmount(total), creditAmount: documentAmount(creditAmount),
      refundAmount: documentAmount(refundAmount), settledAt: row.settledAt }),
  } });
}

export async function settlePurchaseReturn(
  tx: Tx, businessId: string, id: string, returnId: string, dto: SettlePurchaseReturnDto,
) {
  const row = await tx.purchaseReturn.findFirst({
    where: { id: returnId, purchaseOrder: { id, businessId },
      receiptItem: { receipt: { purchaseOrderId: id, billable: true }, item: { purchaseOrderId: id } } },
    include: { purchaseOrder: { include: { business: owner } }, receiptItem: { select: { stockProductId: true } } },
  });
  if (!row) throw new NotFoundException('Retur pembelian tidak ditemukan.');
  const actor = row.purchaseOrder.business.user;
  const date = purchaseDay(dto.date);
  const settlementRequestId = 'settle-purchase-return:' + businessId + ':' + dto.requestId.toLowerCase();
  const prior = await tx.purchaseReturn.findUnique({ where: { settlementRequestId } });
  if (prior) {
    if (prior.id !== returnId || prior.settlementActorId !== actor.id || prior.settledAt?.getTime() !== date.getTime() ||
        prior.refundMethod !== (dto.refundMethod ?? null)) {
      throw new ConflictException('Referensi penyelesaian retur ini sudah digunakan.');
    }
    return;
  }
  if (row.settledAt) throw new ConflictException('Retur ini sudah diselesaikan.');
  if (jakartaDay(date) < jakartaDay(row.createdAt) || date.getTime() > Date.now()) {
    throw new BadRequestException('Tanggal penerimaan harus antara tanggal retur dan hari ini.');
  }
  const refund = row.mode === 'refund';
  if (refund ? !supplierRefundMethods.includes(dto.refundMethod ?? '') : dto.refundMethod !== undefined) {
    throw new BadRequestException('Isi metode penerimaan hanya untuk pengembalian dana.');
  }
  const result = await tx.purchaseReturn.updateMany({
    where: { id: returnId, purchaseOrderId: id, settledAt: null },
    data: { settlementRequestId, settledAt: date, settlementActorId: actor.id, settlementActorName: actor.email,
      refundMethod: dto.refundMethod },
  });
  if (!result.count) throw new ConflictException('Retur ini sudah diselesaikan.');
  if (refund) {
    await tx.supplierPayment.create({ data: {
      purchaseOrderId: id, kind: 'supplier_refund', requestId: settlementRequestId, amount: -row.refundAmount,
      date, note: row.reason, actorId: actor.id, actorName: actor.email,
    } });
  } else if (row.receiptItem.stockProductId) {
    await moveStock(tx, {
      businessId, productId: row.receiptItem.stockProductId, delta: row.qty, kind: 'purchase_replacement', actorId: actor.id,
      reference: row.purchaseOrder.orderNumber, currencyCode: row.purchaseOrder.currencyCode, reason: row.reason,
      sourceId: row.id, reverseSource: row.id,
    });
  }
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'settle-purchase-return', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ returnId, mode: row.mode, qty: row.qty, currencyCode: row.purchaseOrder.currencyCode,
      date, refundMethod: dto.refundMethod, refundAmount: documentAmount(row.refundAmount) }),
  } });
}
