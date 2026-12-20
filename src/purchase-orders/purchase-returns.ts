import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, PurchaseOrder, PurchaseReceiptItem, PurchaseReturn, PurchaseReturnSettlement } from '@prisma/client';
import { createHash } from 'node:crypto';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { documentAmount } from '../payments/payment-receipt';
import { assertCashAccount } from '../payments/cash-account';
import { moveStock } from '../products/stock-ledger';
import { PurchaseReturnDto, SettlePurchaseReturnDto, supplierRefundMethods } from './dto';
import { purchaseDay, setBalance } from './supplier-payments';

type Tx = Prisma.TransactionClient;
const owner = { select: { user: { select: { id: true, email: true } } } };
const digest = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

type Settlement = Pick<PurchaseReturnSettlement, 'amount' | 'qty'>;
type Claim = Pick<PurchaseReturn, 'qty' | 'mode' | 'refundAmount'> & { settlements: Settlement[] };

export function pendingReturn(row: Claim) {
  const remainingRefundAmount = row.settlements.reduce((sum, part) => sum - part.amount, row.refundAmount);
  const remainingReplacementQty = row.mode === 'replacement'
    ? row.settlements.reduce((sum, part) => sum - part.qty, row.qty) : 0;
  return { remainingRefundAmount, remainingReplacementQty };
}

type ClaimHistory = {
  id: string;
  createdAt: Date;
  settlements: { date: Date; corrections: { date: Date }[] }[];
};

export function settlementState(row: ClaimHistory, pending: ReturnType<typeof pendingReturn>) {
  let latest = row.createdAt;
  let revisions = 0;
  for (const part of row.settlements) {
    if (part.date > latest) latest = part.date;
    for (const correction of part.corrections) {
      if (correction.date > latest) latest = correction.date;
      revisions++;
    }
  }
  // Preserve v1.26 versions until the first correction. A correction that
  // restores a previous balance must never reactivate stale confirmations.
  const settlementVersion = digest([row.id, String(pending.remainingRefundAmount), pending.remainingReplacementQty,
    ...(revisions ? [revisions] : [])]);
  return { settlementVersion, minimumSettlementDate: jakartaDateKey(latest) };
}

export function returnVersion(order: PurchaseOrder, line: PurchaseReceiptItem, returnedQty: number, sourceSettlementId?: string, revision = 0, voided = 0) {
  // Keep the original hash for requests queued before replacements had their own IDs.
  return digest([order.id, order.currencyCode, String(order.receivedAmount), String(order.paidAmount),
    line.id, line.itemId, line.stockProductId, line.actualQty, returnedQty,
    ...(sourceSettlementId ? [sourceSettlementId] : []), ...(revision ? [revision] : []), ...(voided ? ['voided', voided] : [])]);
}

