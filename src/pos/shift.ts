import type { POSSession, POSTransaction } from '@prisma/client';
import { documentAmount } from '../payments/payment-receipt';

export const tenderFields = { total: true, paymentMethod: true } as const;
type Ticket = Pick<POSTransaction, keyof typeof tenderFields>;

// The opening float belongs to the drawer. A cash ticket contributes only
// the amount after change, while QR and bank receipts never enter the drawer.
export function shiftView(session: POSSession, tickets: Ticket[]) {
  const paid = { cash: 0n, transfer: 0n, qris: 0n, ewallet: 0n, debit_card: 0n, credit_card: 0n };
  let total = 0n;
  for (const { total: amount, paymentMethod } of tickets) {
    paid[paymentMethod] += amount;
    total += amount;
  }
  const expected = session.openingCash + paid.cash;
  return {
    ...session,
    openingCash: documentAmount(session.openingCash),
    closingCash: session.closingCash === null ? null : documentAmount(session.closingCash),
    totalSales: documentAmount(total), totalTx: tickets.length,
    cashSales: documentAmount(paid.cash), expectedCash: documentAmount(expected),
    difference: session.closingCash === null ? null : documentAmount(session.closingCash - expected),
    byMethod: Object.fromEntries(Object.entries(paid).map(([method, amount]) => [method, documentAmount(amount)])),
  };
}
