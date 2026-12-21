import { BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { POSPaymentMethod, POSReturn, Prisma } from '@prisma/client';
import { documentAmount } from '../payments/payment-receipt';
import type { Adjustment, Ticket } from './pos-adjustment.service';
import { restoreStock } from './restore-stock';

type Tx = Prisma.TransactionClient;
type ReturnedLine = { id: string; qty: number; restock: boolean };
type RecordedLine = ReturnedLine & { productName: string; amount: number | string };
const invalid = () => new BadRequestException('Pilih barang, jumlah tersisa, dan kondisi barang yang dikembalikan.');
const conflict = () => new ConflictException('Rincian retur tidak sesuai dengan struk asal.');

export function returnItems(refund: Pick<POSReturn, 'items'>) {
  let lines: RecordedLine[];
  try { lines = JSON.parse(refund.items); } catch { throw conflict(); }
  if (!Array.isArray(lines) || !lines.length || lines.some(line => !line?.id ||
    !Number.isInteger(line.qty) || line.qty < 1 || typeof line.restock !== 'boolean')) throw conflict();
  return lines.map(({ id, qty, restock, productName, amount }) => ({ id, qty, restock, productName, amount }));
}

export function returnedLines(refunds: Pick<POSReturn, 'items'>[]) {
  const previous = new Map<string, { id: string; qty: number; restocked: number }>();
  for (const refund of refunds) {
    for (const { id, qty, restock } of returnItems(refund)) {
      const line = previous.get(id) ?? { id, qty: 0, restocked: 0 };
      line.qty += qty;
      if (restock) line.restocked += qty;
      previous.set(id, line);
    }
  }
  return previous;
}

function portion(value: bigint, weight: bigint, all: bigint) {
  return all === 0n ? 0n : (value * weight + all / 2n) / all;
}

// Split the receipt's net amount and tax by running subtotal, then split each
// line by cumulative returned quantity. Returning the last unit consumes the
// exact remainder, independent of the number or order of partial refunds.
function allocate(row: Ticket, input: Adjustment['items']) {
  if (!input?.length) throw invalid();
  if (row.items.some(item => item.costAmount === null)) {
    throw new ConflictException('Lengkapi HPP struk di Laba Rugi sebelum mencatat retur.');
  }
  const requested = new Map(input.map(line => [line.id, line]));
  const previous = returnedLines(row.returns);
  const lines = [];
  let prefix = 0n;
  const net = row.total - row.taxAmount;
  if (net !== row.subtotal - row.discount || net < 0n) throw conflict();
  const netAt = (subtotal: bigint) => portion(net, subtotal, row.subtotal);
  const taxAt = (base: bigint) => portion(row.taxAmount, base, net);
  for (const item of row.items) {
    const start = netAt(prefix);
    prefix += item.amount;
    const selected = requested.get(item.id);
    if (!selected) continue;
    requested.delete(item.id);
    const { qty, restock } = selected;
    const old = previous.get(item.id);
    const prevQty = old?.qty ?? 0;
    const previousQty = old?.restocked ?? 0;
    if (!qty || !Number.isInteger(qty) || qty < 1 || qty > item.qty - prevQty ||
        typeof restock !== 'boolean' || selected.unitPrice !== undefined) throw invalid();
    const part = (value: bigint, n: number) => portion(value, BigInt(n), BigInt(item.qty));
    const base = netAt(prefix) - start;
    const before = part(base, prevQty);
    const after = part(base, prevQty + qty);
    const tax = taxAt(start + after) - taxAt(start + before);
    const cost = BigInt(item.costAmount!);
    const restoredCost = restock ? part(cost, previousQty + qty) - part(cost, previousQty) : 0n;
    lines.push({
      id: item.id, productName: item.productName, qty, restock, previousQty,
      amount: documentAmount(after - before + tax), tax: documentAmount(tax), restoredCost,
      // Compare the allocated net with the list price. Independently rounding
      // two discounted subtotals can make a middle unit's discount negative.
      discount: documentAmount(item.unitPrice * BigInt(qty) - (after - before)),
    });
  }
  if (requested.size) throw invalid();
  if (prefix !== row.subtotal) throw conflict();
  return lines;
}

// Do not reverse a legacy record if its quantities no longer account for its
// refund, tax or cost. The sale's original allocations remain authoritative.
export function assertReturnAllocation(row: Ticket, target: POSReturn) {
  const recorded = returnItems(target);
  const original = allocate({ ...row, returns: row.returns.slice(1) }, recorded);
  if (original.length !== recorded.length || original.some((line, i) =>
      line.id !== recorded[i].id || line.amount !== recorded[i].amount) ||
      original.reduce((sum, line) => sum + BigInt(line.amount), 0n) !== target.total ||
      original.reduce((sum, line) => sum + BigInt(line.tax), 0n) !== target.taxAmount ||
      original.reduce((sum, line) => sum + line.restoredCost, 0n).toString() !== target.costAmount) throw conflict();
}

export function refundShift(tx: Tx, row: Ticket, userId: string) {
  return tx.pOSSession.findFirst({
    where: { businessId: row.businessId, cashierId: userId, closedAt: null,
      currencyCode: row.currencyCode, currencyMinorUnit: row.currencyMinorUnit },
    select: { id: true, drawerAccountId: true },
  });
}

export function drawerAccount(assigned: string | null, requested: string | null | undefined, fallback: string | null) {
  if (assigned && requested && assigned !== requested) {
    throw new ConflictException('Gunakan rekening laci yang terhubung dengan sif tunai ini.');
  }
  return assigned ?? fallback;
}

export async function planReturn(tx: Tx, row: Ticket, userId: string, dto: Adjustment,
  paymentMethod: POSPaymentMethod, cashAccountId: string | null, target: POSReturn | null) {
  const remainingReturns = target ? row.returns.slice(1) : row.returns;
  const lines = allocate({ ...row, returns: remainingReturns }, dto.items);
  if (target) {
    const before = returnItems(target);
    if (before.length === lines.length && lines.every((line, i) =>
      line.id === before[i].id && line.qty === before[i].qty && line.restock === before[i].restock)) {
      throw new ConflictException('Belum ada perubahan pada retur.');
    }
  }
  const total = lines.reduce((sum, item) => sum + BigInt(item.amount), 0n);
  const taxAmount = lines.reduce((sum, item) => sum + BigInt(item.tax), 0n);
  const discount = lines.reduce((sum, item) => sum + BigInt(item.discount), 0n);
  const remaining = row.total - remainingReturns.reduce((sum, item) => sum + item.total, 0n);
  if (total > remaining || total < taxAmount || taxAmount < 0n) throw conflict();
  let sessionId = target?.sessionId ?? null;
  if (target && paymentMethod === 'cash' && total > 0n && !sessionId) {
    throw new ConflictException('Retur awal tidak memakai laci. Batalkan lalu catat retur tunai baru.');
  }
  if (!target && paymentMethod === 'cash' && total > 0n) {
    const shift = await refundShift(tx, row, userId);
    if (!shift) throw new ConflictException('Buka sif dengan mata uang struk untuk mencatat pengembalian tunai.');
    sessionId = shift.id;
    cashAccountId = drawerAccount(shift.drawerAccountId, dto.cashAccountId, cashAccountId);
  }
  const data = { businessId: row.businessId, transactionId: row.id, total, taxAmount, sessionId,
    currencyCode: row.currencyCode!, currencyMinorUnit: row.currencyMinorUnit!, paymentMethod,
    cashAccountId: target || total ? cashAccountId : null };
  return { data, lines, remaining, discount };
}

type Refund = Awaited<ReturnType<typeof planReturn>>;

export async function postReturn(tx: Tx, refund: Refund, actorId: string,
  reference: string, createdAt: Date, reason: string, target?: POSReturn) {
  const id = randomUUID();
  let cost = 0n;
  const items = [];
  for (const { previousQty, restoredCost, ...line } of refund.lines) {
    if (!target && line.restock) await restoreStock(tx, {
      businessId: refund.data.businessId, actorId, itemId: line.id, qty: line.qty,
      previousQty, sourceId: id + ':' + line.id, reference, reason, createdAt,
    });
    // Inventory may use a different currency. Reverse only the sale's recorded
    // cost, including an owner's later review in the receipt currency.
    cost += restoredCost;
    items.push({ ...line, costAmount: restoredCost.toString() });
  }
  await tx.pOSReturn.create({ data: { ...refund.data, id, costAmount: cost.toString(), items: JSON.stringify(items),
    reason, createdAt: target?.createdAt ?? createdAt, ...(target && { replacesId: target.id, revisedAt: createdAt }) } });
}

export async function reviseReturn(tx: Tx, row: Ticket, target: POSReturn, refund: Refund | null,
  actorId: string, now: Date, reason: string) {
  const { count } = await tx.pOSReturn.updateMany({
    where: { businessId: row.businessId, id: target.id, transactionId: row.id, cancelledAt: null },
    data: { cancelledAt: now },
  });
  if (!count) throw conflict();
  // Apply only the difference. A unit that stays on the shelf keeps its share
  // of the originally rounded cost even if adjacent units have since been sold.
  const earlier = returnedLines(row.returns.slice(1));
  const before = returnedLines([target]);
  const after = new Map(refund?.lines.map(line => [line.id, line.restock ? line.qty : 0]));
  for (const item of row.items) {
    const oldQty = before.get(item.id)?.restocked ?? 0;
    const newQty = after.get(item.id) ?? 0;
    if (newQty === oldQty) continue;
    await restoreStock(tx, {
      businessId: row.businessId, actorId, itemId: item.id, qty: newQty - oldQty, correction: true,
      previousQty: (earlier.get(item.id)?.restocked ?? 0) + Math.min(oldQty, newQty),
      sourceId: target.id + ':' + item.id, reference: row.receiptNumber, reason, createdAt: now,
    });
  }
  if (refund) await postReturn(tx, refund, actorId, row.receiptNumber, now, reason, target);
}
