import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { pendingCount, requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { getInvoiceBalance, invoiceBalanceRelations } from './invoice-balance';
import { PreviewSalesReturnDto } from './dto/sales-return.dto';
import { lineAmount } from './line-amount';

export const proofItems = { items: { orderBy: { id: 'asc' as const } } };
export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v)).digest('hex');
}

export async function returnState(tx: Prisma.TransactionClient, businessId: string, invoiceId: string, actorId: string,
  exclude?: { id: string; creditNoteId: string | null }) {
  const active = { reversedAt: null, ...(exclude && { id: { not: exclude.id } }) };
  const invoice = await tx.invoice.findFirst({
    where: { id: invoiceId, businessId, business: { userId: actorId }, customer: { businessId } },
    include: {
      _count: { select: { paymentLinks: pendingCount } },
      balanceUses: invoiceBalanceRelations.balanceUses,
      payments: { select: { amount: true, currencyCode: true, id: true }, orderBy: { id: 'asc' } },
      creditNotes: { where: { ...invoiceBalanceRelations.creditNotes.where, ...(exclude?.creditNoteId && { id: { not: exclude.creditNoteId } }) },
        select: { ...invoiceBalanceRelations.creditNotes.select, id: true }, orderBy: { id: 'asc' } },
      salesReturns: { include: proofItems, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] },
      items: { orderBy: { id: 'asc' }, include: {
        product: { select: { businessId: true, trackStock: true } }, issuedCost: true,
        returnItems: { where: { salesReturn: active }, select: { qty: true, amount: true, costAmount: true }, orderBy: { id: 'asc' } },
        deliveryItems: {
          where: { deliveryNote: { invoiceId, businessId, confirmedAt: { not: null } } },
          orderBy: [{ deliveryNote: { confirmedAt: 'asc' } }, { id: 'asc' }],
          include: {
            corrections: { orderBy: { actualQty: 'asc' }, take: 1, select: { actualQty: true } },
            returnItems: { where: { salesReturn: active }, select: { qty: true, restock: true }, orderBy: { id: 'asc' } },
          },
        },
      } },
    },
  });
  if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
  if (!['sent', 'partial', 'paid'].includes(invoice.status)) throw new ConflictException('Terbitkan faktur sebelum mencatat retur.');
  const balance = getInvoiceBalance(invoice);
  // Preview the invoice without the selected return. No temporary writes are needed.
  if (exclude && invoice.status === 'paid' && balance.remaining > 0n) invoice.status = 'partial';
  if (invoice.salesReturns.some(row => row.businessId !== businessId || row.currencyCode !== invoice.currencyCode)) {
    throw new ConflictException('Riwayat retur perlu diperiksa.');
  }
  let subtotal = 0n;
  const grossAt = (sum: bigint) => invoice.subtotal > 0n ? (invoice.total * sum + invoice.subtotal / 2n) / invoice.subtotal : 0n;
  const lines = invoice.items.map(item => {
    if (item.product && item.product.businessId !== businessId) throw new ConflictException('Produk asal tidak tersedia.');
    const allocated = grossAt(subtotal);
    subtotal += item.total;
    const gross = grossAt(subtotal) - allocated;
    const returned = item.returnItems.reduce((n, row) => n.plus(row.qty), new Prisma.Decimal(0));
    const allocatedGross = item.returnItems.reduce((n, row) => n + row.amount, 0n);
    const allocatedCost = item.returnItems.reduce((n, row) => n + BigInt(row.costAmount ?? 0), 0n);
    const deliveries = item.deliveryItems.map(delivery => {
      const actual = delivery.corrections[0]?.actualQty ?? delivery.qty;
      const available = delivery.returnItems.reduce((n, row) => n.minus(row.qty), actual);
      const restored = delivery.returnItems.reduce((n, row) => row.restock ? n.plus(row.qty) : n, delivery.qty.minus(actual));
      const eligible = !!item.product?.trackStock && delivery.stockDeducted > 0 && delivery.stockProductId === item.productId;
      return { id: delivery.id, available, eligible, restored: restored.toNumber(), stockProductId: delivery.stockProductId };
    });
    const tracked = !!item.product?.trackStock || deliveries.some(d => d.stockProductId !== null);
    const restockableQty = deliveries.reduce((n, d) => d.eligible ? n.plus(d.available) : n, new Prisma.Decimal(0));
    // A zero-price invoice can only have a physical return. An undelivered
    // unit has no receivable to cancel and must never add stock.
    const outstanding = item.qty.minus(returned);
    const availableQty = invoice.total === 0n
      ? Prisma.Decimal.min(outstanding, deliveries.reduce((n, d) => n.plus(d.available), new Prisma.Decimal(0)))
      : outstanding;
    const issued = item.issuedCost;
    const cost = issued && issued.invoiceId === invoiceId && issued.currencyCode === invoice.currencyCode && issued.unitCost !== null
      ? (issued.lineCost === null ? lineAmount(item.qty, issued.unitCost) : BigInt(issued.lineCost)) : null;
    return { id: item.id, description: item.description, gross, cost, qty: item.qty, returned, tracked, allocatedGross, allocatedCost,
      availableQty, restockableQty, deliveries };
  });
  const version = digest([invoiceId, invoice.status, invoice.currencyCode, invoice.total, invoice.payments, invoice.creditNotes, balance.overpaid,
    invoice.salesReturns.map(row => [row.id, row.reversedAt, ...(row.cashAccountId ? [row.cashAccountId] : [])]), lines]);
  const activeReturns = invoice.salesReturns.filter(row => !row.reversedAt && row.id !== exclude?.id);
  return { invoice, version, lines, balance, subtotal, activeReturns };
}

