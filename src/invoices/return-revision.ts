import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { PreviewReturnRevisionDto } from './dto/sales-return.dto';
import { allocateReturn, returnState } from './return-allocation';

export type ReturnState = Awaited<ReturnType<typeof returnState>>;
export type ReturnPlan = ReturnType<typeof allocateReturn>;

type Source = { invoiceItemId: string; description: string; qty: Prisma.Decimal | string | number | Prisma.DecimalJsLike;
  restock: boolean; deliveryItemId?: string | null; stockProductId?: string | null };

function equivalent(a: Source[], b: Source[]) {
  const group = (rows: Source[]) => {
    const result = new Map<string, Prisma.Decimal>();
    for (const row of rows) {
      const key = JSON.stringify([row.invoiceItemId, row.restock]);
      result.set(key, (result.get(key) ?? new Prisma.Decimal(0)).plus(row.qty.toString()));
    }
    return result;
  };
  const old = group(a), next = group(b);
  return old.size === next.size && [...old].every(([key, qty]) => next.get(key)?.eq(qty));
}

// Only the net change on each original shipment moves inventory. Unchanged
// units may have been sold again since the first return.
function inventoryChanges(state: ReturnState, before: Source[], after: Source[]) {
  const bySource = new Map<string, { productId: string; description: string; previous: number; next: number }>();
  for (const [side, items] of [['previous', before], ['next', after]] as const) {
    for (const item of items) {
      if (!item.restock) continue;
      const { deliveryItemId, stockProductId } = item;
      if (!deliveryItemId || !stockProductId) throw new ConflictException('Riwayat stok retur tidak lengkap.');
      const row = bySource.get(deliveryItemId) ?? {
        productId: stockProductId, description: item.description, previous: 0, next: 0,
      };
      row[side] += Number(item.qty);
      bySource.set(deliveryItemId, row);
    }
  }
  const deliveries = new Map(state.lines.flatMap(line => line.deliveries.map(row => [row.id, row] as const)));
  return [...bySource].flatMap(([id, row]) => {
    const delta = row.next - row.previous;
    if (!delta) return [];
    const shipment = deliveries.get(id);
    if (!shipment?.eligible || shipment.stockProductId !== row.productId) throw new ConflictException('Stok asal sudah berubah.');
    return [{ ...row, delta, deliveryId: id, previouslyReversed: shipment.restored + Math.min(row.next, row.previous) }];
  });
}

export async function revisionPlan(tx: Prisma.TransactionClient, current: ReturnState, returnId: string,
  actorId: string, dto: PreviewReturnRevisionDto) {
  const { invoice } = current;
  requireNoPendingPayment(invoice._count.paymentLinks);
  const prior = invoice.salesReturns.find(row => row.id === returnId);
  if (!prior) throw new NotFoundException('Retur tidak ditemukan.');
  if (prior.reversedAt || current.version !== dto.expectedVersion) {
    throw new ConflictException('Faktur atau retur sudah berubah. Muat ulang faktur.');
  }
  if (!Array.isArray(dto.items)) throw new BadRequestException('Periksa daftar barang retur.');
  if (prior.creditAmount && !invoice.creditNotes.some(note => note.id === prior.creditNoteId &&
      note.currencyCode === invoice.currencyCode && note.customerId === invoice.customerId &&
      note.businessId === invoice.businessId && note.appliedAmount === prior.creditAmount)) {
    throw new ConflictException('Nota kredit asal tidak sesuai dengan retur.');
  }
  const state = await returnState(tx, invoice.businessId, invoice.id, actorId, prior);
  const plan: ReturnPlan = dto.items.length ? allocateReturn(state, { ...dto, expectedVersion: state.version }) :
    { total: 0n, creditAmount: 0n, refundAmount: 0n, remainingAfter: state.balance.remaining, parts: [] };
  if (equivalent(prior.items, plan.parts)) throw new BadRequestException('Ubah jumlah atau pilihan stok sebelum menyimpan koreksi.');
  const changes = inventoryChanges(state, prior.items, plan.parts);
  const stockChanges = new Map<string, { description: string; delta: number }>();
  for (const change of changes) {
    const group = stockChanges.get(change.productId) ?? { description: change.description, delta: 0 };
    group.delta += change.delta;
    stockChanges.set(change.productId, group);
  }
  const products = await tx.product.findMany({
    where: { businessId: invoice.businessId, id: { in: [...stockChanges.keys()] } }, select: { id: true, currentStock: true },
  });
  for (const product of products) {
    const stock = product.currentStock + stockChanges.get(product.id)!.delta;
    if (stock < 0 || stock > 2147483647) throw new ConflictException('Stok tidak mencukupi atau melebihi kapasitas untuk koreksi ini.');
  }
  return { prior, state, plan, changes, stockChanges: [...stockChanges.values()].filter(row => row.delta),
    refundDelta: plan.refundAmount - prior.refundAmount };
}
