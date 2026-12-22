import type { Prisma } from '@prisma/client';
import { currencyScale } from '../reports/report-currency';

type Posting = {
  source: 'payment' | 'balanceRefund'; id: string; date: Date; amount: bigint; digits: number;
};

// A correction deletes the original and issues a fresh row. If the old row
// was already counted, only its difference from the last replacement belongs
// to this handover. A cancelled replacement leaves just the reversal.
export async function netReplacements(tx: Prisma.TransactionClient, businessId: string, currencyCode: string,
  cashAccountId: string, start: Date, now: Date, date: { gte: Date; lt: Date }, active: Posting[]) {
  const createdAt = { gt: start, lte: now };
  const invoice = { businessId, currencyCode, customer: { businessId } };
  const changes = await tx.auditLog.findMany({
    where: { businessId, createdAt, resource: { in: ['payment', 'customer-balance'] }, action: { in: ['cancel', 'correct'] } },
    select: { resource: true, resourceId: true, action: true, changes: true },
  });
  if (!changes.length) return active;
  const payments: string[] = [], balances: string[] = [];
  const links = new Map<string, string>();
  for (const change of changes) {
    const data = change.changes && JSON.parse(change.changes);
    if (data?.currencyCode !== currencyCode) continue;
    const payment = change.resource === 'payment';
    const replacement = payment ? data.replacementPaymentId : data.replacementId;
    if (replacement) links.set(change.resourceId, replacement);
    // Payment corrections write both a cancellation and a correction audit.
    if (data.cashAccountId === cashAccountId && (!payment || change.action === 'cancel')) {
      (payment ? payments : balances).push(change.resourceId);
    }
  }
  const result = new Map(active.map(row => [row.id, row]));
  function reverse(old: Posting) {
    let id = old.id;
    for (let i = 0; i < links.size && links.has(id); i++) id = links.get(id)!;
    const next = result.get(id);
    // Moving the date of an already counted payment into this window
    // brings in only the difference. Ignore unrelated backdated reversals.
    if (old.date >= date.lt || (old.date < date.gte && !next)) return;
    const digits = Math.max(old.digits, next?.digits ?? 0);
    const amount = (next ? next.amount * currencyScale(next.digits, digits) : 0n) -
      old.amount * currencyScale(old.digits, digits);
    result.set(id, { source: old.source, id, date: next?.date ?? old.date, amount, digits });
  }
  if (payments.length) {
    const prior = await tx.cancelledPayment.findMany({
      where: { invoice, currencyCode, id: { in: payments }, createdAt: { lte: start }, cancelledAt: createdAt },
      select: { id: true, date: true, amount: true, invoice: { select: { currencyMinorUnit: true } } },
    });
    for (const p of prior) reverse({ source: 'payment', id: p.id, date: p.date, amount: p.amount, digits: p.invoice.currencyMinorUnit });
  }
  if (balances.length) {
    // Archived proofs keep the posting day, but the recording time belongs
    // to the original refund audit or to a preceding replacement.
    const [originals, replacements, archived] = await Promise.all([
      tx.auditLog.findMany({ where: { businessId, resource: 'customer-balance', action: 'refund',
        resourceId: { in: balances }, createdAt: { lte: start } }, select: { resourceId: true } }),
      tx.customerBalanceReversal.findMany({ where: { businessId, sourceInvoice: invoice,
        replacementId: { in: balances }, createdAt: { lte: start } }, select: { replacementId: true } }),
      tx.customerBalanceReversal.findMany({ where: { businessId, sourceInvoice: invoice, id: { in: balances }, createdAt },
        select: { id: true, originalProof: true, sourceInvoice: { select: { currencyMinorUnit: true } } } }),
    ]);
    const counted = new Set([...originals.map(r => r.resourceId), ...replacements.map(r => r.replacementId)]);
    for (const row of archived) {
      if (!counted.has(row.id)) continue;
      const proof = JSON.parse(row.originalProof);
      const when = new Date(proof.date + 'T00:00:00+07:00');
      if (proof.kind === 'refund' && Number.isFinite(when.getTime())) {
        reverse({ source: 'balanceRefund', id: row.id, date: when, amount: -BigInt(proof.amount),
          digits: row.sourceInvoice.currencyMinorUnit });
      }
    }
  }
  return [...result.values()].sort((a, b) => a.source === b.source ? a.id.localeCompare(b.id) : a.source === 'payment' ? -1 : 1);
}