export async function recordPurchaseReturn(
  tx: Tx, businessId: string, id: string, receiptItemId: number, dto: PurchaseReturnDto,
  correctedAt?: Date,
) {
  const reason = dto.reason?.trim();
  const sourceSettlementId = dto.sourceSettlementId;
  if (!Number.isInteger(receiptItemId) || receiptItemId < 1 || receiptItemId > 2147483647 ||
      (sourceSettlementId !== undefined && (typeof sourceSettlementId !== 'string' || !sourceSettlementId.trim())) ||
      !Number.isInteger(dto.qty) || dto.qty < 1 || dto.qty > 2147483647 ||
      !['replacement', 'refund'].includes(dto.mode) || !reason || reason.length > 300) {
    throw new BadRequestException('Periksa baris penerimaan, jumlah, jenis, dan alasan retur.');
  }
  const line = await tx.purchaseReceiptItem.findFirst({
    where: { id: receiptItemId, receipt: { purchaseOrder: { id, businessId } }, item: { purchaseOrderId: id } },
    include: { item: true, returns: { where: { sourceSettlementId: sourceSettlementId ?? null }, select: { id: true, qty: true } },
      receipt: { include: { purchaseOrder: { include: { business: owner } } } } },
  });
  if (!line) throw new NotFoundException('Penerimaan tidak ditemukan.');
  const order = line.receipt.purchaseOrder;
  const actor = order.business.user;
  const requestId = (correctedAt ? 'reissue-purchase-return:' : 'purchase-return:') + businessId + ':' + dto.requestId.toLowerCase();
  const payloadHash = digest([id, receiptItemId, actor.id, dto.expectedVersion, dto.qty, dto.mode, reason,
    ...(sourceSettlementId ? [sourceSettlementId] : [])]);
  const prior = await tx.purchaseReturn.findUnique({ where: { requestId } });
  if (prior) {
    if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi retur ini sudah digunakan.');
    return prior.id;
  }
  const returned = line.returns.reduce((sum, row) => sum + row.qty, 0);
  if (!line.receipt.billable) throw new ConflictException('Nilai penerimaan lama belum tercatat untuk retur.');
  // A defective replacement consumes only units received in that specific shipment.
  let received = line.actualQty;
  let reverseReplacement;
  if (sourceSettlementId) {
    const source = await tx.purchaseReturnSettlement.findFirst({
      where: { id: sourceSettlementId, purchaseReturn: { purchaseOrderId: id, receiptItemId, mode: 'replacement' } },
      select: { qty: true, corrections: { select: { id: true } } },
    });
    if (!source) throw new NotFoundException('Penerimaan barang pengganti tidak ditemukan.');
    received = source.qty;
    reverseReplacement = {
      correctionIds: source.corrections.map(entry => entry.id),
      returnIds: line.returns.filter(entry => entry.qty > 0).map(entry => entry.id),
    };
  }
  const revision = reverseReplacement?.correctionIds.length ?? 0;
  const voided = line.returns.filter(r => !r.qty).length;
  if ((!correctedAt && dto.expectedVersion !== returnVersion(order, line, returned, sourceSettlementId, revision, voided)) ||
      dto.qty > received - returned) {
    throw new ConflictException('Saldo atau jumlah yang dapat diretur berubah. Muat ulang pesanan.');
  }
  const total = line.item.unitPrice * BigInt(dto.qty);
  const remaining = order.receivedAmount - order.paidAmount;
  const refund = dto.mode === 'refund';
  const creditAmount = refund ? (total < remaining ? total : remaining) : 0n;
  const refundAmount = refund ? total - creditAmount : 0n;
  const automatic = refund && refundAmount === 0n;
  const createdAt = correctedAt ?? new Date(Date.now());
  await assertPeriodOpen(tx, businessId, createdAt);
  // Release the paid portion into a supplier claim. Cash is unchanged until
  // the actual refund is recorded. Replacements leave the whole invoice intact.
  if (refund) await setBalance(tx, order, order.receivedAmount - total, order.paidAmount - refundAmount);
  const row = await tx.purchaseReturn.create({ data: {
    purchaseOrderId: id, receiptItemId, sourceSettlementId, requestId, payloadHash, mode: dto.mode, qty: dto.qty,
    total, creditAmount, refundAmount, reason, actorId: actor.id, actorName: actor.email, createdAt,
    ...(automatic && { settledAt: createdAt, settlementActorId: actor.id, settlementActorName: actor.email }),
  } });
  if (line.stockProductId) await moveStock(tx, {
    businessId, productId: line.stockProductId, delta: -row.qty, kind: 'purchase_return', actorId: actor.id,
    reference: order.orderNumber, currencyCode: order.currencyCode, reason, sourceId: row.id,
    reverseSource: sourceSettlementId ?? String(line.id), reverseReplacement,
    reversedReturnIds: line.returns.filter(entry => entry.qty === 0).map(entry => entry.id),
    previouslyReversed: sourceSettlementId ? returned : line.qty - line.actualQty + returned,
  });
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'return-purchase', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ returnId: row.id, receiptItemId, sourceSettlementId, qty: row.qty, mode: row.mode, reason,
      currencyCode: order.currencyCode, total: documentAmount(total), creditAmount: documentAmount(creditAmount),
      refundAmount: documentAmount(refundAmount), settledAt: row.settledAt }),
  } });
  return row.id;
}

export function refundValue(input: number | string | undefined) {
  if (input === undefined || (typeof input === 'string' ? !/^[1-9]\d{0,18}$/.test(input) :
    !Number.isSafeInteger(input) || input < 1)) {
    throw new BadRequestException('Nominal pengembalian dana tidak valid.');
  }
  const value = BigInt(input);
  if (value > 9223372036854775807n) throw new BadRequestException('Nominal pengembalian dana terlalu besar.');
  return value;
}

export async function settlementClaim(tx: Tx, businessId: string, id: string, returnId: string) {
  const row = await tx.purchaseReturn.findFirst({
    where: { id: returnId, purchaseOrder: { id, businessId },
      receiptItem: { receipt: { purchaseOrderId: id, billable: true }, item: { purchaseOrderId: id } } },
    include: { purchaseOrder: { include: { business: owner } }, receiptItem: { select: { stockProductId: true } },
      settlements: { select: { id: true, requestId: true, amount: true, qty: true, date: true, refundMethod: true,
        corrections: { select: { id: true, date: true } }, replacementClaims: { select: { id: true, qty: true } } } } },
  });
  if (!row) throw new NotFoundException('Retur pembelian tidak ditemukan.');
  return row;
}

