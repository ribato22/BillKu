import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { assertPeriodOpen } from '../common/period-lock';
import { moveStock } from '../products/stock-ledger';
import { requireSupplierUnmatched } from '../payments/bank-record-lock';
import { assertCashAccount } from '../payments/cash-account';
import { verifySupplierAccountRetry } from './supplier-payments';
import { CorrectPurchaseReceiptDto, ReceivePurchaseDto, ReceivePurchaseItemDto } from './dto';

const owner = { select: { user: { select: { id: true, email: true } } } };

export function assertStockExpectation(
  expected: string | null | undefined, product?: { id: string; trackStock: boolean } | null,
) {
  if (expected !== undefined && expected !== (product?.trackStock ? product.id : null)) {
    throw new ConflictException('Produk atau pelacakan stok berubah. Muat ulang dan periksa pesanan.');
  }
}

export async function receivePurchase(tx: Prisma.TransactionClient, businessId: string, id: string, dto: ReceivePurchaseDto) {
  if (!dto || typeof dto !== 'object' || Array.isArray(dto)) throw new BadRequestException('Format penerimaan tidak valid.');
  const order = await tx.purchaseOrder.findFirst({
    where: { id, businessId }, include: { business: owner, items: true, _count: { select: { receipts: true } } },
  });
  if (!order) throw new NotFoundException('Pesanan pembelian tidak ditemukan.');
  const actor = order.business.user;
  // Legacy clients have no request ID and can only confirm an entire untouched order.
  const legacy = dto.items === undefined && dto.requestId === undefined;
  if (!legacy && (!dto.requestId || !dto.items?.length)) throw new BadRequestException('Lengkapi referensi dan jumlah penerimaan.');
  const receiptId = dto.requestId?.toLowerCase() ?? 'legacy:' + id;
  const auditId = 'purchase-receipt:' + receiptId;
  const request: ReceivePurchaseItemDto[] = dto.items ?? order.items.map(item => ({ itemId: item.id, qty: item.qty, expectedReceivedQty: 0 }));
  const lines = new Map<string, ReceivePurchaseItemDto>(request.map(line => [line.itemId, line]));
  if (!lines.size || lines.size !== request.length) throw new BadRequestException('Periksa baris penerimaan yang kosong atau berulang.');
  const prior = await tx.purchaseReceipt.findUnique({ where: { id: receiptId }, include: { items: true } });
  if (prior) {
    if (prior.purchaseOrderId !== id || prior.actorId !== actor.id || prior.items.length !== lines.size ||
        prior.items.some(item => {
          const line = lines.get(item.itemId);
          return !line || line.qty !== item.qty || line.expectedReceivedQty !== item.expectedReceivedQty ||
            (line.expectedStockProductId !== undefined && line.expectedStockProductId !== item.stockProductId);
        })) {
      throw new ConflictException('Referensi penerimaan ini sudah digunakan.');
    }
    await verifySupplierAccountRetry(tx, businessId, auditId, dto.cashAccountId);
    return;
  }
  if (order.status === 'received' || order.status === 'cancelled' || (legacy && order._count.receipts)) {
    throw new ConflictException('Pesanan ini sudah berubah. Muat ulang rinciannya.');
  }
  const items = new Map(order.items.map(item => [item.id, item]));
  const createdAt = new Date(Date.now());
  await assertPeriodOpen(tx, businessId, createdAt);
  if (dto.cashAccountId !== undefined && order.paymentTerms !== 'cash') {
    throw new BadRequestException('Rekening penerimaan barang hanya untuk pembelian tunai.');
  }
  await assertCashAccount(tx, businessId, order.currencyCode, createdAt, dto.cashAccountId);
  const receipt = await tx.purchaseReceipt.create({ data: {
    id: receiptId, purchaseOrderId: id, actorId: actor.id, actorName: actor.email, createdAt,
  } });
  let amount = 0n;
  for (const line of request) {
    const { itemId, qty, expectedReceivedQty } = line;
    const item = items.get(itemId);
    if (!item || item.unitPrice < 0n || !Number.isInteger(qty) || qty <= 0) {
      throw new BadRequestException('Periksa barang dan jumlah yang diterima.');
    }
    if (item.receivedQty !== expectedReceivedQty || qty > item.qty - item.receivedQty) {
      throw new ConflictException('Sisa pesanan berubah atau jumlah penerimaan terlalu besar.');
    }
    const claimed = await tx.purchaseOrderItem.updateMany({
      where: { id: itemId, purchaseOrderId: id, receivedQty: expectedReceivedQty },
      data: { receivedQty: { increment: qty } },
    });
    if (!claimed.count) throw new ConflictException('Penerimaan sudah berubah. Muat ulang pesanan.');
    const product = item.productId ? await tx.product.findFirst({ where: { id: item.productId, businessId } }) : null;
    assertStockExpectation(line.expectedStockProductId, product);
    if (item.productId && !product) throw new ConflictException('Produk pesanan tidak tersedia di usaha ini.');
    const saved = await tx.purchaseReceiptItem.create({ data: {
      receiptId, itemId, qty, expectedReceivedQty, actualQty: qty,
      stockProductId: product?.trackStock ? product.id : null,
      priorUnitCost: product?.unitCost, priorCurrency: product?.unitCostCurrencyCode,
    } });
    if (product?.trackStock) await moveStock(tx, {
      businessId, productId: product.id, delta: qty, kind: 'purchase', price: item.unitPrice, currencyCode: order.currencyCode,
      actorId: actor.id, sourceId: String(saved.id), reference: order.orderNumber,
    });
    amount += item.unitPrice * BigInt(qty);
  }
  if (dto.cashAccountId !== undefined && !amount) {
    throw new BadRequestException('Tidak ada pembayaran pemasok pada penerimaan ini.');
  }
  const complete = order.items.every(item => item.receivedQty + (lines.get(item.id)?.qty ?? 0) === item.qty);
  await tx.purchaseOrder.update({ where: { id }, data: { status: complete ? 'received' : 'sent' } });
  await tx.auditLog.create({ data: {
    id: auditId, businessId, userId: actor.id, action: 'receive', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ receiptId, items: request, cashAccountId: dto.cashAccountId }),
  } });
  return { order, actor, amount, date: receipt.createdAt, kind: 'cash' as const, sourceId: receiptId,
    note: null, cashAccountId: dto.cashAccountId };
}

