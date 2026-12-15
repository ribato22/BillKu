import type { SalesReturn } from '@prisma/client';

type Refund = Pick<SalesReturn, 'id' | 'invoiceId' | 'refundAmount' | 'replacementId' | 'createdAt' | 'reversedAt'>;
type Portion<T> = {
  origin: T;
  amount: bigint;
  remaining: bigint;
  activeId?: string;
  reversals: { row: T; date: Date; amount: bigint }[];
};

// A replacement stores the full revised amount. Increases create a new outflow,
// while decreases unwind the newest portions first, on their original accounts.
export function refundPortions<T extends Refund>(rows: T[], end?: Date) {
  const byId = new Map(rows.filter(r => !end || r.createdAt < end).map(r => [r.id, r]));
  const next = new Map<string, T>();
  const replacements = new Set<string>();
  for (const row of byId.values()) {
    if (!row.reversedAt || (end && row.reversedAt >= end) || !row.replacementId) continue;
    const replacement = byId.get(row.replacementId);
    if (replacement?.invoiceId !== row.invoiceId) continue;
    next.set(row.id, replacement);
    replacements.add(replacement.id);
  }

  const result: Portion<T>[] = [];
  for (const root of byId.values()) {
    if (replacements.has(root.id)) continue;
    const active: Portion<T>[] = [];
    let previous = 0n;
    for (let row: T | undefined = root; row; row = next.get(row.id)) {
      const amount = row.refundAmount - previous;
      if (amount > 0n) {
        const part: Portion<T> = { origin: row, amount, remaining: amount, reversals: [] };
        active.push(part);
        result.push(part);
      }
      if (!row.reversedAt || (end && row.reversedAt >= end)) {
        for (const part of active) part.activeId = row.id;
        break;
      }
      const revised = next.get(row.id)?.refundAmount ?? 0n;
      previous = revised < row.refundAmount ? revised : row.refundAmount;
      let undo = row.refundAmount - previous;
      while (undo > 0n && active.length) {
        const part = active[active.length - 1];
        const removed = undo < part.remaining ? undo : part.remaining;
        part.reversals.push({ row, date: row.reversedAt, amount: removed });
        part.remaining -= removed;
        if (!part.remaining) active.pop();
        undo -= removed;
      }
    }
  }
  return result;
}
