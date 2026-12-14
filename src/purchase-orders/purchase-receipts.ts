import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, PurchaseOrderItem, PurchaseReceiptItem } from '@prisma/client';
import { CorrectPurchaseReceiptDto, ReceivePurchaseDto, ReceivePurchaseItemDto } from './dto';

const owner = { select: { user: { select: { id: true, email: true } } } };

export function assertStockExpectation(
  expected: string | null | undefined, product?: { id: string; trackStock: boolean } | null,
) {
  if (expected !== undefined && expected !== (product?.trackStock ? product.id : null)) {
    throw new ConflictException('Produk atau pelacakan stok berubah. Muat ulang dan periksa pesanan.');
  }
}

async function addStock(
  tx: Prisma.TransactionClient, businessId: string, currencyCode: string, item: PurchaseOrderItem,
  { qty, expectedStockProductId }: ReceivePurchaseItemDto,
) {
  const product = item.productId ? await tx.product.findFirst({ where: { id: item.productId, businessId } }) : null;
  assertStockExpectation(expectedStockProductId, product);
  if (item.productId && !product) throw new ConflictException('Produk pesanan tidak tersedia di usaha ini.');
  if (!product?.trackStock) return {};
  // Link the current catalog cost to its exact receipt. An owner-entered cost has no source.
  const prior = await tx.purchaseReceiptItem.findUnique({
    where: { costSourceProductId: product.id }, select: { id: true },
  });
  if (prior) await tx.purchaseReceiptItem.update({ where: { id: prior.id }, data: { costSourceProductId: null } });
  const updated = await tx.product.updateMany({
    where: { id: product.id, businessId, trackStock: true, currentStock: { lte: 2147483647 - qty } },
    data: { currentStock: { increment: qty }, unitCost: item.unitPrice, unitCostCurrencyCode: currencyCode },
  });
  if (!updated.count) throw new ConflictException('Jumlah penerimaan melebihi kapasitas stok.');
  return {
    stockProductId: product.id, priorUnitCost: product.unitCost, priorCurrency: product.unitCostCurrencyCode,
    costSourceProductId: product.id, priorReceiptItemId: prior?.id ?? null,
  };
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
    return;
  }
  if (order.status === 'received' || order.status === 'cancelled' || (legacy && order._count.receipts)) {
    throw new ConflictException('Pesanan ini sudah berubah. Muat ulang rinciannya.');
  }
  const items = new Map(order.items.map(item => [item.id, item]));
  await tx.purchaseReceipt.create({ data: {
    id: receiptId, purchaseOrderId: id, actorId: actor.id, actorName: actor.email, createdAt: new Date(),
  } });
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
    const stock = await addStock(tx, businessId, order.currencyCode, item, line);
    await tx.purchaseReceiptItem.create({ data: { receiptId, itemId, qty, expectedReceivedQty, actualQty: qty, ...stock } });
  }
  const complete = order.items.every(item => item.receivedQty + (lines.get(item.id)?.qty ?? 0) === item.qty);
  await tx.purchaseOrder.update({ where: { id }, data: { status: complete ? 'received' : 'sent' } });
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'receive', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ receiptId, items: request }),
  } });
}

// A full reversal only changes the price if this receipt still supplies the catalog cost.
// Skip older receipts that were themselves reversed in the meantime.
async function restoreCost(tx: Prisma.TransactionClient, line: PurchaseReceiptItem) {
  await tx.purchaseReceiptItem.update({ where: { id: line.id }, data: { costSourceProductId: null } });
  let source = line;
  while (source.priorReceiptItemId !== null) {
    const prior = await tx.purchaseReceiptItem.findUniqueOrThrow({ where: { id: source.priorReceiptItemId } });
    if (prior.actualQty > 0) {
      await tx.purchaseReceiptItem.update({ where: { id: prior.id }, data: { costSourceProductId: line.stockProductId } });
      break;
    }
    source = prior;
  }
  return { unitCost: source.priorUnitCost, unitCostCurrencyCode: source.priorCurrency };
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
    include: { item: true, receipt: { include: { purchaseOrder: { include: { business: owner } } } } },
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
  if (line.actualQty !== dto.expectedQty || line.item.receivedQty < delta) {
    throw new ConflictException('Jumlah penerimaan berubah. Muat ulang pesanan.');
  }
  if (line.stockProductId) {
    const product = await tx.product.findFirst({ where: { id: line.stockProductId, businessId } });
    if (!product) throw new ConflictException('Periksa produk asal di katalog.');
    const resetCost = dto.actualQty === 0 && line.costSourceProductId === product.id &&
      product.unitCost === line.item.unitPrice && product.unitCostCurrencyCode === order.currencyCode;
    const updated = await tx.product.updateMany({
      where: { id: product.id, businessId, currentStock: { gte: delta } },
      data: { currentStock: { decrement: delta }, ...(resetCost ? await restoreCost(tx, line) : {}) },
    });
    if (!updated.count) throw new ConflictException('Stok tersisa tidak cukup untuk koreksi ini.');
  }
  await tx.purchaseCorrection.create({ data: {
    id: requestId, receiptItemId, actorId: actor.id, actorName: actor.email, reason,
    previousQty: line.actualQty, actualQty: dto.actualQty,
  } });
  await tx.purchaseReceiptItem.update({ where: { id: receiptItemId }, data: { actualQty: dto.actualQty } });
  await tx.purchaseOrderItem.update({ where: { id: line.itemId }, data: { receivedQty: { decrement: delta } } });
  await tx.purchaseOrder.update({ where: { id }, data: { status: 'sent' } });
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'correct', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ receiptItemId, previousQty: line.actualQty, actualQty: dto.actualQty, reason }),
  } });
}
