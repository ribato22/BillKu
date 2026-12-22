import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { assertPeriodOpen } from '../common/period-lock';
import { requireSupplierUnmatched } from '../payments/bank-record-lock';
import { assertCashAccount } from '../payments/cash-account';
import { checkCashOutflow } from '../payments/cash-outflow';
import { documentAmount } from '../payments/payment-receipt';
import { moveStock } from '../products/stock-ledger';
import { CorrectReturnSettlementDto } from './dto';
import { pendingReturn, refundValue, settlementClaim, settlementState } from './purchase-returns';
import { purchaseDay } from './supplier-payments';

type Tx = Prisma.TransactionClient;
type Part = Awaited<ReturnType<typeof settlementClaim>>['settlements'][number];

// Quantities from an unrelated replenishment cannot undo a shipment that has
// already been consumed. Only increases to this shipment restore its allowance.
async function assertStockAvailable(tx: Tx, businessId: string, productId: string, part: Part, remove: number) {
  const origin = await tx.stockMovement.findFirst({
    where: { businessId, productId, kind: 'purchase_replacement', sourceId: part.id },
    select: { id: true, delta: true },
  });
  if (!origin) throw new ConflictException('Riwayat stok barang pengganti tidak ditemukan.');
  const corrections = new Set(part.corrections.map(change => change.id));
  const returned = new Set(part.replacementClaims.map(claim => claim.id));
  let available = origin.delta;
  const movements = await tx.stockMovement.findMany({
    where: { businessId, productId, id: { gt: origin.id } }, orderBy: { id: 'asc' },
    select: { kind: true, sourceId: true, delta: true, currentStock: true },
  });
  for (const movement of movements) {
    if (movement.sourceId && (
      (movement.kind === 'purchase_replacement_correction' && corrections.has(movement.sourceId)) ||
      ((movement.kind === 'purchase_return' || movement.kind === 'purchase_return_correction') && returned.has(movement.sourceId))
    )) available += movement.delta;
    available = Math.max(0, Math.min(available, movement.currentStock));
  }
  if (remove > available) throw new ConflictException('Stok barang pengganti sudah digunakan. Periksa kartu stok.');
}