const Money = Prisma.Decimal.clone({ precision: 50 });
export function portion(amount: bigint, before: Prisma.Decimal, after: Prisma.Decimal, ordered: Prisma.Decimal) {
  // Difference between cumulative amounts makes the last return absorb any rounding remainder.
  const at = (qty: Prisma.Decimal) => BigInt(new Money(amount.toString()).times(qty).div(ordered).toFixed(0, Prisma.Decimal.ROUND_HALF_UP));
  return at(after) - at(before);
}

// A correction can leave later, already issued receipts in place. Preserve
// their exact amounts and distribute any rounding remainder over the open units.
export function availablePortion(amount: bigint, allocated: bigint, before: Prisma.Decimal, qty: Prisma.Decimal, ordered: Prisma.Decimal) {
  const zero = new Money(0);
  if (allocated > amount || allocated < 0n || !ordered.gt(before)) throw new ConflictException('Periksa nilai retur sebelumnya.');
  return portion(amount, zero, before, ordered) === allocated
    ? portion(amount, before, before.plus(qty), ordered)
    : portion(amount - allocated, zero, qty, ordered.minus(before));
}

type Part = Prisma.SalesReturnItemUncheckedCreateWithoutSalesReturnInput & { previouslyReversed: number };
export function allocateReturn(state: Awaited<ReturnType<typeof returnState>>, dto: PreviewSalesReturnDto) {
  const { invoice, balance, lines } = state;
  requireNoPendingPayment(invoice._count.paymentLinks);
  if (dto.expectedVersion !== state.version) throw new ConflictException('Faktur berubah. Muat ulang sebelum mencatat retur.');
  if (!dto.items.length || new Set(dto.items.map(i => i.invoiceItemId)).size !== dto.items.length) {
    throw new BadRequestException('Pilih minimal satu baris faktur tanpa duplikasi.');
  }
  const freeInvoice = invoice.total === 0n;
  if (invoice.total < 0n || invoice.subtotal !== state.subtotal || invoice.subtotal < 0n ||
      (!freeInvoice && invoice.subtotal === 0n) ||
      (freeInvoice && (invoice.discountAmount !== invoice.subtotal || invoice.taxAmount !== 0n ||
        balance.totalCredited !== 0n || balance.totalPaid !== 0n)) ||
      !Number.isSafeInteger(Number(invoice.total)) || balance.overpaid || (invoice.status === 'paid' && balance.remaining)) {
    throw new ConflictException('Periksa rincian dan saldo faktur sebelum membuat retur.');
  }
  const parts: Part[] = [];
  for (const row of dto.items) {
    const line = lines.find(l => l.id === row.invoiceItemId);
    if (!line || typeof row.restock !== 'boolean' || !Number.isFinite(row.qty) || row.qty <= 0 ||
        new Prisma.Decimal(row.qty).decimalPlaces() > 6 || (line.tracked && !Number.isSafeInteger(row.qty))) {
      throw new BadRequestException('Periksa baris retur. Jumlah produk dengan stok harus bulat.');
    }
    let pending = new Prisma.Decimal(row.qty);
    if (pending.gt(line.availableQty) || (row.restock && pending.gt(line.restockableQty))) {
      throw new ConflictException('Jumlah melebihi sisa retur atau stok yang pernah diserahkan.');
    }
    let before = line.returned;
    let grossUsed = line.allocatedGross, costUsed = line.allocatedCost;
    const take = (qty: Prisma.Decimal, source?: typeof line.deliveries[number]) => {
      const after = before.plus(qty);
      const amount = availablePortion(line.gross, grossUsed, before, qty, line.qty);
      const cost = line.cost === null ? null : availablePortion(line.cost, costUsed, before, qty, line.qty);
      parts.push({
        invoiceItemId: line.id, description: line.description, qty, deliveryItemId: source?.id ?? null,
        stockProductId: source?.stockProductId ?? null, restock: row.restock, previouslyReversed: source?.restored ?? 0,
        amount, costAmount: cost?.toString() ?? null,
      });
      grossUsed += amount;
      costUsed += cost ?? 0n;
      before = after;
      pending = pending.minus(qty);
    };
    // Allocate once per original shipment. Unshipped cancellations never create inventory.
    for (const delivery of line.deliveries) {
      if (pending.isZero()) break;
      if (!delivery.available.gt(0) || (row.restock && !delivery.eligible)) continue;
      take(Prisma.Decimal.min(delivery.available, pending), delivery);
    }
    if (pending.gt(0)) {
      if (row.restock || freeInvoice) throw new ConflictException('Tidak ada penyerahan untuk stok ini.');
      take(pending);
    }
  }
  const total = parts.reduce((n, part) => n + BigInt(part.amount), 0n);
  const creditAmount = total < balance.remaining ? total : balance.remaining;
  const refundAmount = total - creditAmount;
  const refunded = state.activeReturns.reduce((n, row) => n + row.refundAmount, 0n);
  if (total < 0n || refunded + refundAmount > balance.totalPaid) {
    throw new ConflictException('Nilai retur melebihi saldo dan dana yang dapat dikembalikan. Periksa nota kredit.');
  }
  return { total, creditAmount, refundAmount, remainingAfter: balance.remaining - creditAmount, parts };
}
