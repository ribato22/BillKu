import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma, PurchaseOrder, PurchaseReturn } from '@prisma/client';
import { createHash } from 'node:crypto';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { documentAmount } from '../payments/payment-receipt';
import { moveStock } from '../products/stock-ledger';
import type { CorrectPurchaseReturnDto, PreviewReturnCorrectionDto } from './dto';
import { recordPurchaseReturn } from './purchase-returns';
import { setBalance } from './supplier-payments';

const digest = (data: unknown[]) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
type Claim = Pick<PurchaseReturn, 'id' | 'qty' | 'mode' | 'creditAmount' | 'refundAmount' | 'settledAt'> & {
  settlements: { id: string; qty: number; amount: bigint; corrections: { id: string }[] }[];
};

export function correctionState(order: PurchaseOrder, row: Claim, maxCorrectableQty: number, tracksStock: boolean) {
  const activeSettlement = row.settlements.some(s => s.qty || s.amount) ||
    (!!row.settledAt && (row.mode === 'replacement' || row.refundAmount > 0n) && !row.settlements.length);
  const correctionVersion = digest([order.id, row.id, row.mode, row.qty, String(row.creditAmount), String(row.refundAmount),
    String(order.receivedAmount), String(order.paidAmount), maxCorrectableQty, tracksStock,
    row.settlements.map(s => [s.id, s.qty, String(s.amount), s.corrections.length]).sort()]);
  return { activeSettlement, maxCorrectableQty, tracksStock, correctionVersion };
}

type Tx = Prisma.TransactionClient;

async function review(tx: Tx, businessId: string, id: string, returnId: string, dto: PreviewReturnCorrectionDto) {
  const row = await tx.purchaseReturn.findFirst({
    where: { id: returnId, purchaseOrder: { id, businessId },
      receiptItem: { receipt: { purchaseOrderId: id, billable: true }, item: { purchaseOrderId: id } } },
    include: {
      purchaseOrder: { include: { business: { select: { user: { select: { id: true, email: true } }, closingRevision: true } } } },
      receiptItem: { include: { item: { select: { unitPrice: true } },
        returns: { select: { id: true, qty: true, sourceSettlementId: true } } } },
      sourceSettlement: { select: { qty: true } },
      settlements: { select: { id: true, qty: true, amount: true, corrections: { select: { id: true } } } },
    },
  });
  if (!row) throw new NotFoundException('Retur pembelian tidak ditemukan.');
  const { purchaseOrder: order, receiptItem: line, sourceSettlement, mode } = row;
  const { actualQty } = dto;
  const when = new Date(Date.now());
  if (!Number.isInteger(actualQty) || actualQty < 0 || actualQty > 2147483647) {
    throw new BadRequestException('Isi jumlah retur yang benar atau nol untuk membatalkan.');
  }
  if (!row.qty || (mode !== 'refund' && mode !== 'replacement')) throw new ConflictException('Retur sudah berubah.');
  await assertPeriodOpen(tx, businessId, row.createdAt, when);
  const limit = (sourceSettlement?.qty ?? line.actualQty) - line.returns.reduce((n, r) =>
    r.sourceSettlementId === row.sourceSettlementId && r.id !== row.id ? n + r.qty : n, 0);
  const state = correctionState(order, row, limit, !!line.stockProductId);
  if (state.activeSettlement) throw new ConflictException('Batalkan penyelesaian retur terlebih dahulu.');
  if (dto.expectedVersion !== state.correctionVersion || actualQty === row.qty || actualQty > limit) {
    throw new ConflictException('Periksa perubahan jumlah, sisa barang, dan saldo terbaru.');
  }
  const stock = line.stockProductId ? await tx.product.findFirst({
    where: { businessId, id: line.stockProductId, trackStock: true },
    select: { currentStock: true, stockValue: true, updatedAt: true },
  }) : null;
  if (line.stockProductId && (!stock || stock.currentStock + row.qty < actualQty)) {
    throw new ConflictException('Stok tidak mencukupi atau pelacakan berubah. Periksa kartu stok.');
  }
  const total = line.item.unitPrice * BigInt(actualQty);
  const previousDebt = order.receivedAmount - order.paidAmount;
  const restoredDebt = previousDebt + row.creditAmount;
  const credit = mode === 'refund' ? (total < restoredDebt ? total : restoredDebt) : 0n;
  const refund = mode === 'refund' ? total - credit : 0n;
  if (refund > order.paidAmount + row.refundAmount) throw new ConflictException('Nilai retur melebihi pembelian.');
  const amounts = { previousQty: row.qty, actualQty, stockDelta: stock ? row.qty - actualQty : 0,
    previousDebt: documentAmount(previousDebt), remainingAmount: documentAmount(restoredDebt - credit),
    creditAmount: documentAmount(credit), refundAmount: documentAmount(refund), total: documentAmount(total) };
  const reviewVersion = digest([state.correctionVersion, order.business.closingRevision, jakartaDateKey(when), stock, amounts]);
  return { preview: { ...amounts, reviewVersion }, row, when, mode } as const;
}

