import { createHash } from 'node:crypto';
import type { POSSession, POSTransaction } from '@prisma/client';
import { documentAmount } from '../payments/payment-receipt';

export const tenderFields = { total: true, paymentMethod: true, voidedAt: true } as const;
type Ticket = Pick<POSTransaction, keyof typeof tenderFields>;

// The opening float belongs to the drawer. A cash ticket contributes only
// the amount after change, while QR and bank receipts never enter the drawer.
export function shiftView(session: POSSession, tickets: Ticket[], refunds: { total: bigint }[] = [],
  movements: { id: string; amount: bigint; kind: string }[] = []) {
  const paid = { cash: 0n, transfer: 0n, qris: 0n, ewallet: 0n, debit_card: 0n, credit_card: 0n };
  let total = 0n;
  let voidCount = 0;
  for (const { total: amount, paymentMethod, voidedAt } of tickets) {
    if (voidedAt) { voidCount++; continue; }
    paid[paymentMethod] += amount;
    total += amount;
  }
  const refundCash = refunds.reduce((sum, row) => sum + row.total, 0n);
  const sum = (kind: string) => movements.reduce((n, m) => m.kind === kind ? n + m.amount : n, 0n);
  const cashIn = sum('in'), cashOut = sum('out'), cashDeposit = sum('deposit'), cashExpense = sum('expense');
  const expected = session.openingCash + paid.cash - refundCash + cashIn - cashOut - cashExpense - cashDeposit;
  const shiftVersion = createHash('sha256').update([
    session.id, tickets.length, voidCount, session.openingCash, ...Object.values(paid), refundCash, ...movements.map(m => m.id).sort(),
  ].join(':')).digest('hex');
  return {
    ...session,
    openingCash: documentAmount(session.openingCash),
    closingCash: session.closingCash === null ? null : documentAmount(session.closingCash),
    totalSales: documentAmount(total), totalTx: tickets.length - voidCount,
    shiftVersion, voidCount, refundCash: documentAmount(refundCash),
    cashIn: documentAmount(cashIn), cashOut: documentAmount(cashOut),
    cashExpense: documentAmount(cashExpense), cashDeposit: documentAmount(cashDeposit),
    cashSales: documentAmount(paid.cash), expectedCash: documentAmount(expected),
    difference: session.closingCash === null ? null : documentAmount(session.closingCash - expected),
    byMethod: Object.fromEntries(Object.entries(paid).map(([method, amount]) => [method, documentAmount(amount)])),
  };
}