export async function settlePurchaseReturn(
  tx: Tx, businessId: string, id: string, returnId: string, dto: SettlePurchaseReturnDto,
) {
  const row = await settlementClaim(tx, businessId, id, returnId);
  const actor = row.purchaseOrder.business.user;
  const date = purchaseDay(dto.date);
  const legacy = dto.expectedVersion === undefined && dto.qty === undefined && dto.amount === undefined;
  const refund = row.mode === 'refund';
  if (!refund && dto.cashAccountId !== undefined) {
    throw new BadRequestException('Rekening hanya diperlukan saat dana diterima dari pemasok.');
  }
  if (!legacy && (!dto.expectedVersion || (refund ? dto.qty !== undefined :
      dto.amount !== undefined || !Number.isInteger(dto.qty) || dto.qty! < 1 || dto.qty! > 2147483647))) {
    throw new BadRequestException('Periksa nominal atau jumlah barang yang diterima.');
  }
  const amount = refund ? (legacy ? row.refundAmount : refundValue(dto.amount)) : 0n;
  const qty = refund ? 0 : (legacy ? row.qty : dto.qty!);
  const settlementRequestId = 'settle-purchase-return:' + businessId + ':' + dto.requestId.toLowerCase();
  const payloadHash = digest([id, returnId, actor.id, dto.date, dto.refundMethod, dto.expectedVersion, qty, String(amount),
    ...(dto.cashAccountId === undefined ? [] : [dto.cashAccountId])]);
  const prior = await tx.purchaseReturnSettlement.findUnique({ where: { requestId: settlementRequestId } });
  if (prior) {
    // Migrated settlements retain the original request ID and have no payload hash.
    if (prior.purchaseReturnId !== returnId || prior.actorId !== actor.id ||
        (prior.payloadHash ? prior.payloadHash !== payloadHash : !legacy || dto.cashAccountId !== undefined || prior.date.getTime() !== date.getTime() ||
          prior.refundMethod !== (dto.refundMethod ?? null))) {
      throw new ConflictException('Referensi penyelesaian retur ini sudah digunakan.');
    }
    return;
  }
  if (row.settledAt) throw new ConflictException('Retur ini sudah diselesaikan.');
  const pending = pendingReturn(row);
  const state = settlementState(row, pending);
  if (dto.date < state.minimumSettlementDate || date.getTime() > Date.now()) {
    throw new BadRequestException('Tanggal penerimaan harus antara tanggal retur atau penerimaan terakhir dan hari ini.');
  }
  await assertPeriodOpen(tx, businessId, date);
  if (refund ? !supplierRefundMethods.includes(dto.refundMethod ?? '') : dto.refundMethod !== undefined) {
    throw new BadRequestException('Isi metode penerimaan hanya untuk pengembalian dana.');
  }
  await assertCashAccount(tx, businessId, row.purchaseOrder.currencyCode, date, dto.cashAccountId);
  if ((legacy ? row.settlements.length > 0 : state.settlementVersion !== dto.expectedVersion) ||
      amount > pending.remainingRefundAmount || qty > pending.remainingReplacementQty) {
    throw new ConflictException('Sisa retur berubah atau penerimaan terlalu besar. Muat ulang pesanan.');
  }
  const complete = amount === pending.remainingRefundAmount && qty === pending.remainingReplacementQty;
  const previousIds = row.settlements.map(part => part.id);
  const result = await tx.purchaseReturn.updateMany({
    where: { id: returnId, purchaseOrderId: id, settledAt: null,
      settlements: { none: previousIds.length ? { id: { notIn: previousIds } } : {} } },
    data: complete ? { settlementRequestId, settledAt: date, settlementActorId: actor.id, settlementActorName: actor.email,
      refundMethod: dto.refundMethod } : { settledAt: null },
  });
  if (!result.count) throw new ConflictException('Sisa retur berubah. Muat ulang pesanan.');
  const part = await tx.purchaseReturnSettlement.create({ data: {
    id: legacy ? returnId : undefined, purchaseReturnId: returnId, requestId: settlementRequestId, payloadHash,
    amount, qty, date, refundMethod: dto.refundMethod, actorId: actor.id, actorName: actor.email,
  } });
  if (refund) {
    await tx.supplierPayment.create({ data: {
      purchaseOrderId: id, kind: 'supplier_refund', requestId: settlementRequestId, amount: -amount,
      date, note: row.reason, actorId: actor.id, actorName: actor.email, cashAccountId: dto.cashAccountId,
    } });
  } else if (row.receiptItem.stockProductId) {
    await moveStock(tx, {
      businessId, productId: row.receiptItem.stockProductId, delta: qty, kind: 'purchase_replacement', actorId: actor.id,
      reference: row.purchaseOrder.orderNumber, currencyCode: row.purchaseOrder.currencyCode, reason: row.reason,
      sourceId: part.id, reverseSource: row.id, previouslyReversed: row.qty - pending.remainingReplacementQty,
    });
  }
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'settle-purchase-return', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ returnId, settlementId: part.id, mode: row.mode, qty, currencyCode: row.purchaseOrder.currencyCode,
      date, refundMethod: dto.refundMethod, refundAmount: documentAmount(amount), complete, cashAccountId: dto.cashAccountId }),
  } });
}
