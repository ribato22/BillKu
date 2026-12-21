import type { Prisma } from '@prisma/client';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { isPeriodClosed } from '../common/period-lock';
import { currencyScale } from '../reports/report-currency';
import { documentAmount } from './payment-receipt';

type Tx = Prisma.TransactionClient;
export type PendingQris = {
  id: string; kind: 'sale' | 'refund'; date: string; ageDays: number; closed: boolean;
  amount: number | string; currencyCode: string; currencyMinorUnit: number;
  receiptNumber: string; accountId: string | null; account: string | null;
};

// Pending means there is no bank allocation. The sale and the refund have
// independent settlement dates, including refunds of previously settled sales.
export async function pendingQris(tx: Tx, businessId: string, asOf: Date, closedThrough: string | null) {
  const cutoff = jakartaDay(asOf);
  const where = { businessId, createdAt: { lt: jakartaDateRange(cutoff).lt }, paymentMethod: 'qris' as const,
    total: { gt: 0n } };
  const validSale = { businessId, session: { businessId }, voidedAt: null, currencyCode: { not: null },
    currencyMinorUnit: { not: null } };
  const fields = { id: true, total: true, createdAt: true, currencyCode: true, currencyMinorUnit: true,
    cashAccount: { select: { id: true, account: true, businessId: true, currencyCode: true } } } as const;
  const [sales, refunds] = await Promise.all([
    tx.pOSTransaction.findMany({ where: { ...where, ...validSale, bankAllocation: null },
      select: { ...fields, receiptNumber: true } }),
    tx.pOSReturn.findMany({ where: { ...where, transaction: validSale, cancelledAt: null, bankRefund: null },
      select: { ...fields, transaction: { select: { currencyCode: true, receiptNumber: true } } } }),
  ]);
  const rows: PendingQris[] = [];
  function add(row: Omit<typeof sales[number], 'receiptNumber'>, kind: PendingQris['kind'], receiptNumber: string) {
    const { currencyCode, currencyMinorUnit, cashAccount, createdAt } = row;
    if (!currencyCode || currencyMinorUnit == null ||
        (cashAccount && (cashAccount.businessId !== businessId || cashAccount.currencyCode !== currencyCode))) return;
    rows.push({ id: row.id, kind, date: jakartaDateKey(createdAt), ageDays: cutoff - jakartaDay(createdAt),
      closed: isPeriodClosed(closedThrough, createdAt), amount: documentAmount(row.total),
      receiptNumber, currencyCode, currencyMinorUnit, accountId: cashAccount?.id ?? null, account: cashAccount?.account ?? null });
  }
  for (const sale of sales) add(sale, 'sale', sale.receiptNumber);
  for (const refund of refunds) {
    if (refund.currencyCode === refund.transaction.currencyCode) add(refund, 'refund', refund.transaction.receiptNumber);
  }
  return rows.sort((a, b) => b.ageDays - a.ageDays || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

export function qrisTotals(rows: PendingQris[]) {
  const groups = new Map<string, { digits: number; sale: bigint; refund: bigint }>();
  for (const row of rows) {
    const group = groups.get(row.currencyCode) ?? { digits: 0, sale: 0n, refund: 0n };
    const digits = Math.max(group.digits, row.currencyMinorUnit);
    const scale = currencyScale(group.digits, digits);
    group.sale *= scale;
    group.refund *= scale;
    group.digits = digits;
    group[row.kind] += BigInt(row.amount) * currencyScale(row.currencyMinorUnit, digits);
    groups.set(row.currencyCode, group);
  }
  return [...groups].map(([currencyCode, { digits, sale, refund }]) => ({
    currencyCode, currencyMinorUnit: digits, gross: documentAmount(sale), refunded: documentAmount(refund),
    net: documentAmount(sale - refund),
  }));
}

// Only the last close for a still locked month is authoritative. Never
// reconstruct an approval from live data for archives predating this feature.
export async function archivedQris(tx: Tx, businessId: string, month: string) {
  const archive = await tx.monthlyClosure.findFirst({ where: { businessId, month, action: 'close' },
    orderBy: { revision: 'desc' }, select: { snapshot: true } });
  const rows: PendingQris[] = archive?.snapshot ? JSON.parse(archive.snapshot).pendingQris ?? [] : [];
  return new Map(rows.map(item => [item.kind + ':' + item.id, item]));
}

// A new close may carry a previously reviewed item, but cannot retroactively
// approve an entry from an older archive with no pending QRIS list.
export async function closingQris(tx: Tx, businessId: string, asOf: Date, closedThrough: string | null) {
  const rows = await pendingQris(tx, businessId, asOf, closedThrough);
  if (!closedThrough || !rows.some(item => item.closed)) return rows;
  const prior = await archivedQris(tx, businessId, closedThrough);
  return rows.filter(item => {
    if (!item.closed) return true;
    const saved = prior.get(item.kind + ':' + item.id);
    return saved && saved.date === item.date && saved.receiptNumber === item.receiptNumber &&
      saved.currencyCode === item.currencyCode && saved.currencyMinorUnit === item.currencyMinorUnit &&
      saved.accountId === item.accountId && saved.amount === item.amount;
  });
}
