import { createHash } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { Prisma, POSSession, POSTransaction } from '@prisma/client';
import { documentAmount } from '../payments/payment-receipt';

export const tenderFields = { total: true, paymentMethod: true, voidedAt: true } as const;
type Ticket = Pick<POSTransaction, keyof typeof tenderFields>;

export function shiftInclude(businessId: string) {
  return {
    movements: { where: { businessId }, select: { id: true, kind: true, amount: true, revision: true, cancelledAt: true } },
    refunds: { where: { businessId, cancelledAt: null, paymentMethod: 'cash' }, select: { total: true } },
    transactions: { where: { businessId }, select: tenderFields },
  } as const;
}

// Use the caller's transaction for both the cash check and the posting.
export async function readShift(tx: Prisma.TransactionClient, businessId: string, sessionId: string) {
  const row = await tx.pOSSession.findFirst({ where: { businessId, id: sessionId }, include: shiftInclude(businessId) });
  if (!row) throw new NotFoundException('Sif tidak ditemukan.');
  const { transactions, refunds, movements, ...session } = row;
  return shiftView(session, transactions, refunds, movements);
}

// The opening float belongs to the drawer. A cash ticket contributes only
// the amount after change, while QR and bank receipts never enter the drawer.
export function shiftView(session: POSSession, tickets: Ticket[], refunds: { total: bigint }[] = [],
  movements: { id: string; amount: bigint; kind: string; revision?: number; cancelledAt?: Date | null }[] = []) {
  const paid = { cash: 0n, transfer: 0n, qris: 0n, ewallet: 0n, debit_card: 0n, credit_card: 0n };
  let total = 0n;
  let voidCount = 0;
  for (const { total: amount, paymentMethod, voidedAt } of tickets) {
    if (voidedAt) { voidCount++; continue; }
    paid[paymentMethod] += amount;
    total += amount;
  }
  const refundCash = refunds.reduce((sum, row) => sum + row.total, 0n);
  const sum = (kind: string) => movements.reduce((n, m) => !m.cancelledAt && m.kind === kind ? n + m.amount : n, 0n);
  const cashIn = sum('in'), cashOut = sum('out'), cashDeposit = sum('deposit'), cashExpense = sum('expense');
  const expected = session.openingCash + paid.cash - refundCash + cashIn - cashOut - cashExpense - cashDeposit;
  const shiftVersion = createHash('sha256').update([
    session.id, tickets.length, voidCount, session.openingCash, ...Object.values(paid), refundCash, ...movements.map(m => m.revision ? m.id + '/' + m.revision : m.id).sort(),
  ].join(':')).digest('hex');
  const { previousCash, handoverSnapshot, reviewVersion, reviewReason, reviewedAt, reviewerName, ...details } = session;
  const snapshot: { expectedOpeningCash: string | number; handoverEntries: unknown[];
    openingCount?: { id: string; countedAt: string; amount: string | number } } | null =
    handoverSnapshot ? JSON.parse(handoverSnapshot) : null;
  const openingDifference = previousCash == null ? null :
    session.openingCash - (snapshot ? BigInt(snapshot.expectedOpeningCash) : previousCash);
  const difference = session.closingCash == null ? null : session.closingCash - expected;
  const review = reviewVersion === shiftVersion && reviewReason && reviewedAt && reviewerName
    ? { at: reviewedAt, actorName: reviewerName, reason: reviewReason } : null;
  return {
    ...details,
    ...(snapshot && { expectedOpeningCash: snapshot.expectedOpeningCash, handoverEntries: snapshot.handoverEntries }),
    ...(snapshot?.openingCount && { openingCount: snapshot.openingCount }),
    previousCash: previousCash == null ? null : documentAmount(previousCash),
    openingDifference: openingDifference === null ? null : documentAmount(openingDifference),
    needsReview: Boolean(session.closedAt && (openingDifference || difference) && !review),
    review,
    openingCash: documentAmount(session.openingCash),
    closingCash: session.closingCash === null ? null : documentAmount(session.closingCash),
    totalSales: documentAmount(total), totalTx: tickets.length - voidCount,
    shiftVersion, voidCount, refundCash: documentAmount(refundCash),
    cashIn: documentAmount(cashIn), cashOut: documentAmount(cashOut),
    cashExpense: documentAmount(cashExpense), cashDeposit: documentAmount(cashDeposit),
    cashSales: documentAmount(paid.cash), expectedCash: documentAmount(expected),
    difference: difference === null ? null : documentAmount(difference),
    byMethod: Object.fromEntries(Object.entries(paid).map(([method, amount]) => [method, documentAmount(amount)])),
  };
}
