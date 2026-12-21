import { BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { POSPaymentMethod, POSReturn, Prisma } from '@prisma/client';
import { documentAmount } from '../payments/payment-receipt';
import type { Adjustment, Ticket } from './pos-adjustment.service';
import { restoreStock } from './restore-stock';

type Tx = Prisma.TransactionClient;
type ReturnedLine = { id: string; qty: number; restock: boolean };
const invalid = () => new BadRequestException('Pilih barang, jumlah tersisa, dan kondisi barang yang dikembalikan.');
const conflict = () => new ConflictException('Rincian retur tidak sesuai dengan struk asal.');

export function returnedLines(refunds: Pick<POSReturn, 'items'>[]) {
  const previous = new Map<string, { id: string; qty: number; restocked: number }>();
  for (const refund of refunds) {
    for (const { id, qty, restock } of JSON.parse(refund.items) as ReturnedLine[]) {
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

export async function planReturn(tx: Tx, row: Ticket, userId: string, input: Adjustment['items'],
  paymentMethod: POSPaymentMethod, cashAccountId: string | null) {
  const lines = allocate(row, input);
  const total = lines.reduce((sum, item) => sum + BigInt(item.amount), 0n);
  const taxAmount = lines.reduce((sum, item) => sum + BigInt(item.tax), 0n);
  const discount = lines.reduce((sum, item) => sum + BigInt(item.discount), 0n);
  const remaining = row.total - row.returns.reduce((sum, item) => sum + item.total, 0n);
  if (total > remaining || total < taxAmount || taxAmount < 0n) throw conflict();
  let sessionId: string | null = null;
  if (paymentMethod === 'cash' && total > 0n) {
    const shift = await tx.pOSSession.findFirst({
      where: { businessId: row.businessId, cashierId: userId, closedAt: null,
        currencyCode: row.currencyCode, currencyMinorUnit: row.currencyMinorUnit },
      select: { id: true },
    });
    if (!shift) throw new ConflictException('Buka sif dengan mata uang struk untuk mencatat pengembalian tunai.');
    sessionId = shift.id;
  }
  const data = { businessId: row.businessId, transactionId: row.id, total, taxAmount, sessionId,
    currencyCode: row.currencyCode!, currencyMinorUnit: row.currencyMinorUnit!, paymentMethod,
    cashAccountId: total ? cashAccountId : null };
  return { data, lines, remaining, discount };
}

export async function postReturn(tx: Tx, refund: Awaited<ReturnType<typeof planReturn>>, actorId: string,
  reference: string, createdAt: Date, reason: string) {
  const id = randomUUID();
  let cost = 0n;
  const items = [];
  for (const { previousQty, restoredCost, ...line } of refund.lines) {
    if (line.restock) await restoreStock(tx, {
      businessId: refund.data.businessId, actorId, itemId: line.id, qty: line.qty,
      previousQty, sourceId: id + ':' + line.id, reference, reason, createdAt,
    });
    // Inventory may use a different currency. Reverse only the sale's recorded
    // cost, including an owner's later review in the receipt currency.
    cost += restoredCost;
    items.push({ ...line, costAmount: restoredCost.toString() });
  }
  await tx.pOSReturn.create({ data: { ...refund.data, id, costAmount: cost.toString(), items: JSON.stringify(items), reason, createdAt } });
}
