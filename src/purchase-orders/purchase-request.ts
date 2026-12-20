import { BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export type PurchaseRequestScope = { orderId?: string; targetId?: string; returnId?: string };

// Use the immutable record written by each operation. Balances, quantities and
// settlement status can all change after a successful response was lost.
export async function findPurchaseRequest(
  db: PrismaService, businessId: string, kind: string, key: string,
  { orderId, targetId, returnId }: PurchaseRequestScope,
) {
  const validId = (value?: string) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
  const needsTarget = !['create', 'receive', 'payment'].includes(kind);
  if ((kind === 'create' ? orderId !== undefined : !validId(orderId)) ||
      (needsTarget ? !validId(targetId) : targetId !== undefined) ||
      (kind === 'settlement-correction' ? !validId(returnId) : returnId !== undefined) ||
      (['receipt-correction', 'return'].includes(kind) && !/^[1-9]\d*$/.test(targetId!))) {
    throw new BadRequestException('Referensi transaksi pembelian tidak valid.');
  }
  const missing = { status: 'missing', orderId: null };
  const result = (savedId?: string, target?: string | number | null, claim?: string) => {
    if (!savedId) return missing;
    if (savedId !== orderId || (needsTarget && String(target) !== targetId) || returnId !== claim) {
      throw new ConflictException('Referensi ini dipakai untuk transaksi pembelian lain.');
    }
    return { status: 'saved', orderId: savedId };
  };
  const ref = businessId + ':' + key;
  const purchaseOrder = { businessId };
  switch (kind) {
    case 'create': {
      // Creation references survive deletion of a draft.
      const prior = await db.auditLog.findUnique({
        where: { id: 'purchase:' + ref, businessId, resource: 'purchase-order', action: 'create' },
        select: { resourceId: true },
      });
      if (!prior) return missing;
      const order = await db.purchaseOrder.findUnique({ where: { id: prior.resourceId, businessId }, select: { id: true } });
      return order ? { status: 'saved', orderId: order.id } : { status: 'deleted', orderId: null };
    }
    case 'receive': {
      const row = await db.purchaseReceipt.findUnique({ where: { id: key, purchaseOrder }, select: { purchaseOrderId: true } });
      return result(row?.purchaseOrderId);
    }
    case 'payment':
    case 'payment-correction': {
      const requestId = (kind === 'payment' ? 'installment:' : 'installment-correction:') + ref;
      const row = await db.supplierPayment.findUnique({
        where: { requestId, purchaseOrder }, select: { purchaseOrderId: true, correctsPaymentId: true },
      });
      return result(row?.purchaseOrderId, row?.correctsPaymentId);
    }
    case 'receipt-correction': {
      const row = await db.purchaseCorrection.findUnique({
        where: { id: key, receiptItem: { receipt: { purchaseOrder } } },
        select: { receiptItemId: true, receiptItem: { select: { receipt: { select: { purchaseOrderId: true } } } } },
      });
      return result(row?.receiptItem.receipt.purchaseOrderId, row?.receiptItemId);
    }
    case 'return': {
      const row = await db.purchaseReturn.findUnique({
        where: { requestId: 'purchase-return:' + ref, purchaseOrder }, select: { purchaseOrderId: true, receiptItemId: true },
      });
      return result(row?.purchaseOrderId, row?.receiptItemId);
    }
    case 'return-correction': {
      const row = await db.purchaseReturnCorrection.findUnique({
        where: { requestId: 'correct-purchase-return:' + ref, purchaseReturn: { purchaseOrder } },
        select: { returnId: true, purchaseReturn: { select: { purchaseOrderId: true } } },
      });
      return result(row?.purchaseReturn.purchaseOrderId, row?.returnId);
    }
    case 'settlement': {
      const row = await db.purchaseReturnSettlement.findUnique({
        where: { requestId: 'settle-purchase-return:' + ref, purchaseReturn: { purchaseOrder } },
        select: { purchaseReturnId: true, purchaseReturn: { select: { purchaseOrderId: true } } },
      });
      return result(row?.purchaseReturn.purchaseOrderId, row?.purchaseReturnId);
    }
    case 'settlement-correction': {
      const row = await db.purchaseReturnSettlementCorrection.findUnique({
        where: { requestId: 'correct-purchase-settlement:' + ref, settlement: { purchaseReturn: { purchaseOrder } } },
        select: { settlementId: true, settlement: { select: {
          purchaseReturnId: true, purchaseReturn: { select: { purchaseOrderId: true } },
        } } },
      });
      return result(row?.settlement.purchaseReturn.purchaseOrderId, row?.settlementId, row?.settlement.purchaseReturnId);
    }
    default: throw new BadRequestException('Jenis transaksi pembelian tidak valid.');
  }
}
