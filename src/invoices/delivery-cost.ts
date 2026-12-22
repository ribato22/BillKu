import { Prisma } from '@prisma/client';
import { availablePortion, portion } from './return-allocation';

export function deliveryEvidence(businessId: string, through?: Prisma.DateTimeFilter) {
  return { deliveryNotes: {
    where: { businessId, confirmedAt: { ...through, not: null } },
    orderBy: { id: 'asc' },
    select: { confirmedAt: true, items: {
      where: { invoiceItemId: { not: null } }, orderBy: { id: 'asc' },
      select: { id: true, invoiceItemId: true, qty: true, stockDeducted: true, stockProductId: true,
        corrections: { where: { createdAt: through }, orderBy: { id: 'asc' }, select: { actualQty: true, createdAt: true } } },
    } },
  } } as const;
}

type Evidence = Prisma.InvoiceGetPayload<{ select: ReturnType<typeof deliveryEvidence> }>;
type Delivery = Evidence['deliveryNotes'][number]['items'][number];
export type ValuedDelivery = Delivery & { at: Date; value: bigint | null };
type Document = { currencyCode: string; currencyMinorUnit: number; deliveriesAtCost?: ValuedDelivery[] };

// Load immutable stock events in batches. A later purchase, catalog edit or
// revaluation must never change the cost of a delivery already made.
export async function attachDeliveryCosts(db: Prisma.TransactionClient, businessId: string, invoices: (Document & Evidence)[]) {
  const lines = invoices.flatMap(invoice => invoice.deliveryNotes.flatMap(note => note.items
    .filter(line => note.confirmedAt && line.stockDeducted > 0)
    .map(line => ({ invoice, line, at: note.confirmedAt! }))));
  if (!lines.length) return;
  // Ledger values use catalog precision. Legacy invoices can use a different
  // unit even when the ISO code matches. Don't reinterpret cents as dollars.
  const currencies = await db.currency.findMany({ select: { code: true, minorUnit: true } });
  const digits = new Map(currencies.map(row => [row.code, row.minorUnit]));
  for (let offset = 0; offset < lines.length; offset += 450) {
    const batch = lines.slice(offset, offset + 450);
    const rows = await db.stockMovement.findMany({
      where: { businessId, kind: 'delivery', sourceId: { in: batch.map(({ line }) => line.id) } },
      select: { sourceId: true, productId: true, currencyCode: true, delta: true, previousValue: true, stockValue: true },
    });
    const byLine = new Map(rows.map(row => [row.sourceId, row]));
    for (const { invoice, line, at } of batch) {
      const movement = byLine.get(line.id);
      let value: bigint | null = null;
      if (movement && movement.productId === line.stockProductId && movement.currencyCode === invoice.currencyCode &&
          digits.get(invoice.currencyCode) === invoice.currencyMinorUnit &&
          movement.delta === -line.stockDeducted && line.qty.eq(line.stockDeducted) &&
          /^\d+$/.test(movement.previousValue ?? '') && /^\d+$/.test(movement.stockValue ?? '')) {
        const outflow = BigInt(movement.previousValue!) - BigInt(movement.stockValue!);
        if (outflow >= 0n) value = outflow;
      }
      (invoice.deliveriesAtCost ??= []).push({ ...line, at, value });
    }
  }
}

type ReturnLine = { deliveryItemId: string | null; restock: boolean; qty: Prisma.Decimal; costAmount: string | null };
type Reduction = { amount: bigint; qty: Prisma.Decimal; lines: ReturnLine[] };
const zero = new Prisma.Decimal(0);

// Replace only the issued share that actually left stock. Reversals consume
// the same cumulative, half-up portion used by the stock ledger. Damaged
// returns are an immediate loss instead of cost awaiting payment.
export function deliveryDifference(deliveries: ValuedDelivery[], ordered: Prisma.Decimal, original: bigint,
  returned: Reduction | undefined, before?: Date) {
  let units = zero, actual = 0n, damage = 0n, issuedDamage = 0n, unverifiedCount = 0;
  for (const line of deliveries) {
    if (before && line.at >= before) continue;
    let qty = line.qty;
    for (const correction of line.corrections) {
      if (!before || correction.createdAt < before) qty = Prisma.Decimal.min(qty, correction.actualQty);
    }
    let damaged = zero, priorLoss = 0n;
    for (const part of returned?.lines ?? []) {
      if (part.deliveryItemId !== line.id) continue;
      qty = qty.minus(part.qty);
      if (!part.restock) {
        damaged = damaged.plus(part.qty);
        priorLoss += BigInt(part.costAmount!);
      }
    }
    if (qty.isZero() && damaged.isZero()) continue;
    if (line.value === null || qty.isNegative() || units.plus(qty).plus(returned?.qty ?? 0).gt(ordered)) {
      unverifiedCount++;
      continue;
    }
    const reversed = line.qty.minus(qty).minus(damaged);
    const loss = portion(line.value, reversed, reversed.plus(damaged), line.qty);
    units = units.plus(qty);
    damage += loss;
    issuedDamage += priorLoss;
    actual += portion(line.value, reversed.plus(damaged), line.qty, line.qty);
  }
  const issued = units.isZero() ? 0n :
    availablePortion(original, returned?.amount ?? 0n, returned?.qty ?? zero, units, ordered);
  return { issued: issued + issuedDamage, actual: actual + damage, saleDelta: actual - issued,
    lossDelta: damage - issuedDamage, unverifiedCount };
}
