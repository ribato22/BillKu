import type { Prisma } from '@prisma/client';
import { BadRequestException } from '@nestjs/common';
import { posReturnScope } from '../reports/report-currency';
import { reportDateRange } from '../reports/report-period';
import { bankDateRange, bankDayDistance, jakartaDateKey, jakartaDateRange, jakartaDay, posBankWindowDays } from '../common/jakarta-calendar';
import { isPeriodClosed } from '../common/period-lock';
import { type EntryWithReceipt, inInvoiceUnits } from './bank-match';
import { documentAmount } from './payment-receipt';
import { archivedQris, type PendingQris } from './qris-pending';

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
export type QrisDates = { from: string; to: string };

function qrisRange(date: Date, dates?: QrisDates) {
  const end = jakartaDay(date);
  const min = jakartaDateRange(end - posBankWindowDays).gte;
  const max = jakartaDateRange(end).lt;
  if (!dates) return { gte: min, lt: max };
  const valid = (value: string) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (valid(dates.from) && valid(dates.to)) {
    const range = reportDateRange(dates.from, dates.to);
    if ('lt' in range && range.gte && range.lt && range.gte >= min && range.lt <= max) return { gte: range.gte, lt: range.lt };
  }
  throw new BadRequestException('Pilih tanggal QRIS dari 31 hari sebelum pencairan hingga hari pencairan.');
}

type Search = {
  qrisBatch?: boolean; dates?: QrisDates;
  ids?: string[]; linked?: boolean; exact?: boolean; q?: string; closedThrough?: string | null;
  carry?: ReadonlyMap<string, PendingQris>;
};

export async function qrisCarry(tx: Tx, row: EntryWithReceipt, closedThrough: string | null) {
  if (!closedThrough || isPeriodClosed(closedThrough, row.date) ||
      !isPeriodClosed(closedThrough, qrisRange(row.date).gte)) return undefined;
  return archivedQris(tx, row.businessId, closedThrough);
}

function inArchive(search: Search, kind: PendingQris['kind'], item: {
  id: string; createdAt: Date; currencyMinorUnit: number | null; total: bigint; cashAccountId: string | null;
  paymentMethod: string;
}, receiptNumber: string, currency: string) {
  const prior = search.carry?.get(kind + ':' + item.id);
  return !!prior && item.paymentMethod === 'qris' && prior.receiptNumber === receiptNumber &&
    prior.date === jakartaDateKey(item.createdAt) && prior.currencyCode === currency &&
    prior.currencyMinorUnit === item.currencyMinorUnit && prior.accountId === item.cashAccountId &&
    BigInt(prior.amount) === item.total;
}

// Let the database filter the warning query by exact receipt totals, even
// when a currency has changed precision since the sale.
export function exactPrices(row: EntryWithReceipt) {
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
      businessId, session: { businessId }, voidedAt: null, currencyCode, currencyMinorUnit: { not: null },
      // Linked IDs were already validated when matched. Keep longer QRIS
      // payouts visible when reviewing an unlink or a closed period.
      createdAt: search.linked ? undefined : search.qrisBatch ? qrisRange(row.date, search.dates) : bankDateRange(row.date),
      paymentMethod: search.qrisBatch ? 'qris' : { not: 'cash' }, total: { gt: 0n },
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
    const archived = (search.linked || search.qrisBatch) && inArchive(search, 'sale', sale, sale.receiptNumber, currencyCode);
    if (date < jakartaDateKey(bank.date) || (!search.linked && !archived && isPeriodClosed(search.closedThrough ?? null, sale.createdAt))) return [];
    const amount = inInvoiceUnits({ ...row, amount: sale.total, currencyMinorUnit: sale.currencyMinorUnit! }, row);
    if (!amount) return [];
    return [{
      cashAccountId: sale.cashAccountId, digits: sale.currencyMinorUnit, createdAt: sale.createdAt,
      line: { id: sale.id, receiptNumber: sale.receiptNumber, date, paymentMethod: sale.paymentMethod, ...(archived && { archived: true }),
        amount: documentAmount(amount), currencyCode, currencyMinorUnit, dayDistance: bankDayDistance(sale.createdAt, row.date) },
    }];
  });
}

// A provider can deduct a refund for a receipt settled in an earlier batch.
// Use the refund's own date and bank, independent of the original sale date.
export async function qrisRefunds(tx: Tx, row: EntryWithReceipt, bank: Bank, search: Search = {}) {
  const { businessId, currencyCode, currencyMinorUnit } = row;
  const returns = await tx.pOSReturn.findMany({
    where: {
      ...posReturnScope(businessId, currencyCode, search.linked ? undefined : qrisRange(row.date)),
      paymentMethod: 'qris', total: { gt: 0n }, OR: [{ cashAccountId: null }, { cashAccountId: bank.id }],
      bankRefund: search.linked ? { entryId: row.id, kind: 'qris' } : null,
    },
    select: { id: true, createdAt: true, total: true, paymentMethod: true, cashAccountId: true,
      currencyMinorUnit: true, transaction: { select: { receiptNumber: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  return returns.flatMap(refund => {
    const date = jakartaDateKey(refund.createdAt);
    const archived = inArchive(search, 'refund', refund, refund.transaction.receiptNumber, currencyCode);
    if (date < jakartaDateKey(bank.date) || (!search.linked && !archived && isPeriodClosed(search.closedThrough ?? null, refund.createdAt))) return [];
    const amount = inInvoiceUnits({ ...row, amount: refund.total, currencyMinorUnit: refund.currencyMinorUnit }, row);
    if (!amount) return [];
    return [{ createdAt: refund.createdAt, cashAccountId: refund.cashAccountId, digits: refund.currencyMinorUnit,
      line: { id: refund.id, receiptNumber: refund.transaction.receiptNumber, date, paymentMethod: refund.paymentMethod, ...(archived && { archived: true }),
        amount: documentAmount(amount), currencyCode, currencyMinorUnit, dayDistance: bankDayDistance(refund.createdAt, row.date) } }];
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
