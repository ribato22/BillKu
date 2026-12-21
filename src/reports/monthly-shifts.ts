import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { documentAmount } from '../payments/payment-receipt';
import { shiftInclude, shiftView } from '../pos/shift';
import { reportDateRange, reportEndExclusive } from './report-period';

type Cashier = {
  cashierId: string; cashierName: string;
  currencyCode: string | null; currencyMinorUnit: number | null;
};
type Summary = Cashier & {
  closedCount: number; unresolvedCount: number;
  openingDifference: bigint; absoluteOpeningDifference: bigint;
  difference: bigint; absoluteDifference: bigint;
};
type Exception = Cashier & {
  sessionId: string; openedAt: string; closedAt: string | null;
  status: 'open' | 'carryover' | 'unresolved' | 'approved';
  openingDifference: string | number | null; openingReason: string | null;
  difference: string | number | null; reason: string | null;
  reviewer?: string; reviewReason?: string; reviewedAt?: string;
};
const absolute = (n: bigint) => n < 0n ? -n : n;

export async function monthlyShifts(tx: Prisma.TransactionClient, businessId: string, from: string, to: string) {
  const range = reportDateRange(from, to);
  const start = range.gte!, end = reportEndExclusive(range)!;
  const include = shiftInclude(businessId);
  const groups = new Map<string, Summary>();
  const exceptions: Exception[] = [];
  const evidence = createHash('sha256');
  let openCount = 0, carryoverCount = 0, closedCount = 0, unresolvedCount = 0;

  // An unresolved older shift must not be skipped by choosing a later month.
  // Page the supporting entries so we don't keep all past sales in memory.
  const take = 200;
  for (let skip = 0; ; skip += take) {
    const rows = await tx.pOSSession.findMany({
      where: { businessId, openedAt: { lt: end } }, take, skip, orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
      include: {
        transactions: { ...include.transactions, where: { ...include.transactions.where, createdAt: { lt: end } } },
        movements: { ...include.movements, where: { ...include.movements.where, createdAt: { lt: end } } },
        refunds: { ...include.refunds, where: { ...include.refunds.where, createdAt: { lt: end } } },
      },
    });
    for (const { transactions, movements, refunds, ...session } of rows) {
      const { id, openedAt, closedAt, cashierId, cashierName, currencyCode, currencyMinorUnit } = session;
      const cashier = { cashierId, cashierName, currencyCode, currencyMinorUnit };
      const view = shiftView(session, transactions, refunds, movements);
      const details = { ...cashier, sessionId: id, openedAt: openedAt.toISOString(),
        openingDifference: view.openingDifference, openingReason: view.openingReason };

      // A later count is evidence that the shift eventually closed, but its
      // amount and any review belong exclusively to the month of closing.
      if (!closedAt || closedAt >= end) {
        if (closedAt) carryoverCount++;
        else openCount++;
        exceptions.push({ ...details, status: closedAt ? 'carryover' : 'open',
          closedAt: null, difference: null, reason: null });
        continue;
      }
      if (view.needsReview) unresolvedCount++;
      if (view.needsReview || (view.review && closedAt >= start)) {
        const { review } = view;
        exceptions.push({ ...details, status: view.needsReview ? 'unresolved' : 'approved',
          closedAt: closedAt.toISOString(), difference: view.difference, reason: view.closingReason,
          ...(review && { reviewer: review.actorName, reviewReason: review.reason, reviewedAt: review.at.toISOString() }) });
      }
      if (closedAt < start) continue;
      closedCount++;
      // Changes can offset one another without affecting the signed totals.
      evidence.update(JSON.stringify([id, closedAt, view.shiftVersion, view.closingCash]));
      const key = JSON.stringify([cashierId, currencyCode, currencyMinorUnit]);
      const group = groups.get(key) ?? { ...cashier, closedCount: 0, unresolvedCount: 0,
        openingDifference: 0n, absoluteOpeningDifference: 0n, difference: 0n, absoluteDifference: 0n };
      const opening = BigInt(view.openingDifference ?? 0);
      const closing = BigInt(view.difference ?? 0);
      group.closedCount++;
      if (view.needsReview) group.unresolvedCount++;
      group.openingDifference += opening;
      group.absoluteOpeningDifference += absolute(opening);
      group.difference += closing;
      group.absoluteDifference += absolute(closing);
      groups.set(key, group);
    }
    if (rows.length < take) break;
  }

  const summaries = [...groups.values()].map(row => ({ ...row,
    openingDifference: documentAmount(row.openingDifference),
    absoluteOpeningDifference: documentAmount(row.absoluteOpeningDifference),
    difference: documentAmount(row.difference), absoluteDifference: documentAmount(row.absoluteDifference),
  }));
  const shifts = closedCount || exceptions.length
    ? { openCount, carryoverCount, closedCount, unresolvedCount, summaries, exceptions } : undefined;
  return { shifts, version: closedCount ? evidence.digest('hex') : undefined };
}