export async function correctSettlement(
  tx: Tx, businessId: string, id: string, returnId: string, settlementId: string, dto: CorrectReturnSettlementDto,
) {
  const row = await settlementClaim(tx, businessId, id, returnId);
  const part = row.settlements.find(entry => entry.id === settlementId);
  if (!part) throw new NotFoundException('Penyelesaian retur tidak ditemukan.');
  const actor = row.purchaseOrder.business.user;
  const reason = dto.reason?.trim();
  const refund = row.mode === 'refund';
  const actualQty = refund ? 0 : dto.actualQty;
  if (!reason || reason.length > 300 || actualQty === undefined || !Number.isInteger(actualQty) ||
      actualQty < 0 || actualQty > 2147483647 ||
      (refund ? dto.actualQty !== undefined || dto.expectedReturnedQty !== undefined : dto.actualAmount !== undefined)) {
    throw new BadRequestException('Periksa nominal, jumlah dan alasan koreksi penyelesaian retur.');
  }
  const actualAmount = !refund || dto.actualAmount === 0 || dto.actualAmount === '0' ? 0n : refundValue(dto.actualAmount);
  const date = purchaseDay(dto.date);
  const requestId = 'correct-purchase-settlement:' + businessId + ':' + dto.requestId.toLowerCase();
  const payloadHash = createHash('sha256').update(JSON.stringify([id, returnId, settlementId, actor.id,
    dto.expectedVersion, dto.expectedReturnedQty, actualQty, String(actualAmount), dto.date, reason])).digest('hex');
  const prior = await tx.purchaseReturnSettlementCorrection.findUnique({ where: { requestId } });
  if (prior) {
    if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi koreksi ini sudah digunakan.');
    return;
  }
  if (refund) await requireSupplierUnmatched(tx, businessId, id, 'supplierRefund', part.requestId);
  const pending = pendingReturn(row);
  const state = settlementState(row, pending);
  const returned = part.replacementClaims.reduce((sum, claim) => sum + claim.qty, 0);
  const qtyDelta = actualQty - part.qty;
  const amountDelta = actualAmount - part.amount;
  if (state.settlementVersion !== dto.expectedVersion || (!part.qty && !part.amount) ||
      (dto.expectedReturnedQty !== undefined && dto.expectedReturnedQty !== returned)) {
    throw new ConflictException('Penyelesaian retur berubah atau sudah dibatalkan. Muat ulang pesanan.');
  }
  if ((!qtyDelta && !amountDelta) || actualQty < returned || qtyDelta > pending.remainingReplacementQty ||
      amountDelta > pending.remainingRefundAmount) {
    throw new ConflictException('Periksa perubahan, sisa klaim dan jumlah barang yang sudah diretur ulang.');
  }
  if (dto.date < state.minimumSettlementDate || date.getTime() > Date.now()) {
    throw new BadRequestException('Tanggal koreksi harus antara aktivitas terakhir dan hari ini.');
  }
  await assertPeriodOpen(tx, businessId, date);
  if (refund) {
    // A reduction reverses money on the original refund's current account.
    const payment = await tx.supplierPayment.findFirst({
      where: { purchaseOrderId: id, requestId: part.requestId, kind: 'supplier_refund' }, select: { cashAccountId: true },
    });
    await assertCashAccount(tx, businessId, row.purchaseOrder.currencyCode, date, payment?.cashAccountId);
    await checkCashOutflow(tx, businessId, payment?.cashAccountId, -amountDelta, row.purchaseOrder.currencyMinorUnit);
  }
  const productId = row.receiptItem.stockProductId;
  if (productId && qtyDelta < 0) await assertStockAvailable(tx, businessId, productId, part, -qtyDelta);

  const revision = part.corrections.length + 1;
  const result = await tx.purchaseReturnSettlement.updateMany({
    where: { id: settlementId, purchaseReturnId: returnId, qty: part.qty, amount: part.amount,
      corrections: { none: { revision: { gte: revision } } } },
    data: { qty: actualQty, amount: actualAmount },
  });
  if (!result.count) throw new ConflictException('Penyelesaian retur berubah. Muat ulang pesanan.');
  const correction = await tx.purchaseReturnSettlementCorrection.create({ data: {
    settlementId, requestId, payloadHash, revision, previousAmount: part.amount, actualAmount,
    previousQty: part.qty, actualQty, date, reason, actorId: actor.id, actorName: actor.email,
  } });
  // Receipts and the original debt allocation never change here. Only money
  // actually returned, stock received, and the outstanding claim move.
  const complete = amountDelta === pending.remainingRefundAmount && qtyDelta === pending.remainingReplacementQty;
  await tx.purchaseReturn.update({ where: { id: returnId }, data: {
    settledAt: complete ? date : null, settlementRequestId: complete ? requestId : null,
    settlementActorId: complete ? actor.id : null, settlementActorName: complete ? actor.email : null,
    refundMethod: complete ? part.refundMethod : null,
  } });
  if (refund) {
    await tx.supplierPayment.create({ data: {
      purchaseOrderId: id, kind: 'supplier_refund_correction', requestId, amount: -amountDelta,
      date, note: reason, actorId: actor.id, actorName: actor.email,
    } });
  } else if (productId) {
    const received = row.qty - pending.remainingReplacementQty;
    await moveStock(tx, {
      businessId, productId, delta: qtyDelta, kind: 'purchase_replacement_correction', actorId: actor.id,
      reference: row.purchaseOrder.orderNumber, currencyCode: row.purchaseOrder.currencyCode, reason,
      sourceId: correction.id, reverseSource: returnId, previouslyReversed: received + Math.min(0, qtyDelta),
    });
  }
  await tx.auditLog.create({ data: {
    businessId, userId: actor.id, action: 'correct-purchase-return-settlement', resource: 'purchase-order', resourceId: id,
    changes: JSON.stringify({ returnId, settlementId, correctionId: correction.id, revision, date, reason,
      currencyCode: row.purchaseOrder.currencyCode, previousAmount: documentAmount(part.amount),
      actualAmount: documentAmount(actualAmount), previousQty: part.qty, actualQty, cancelled: !actualQty && !actualAmount }),
  } });
}