export async function correctPurchase(
  tx: Prisma.TransactionClient, businessId: string, id: string, receiptItemId: number, dto: CorrectPurchaseReceiptDto,
) {
  if (!Number.isInteger(receiptItemId) || receiptItemId < 1 || receiptItemId > 2147483647) {
    throw new BadRequestException('ID penerimaan tidak valid.');
  }
  const reason = dto.reason.trim();
  if (!reason || reason.length > 500 || !Number.isInteger(dto.actualQty) || dto.actualQty < 0 || dto.actualQty >= dto.expectedQty) {
    throw new BadRequestException('Isi jumlah aktual yang lebih kecil dan alasan koreksi.');
  }
  const line = await tx.purchaseReceiptItem.findFirst({
    where: { id: receiptItemId, receipt: { purchaseOrder: { id, businessId } }, item: { purchaseOrderId: id } },
    include: { item: true, returns: { where: { sourceSettlementId: null }, select: { id: true, qty: true } },
      receipt: { include: { purchaseOrder: { include: { business: owner } } } } },
  });
  if (!line) throw new NotFoundException('Penerimaan tidak ditemukan.');
  const order = line.receipt.purchaseOrder;
  const actor = order.business.user;
  const requestId = dto.requestId.toLowerCase();
  const prior = await tx.purchaseCorrection.findUnique({ where: { id: requestId } });
  if (prior) {
    if (prior.receiptItemId !== receiptItemId || prior.actorId !== actor.id || prior.reason !== reason ||
        prior.previousQty !== dto.expectedQty || prior.actualQty !== dto.actualQty) {
      throw new ConflictException('Referensi koreksi ini sudah digunakan.');
    }
    return;
  }
  const delta = dto.expectedQty - dto.actualQty;
  if (order.paymentTerms === 'cash') {
    await requireSupplierUnmatched(tx, businessId, id, 'supplierPayment', 'cash:' + line.receiptId);
  }
  if (line.actualQty !== dto.expectedQty || line.item.receivedQty < delta) {
    throw new ConflictException('Jumlah penerimaan berubah. Muat ulang pesanan.');
  }
  const returned = line.returns.reduce((sum, row) => sum + row.qty, 0);
  if (dto.actualQty < returned) throw new ConflictException('Jumlah aktual tidak boleh kurang dari jumlah yang sudah diretur.');
  const createdAt = new Date(Date.now());
  await assertPeriodOpen(tx, businessId, createdAt);
  if (line.stockProductId) await moveStock(tx, {
    businessId, productId: line.stockProductId, delta: -delta, kind: 'purchase_correction',
    actorId: actor.id, sourceId: requestId, reference: order.orderNumber, reason, reverseSource: String(line.id),
    reversedReturnIds: line.returns.filter(row => row.qty === 0).map(row => row.id),
    previouslyReversed: line.qty - line.actualQty + returned,
  });
  const correction = await tx.purchaseCorrection.create({ data: {
    id: requestId, receiptItemId, actorId: actor.id, actorName: actor.email, reason, createdAt,
    previousQty: line.actualQty, actualQty: dto.actualQty,
  } });
  await tx.purchaseReceiptItem.update({ where: { id: receiptItemId }, data: { actualQty: dto.actualQty } });
  await tx.purchaseOrderItem.update({ where: { id: line.itemId }, data: { receivedQty: { decrement: delta } } });
  await tx.purchaseOrder.update({ where: { id }, data: { status: 'sent' } });
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'correct', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ receiptItemId, previousQty: line.actualQty, actualQty: dto.actualQty, reason }),
  } });
  if (line.receipt.billable) {
    return { order, actor, amount: -BigInt(delta) * line.item.unitPrice, date: correction.createdAt,
      kind: 'correction' as const, sourceId: correction.id, note: reason };
  }
}