export async function previewReturnCorrection(tx: Tx, businessId: string, id: string, returnId: string, dto: PreviewReturnCorrectionDto) {
  return (await review(tx, businessId, id, returnId, dto)).preview;
}

export async function correctReturn(tx: Tx, businessId: string, id: string, returnId: string, dto: CorrectPurchaseReturnDto) {
  const reason = dto.reason?.trim();
  if (!reason || reason.length > 300) throw new BadRequestException('Isi alasan perubahan hingga 300 karakter.');
  const requestId = 'correct-purchase-return:' + businessId + ':' + dto.requestId.toLowerCase();
  const payloadHash = digest([id, returnId, dto.expectedVersion, dto.actualQty, dto.reviewVersion, reason]);
  const prior = await tx.purchaseReturnCorrection.findUnique({ where: { requestId } });
  if (prior) {
    if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi koreksi sudah digunakan.');
    return;
  }
  const { preview, row, when, mode } = await review(tx, businessId, id, returnId, dto);
  if (dto.reviewVersion !== preview.reviewVersion) throw new ConflictException('Data berubah. Tinjau ulang koreksi retur.');
  const { purchaseOrder: order, receiptItem: line } = row;
  const actor = order.business.user;
  const actorFields = { actorId: actor.id, actorName: actor.email };
  // Keep the request and settlement history. Only the new claim can be settled.
  const retired = await tx.purchaseReturn.updateMany({
    where: { id: row.id, purchaseOrderId: id, qty: row.qty, correction: null },
    data: { qty: 0, total: 0n, creditAmount: 0n, refundAmount: 0n, settledAt: when,
      settlementActorId: actor.id, settlementActorName: actor.email },
  });
  if (!retired.count) throw new ConflictException('Retur sudah berubah. Muat ulang pesanan.');
  if (mode === 'refund') await setBalance(tx, order, order.receivedAmount + row.total, order.paidAmount + row.refundAmount);
  if (line.stockProductId) await moveStock(tx, {
    businessId, productId: line.stockProductId, kind: 'purchase_return_correction', delta: row.qty,
    sourceId: row.id, reverseSource: row.id, actorId: actor.id, currencyCode: order.currencyCode, reference: order.orderNumber, reason,
  });
  const replacementId = dto.actualQty ? await recordPurchaseReturn(tx, businessId, id, line.id, {
    requestId: dto.requestId, expectedVersion: dto.expectedVersion, mode, qty: dto.actualQty, reason,
    sourceSettlementId: row.sourceSettlementId ?? undefined,
  }, when) : null;
  await tx.purchaseReturnCorrection.create({ data: {
    returnId, replacementId, requestId, payloadHash, previousQty: row.qty, previousTotal: row.total,
    previousCreditAmount: row.creditAmount, previousRefundAmount: row.refundAmount, actualQty: dto.actualQty,
    ...actorFields, reason, createdAt: when,
  } });
  await tx.auditLog.create({ data: { businessId, userId: actor.id, resource: 'purchase-order', resourceId: id,
    action: replacementId ? 'correct-purchase-return' : 'cancel-purchase-return',
    changes: JSON.stringify({ returnId, replacementId, ...preview, reason, currencyCode: order.currencyCode }) } });
}
