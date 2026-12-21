import type { Prisma } from '@prisma/client';
import { bankDateRange, bankDayDistance, jakartaDateKey } from '../common/jakarta-calendar';
import { isPeriodClosed } from '../common/period-lock';
import { type EntryWithReceipt, inInvoiceUnits } from './bank-match';
import { documentAmount } from './payment-receipt';

type Tx = Prisma.TransactionClient;

export async function settlementBank(tx: Tx, row: EntryWithReceipt) {
  if (row.direction !== 'incoming' || row.amount <= 0n) return null;
  const { businessId, currencyCode, accountKey } = row;
  const bank = await tx.openingBalance.findUnique({
    where: { businessId_currencyCode_kind_accountKey: { businessId, currencyCode, accountKey, kind: 'bank' } },
    select: { id: true, date: true, version: true },
  });
  return bank && jakartaDateKey(bank.date) <= jakartaDateKey(row.date) ? bank : null;
}

type Bank = NonNullable<Awaited<ReturnType<typeof settlementBank>>>;
type Search = {
  ids?: string[]; linked?: boolean; exact?: boolean; q?: string; closedThrough?: string | null;
};

// Let the database filter the warning query by exact receipt totals, even
// when a currency has changed precision since the sale.
function exactPrices(row: EntryWithReceipt) {
  const prices: { total: bigint; currencyMinorUnit: number }[] = [];
  for (let digits = 0; digits <= 9; digits++) {
    const total = inInvoiceUnits(row, { currencyCode: row.currencyCode, currencyMinorUnit: digits });
    if (total && total <= 9223372036854775807n) prices.push({ total, currencyMinorUnit: digits });
  }
  return prices;
}

export async function posReceipts(tx: Tx, row: EntryWithReceipt, bank: Bank, search: Search) {
  const { businessId, currencyCode, currencyMinorUnit } = row;
  const sales = await tx.pOSTransaction.findMany({
    where: {
      businessId, session: { businessId }, currencyCode, currencyMinorUnit: { not: null },
      createdAt: bankDateRange(row.date), paymentMethod: { not: 'cash' }, total: { gt: 0n },
      bankAllocation: search.linked ? { entryId: row.id } : null,
      OR: [{ cashAccountId: null }, { cashAccountId: bank.id }],
      ...(search.exact && { AND: { OR: exactPrices(row) } }),
      ...(search.ids && { id: { in: search.ids } }),
      ...(search.q && { receiptNumber: { contains: search.q } }),
    },
    select: { id: true, cashAccountId: true, createdAt: true, receiptNumber: true, paymentMethod: true,
      currencyMinorUnit: true, total: true },
    orderBy: [{ receiptNumber: 'asc' }, { id: 'asc' }],
  });
  return sales.flatMap(sale => {
    const date = jakartaDateKey(sale.createdAt);
    if (date < jakartaDateKey(bank.date) || isPeriodClosed(search.closedThrough ?? null, sale.createdAt)) return [];
    const amount = inInvoiceUnits({ ...row, amount: sale.total, currencyMinorUnit: sale.currencyMinorUnit! }, row);
    if (!amount) return [];
    return [{
      cashAccountId: sale.cashAccountId, digits: sale.currencyMinorUnit, createdAt: sale.createdAt,
      line: { id: sale.id, receiptNumber: sale.receiptNumber, date, paymentMethod: sale.paymentMethod,
        amount: documentAmount(amount), currencyCode, currencyMinorUnit, dayDistance: bankDayDistance(sale.createdAt, row.date) },
    }];
  });
}

export async function exactPosSources(tx: Tx, row: EntryWithReceipt) {
  const bank = await settlementBank(tx, row);
  if (!bank) return [];
  const receipts = await posReceipts(tx, row, bank, { exact: true });
  return receipts.map(({ line }) => ({
    id: line.id, label: line.receiptNumber, date: line.date, distance: line.dayDistance,
  }));
}
