import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { jakartaDay } from '../common/jakarta-calendar';
import { reportDateRange } from '../reports/report-period';
import { bankFor } from './bank-imports';
import { rowView, withReceipt } from './bank-match';

type Tx = Prisma.TransactionClient;
type Where = Prisma.BankStatementEntryWhereInput;
export type BankFilters = {
  accountId?: string; from?: string; to?: string; amount?: string;
  q?: string; direction?: string; duplicates?: string;
};

// A statement retains its precision at import. Compare the entered major units
// exactly against each supported precision, including older currency settings.
function exactAmounts(value: string) {
  if (!/^\d{1,19}(\.\d{1,9})?$/.test(value)) throw new BadRequestException('Periksa nominal mutasi.');
  const [whole, part = ''] = value.split('.');
  const fraction = part.replace(/0+$/, '');
  let amount = BigInt(whole + fraction);
  if (amount === 0n) throw new BadRequestException('Nominal harus positif.');
  const pairs: Where[] = [];
  for (let digits = fraction.length; digits <= 9 && amount <= 9223372036854775807n; digits++) {
    pairs.push({ amount, currencyMinorUnit: digits });
    amount *= 10n;
  }
  if (!pairs.length) throw new BadRequestException('Nominal di luar batas.');
  return pairs;
}

// Keep the other bank in scope even when the user filters to one account,
// a description or unmatched entries. A reference is unique per bank.
async function duplicateIds(tx: Tx, scope: Where) {
  const rows = await tx.bankStatementEntry.findMany({ where: scope, select: {
    id: true, date: true, reference: true, currencyCode: true, amount: true, currencyMinorUnit: true, direction: true,
  } });
  const first = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    const value = row.amount * 10n ** BigInt(9 - row.currencyMinorUnit);
    const key = JSON.stringify([row.reference, row.direction, jakartaDay(row.date), row.currencyCode, String(value)]);
    const prior = first.get(key);
    if (prior) { duplicates.add(prior); duplicates.add(row.id); }
    else first.set(key, row.id);
  }
  return duplicates;
}

export async function statementPage(tx: Tx, businessId: string, filter: BankFilters, unmatchedOnly: boolean,
  options: { skip: number; take: number }) {
  const { accountId, from, to, amount, direction, duplicates, q } = filter;
  if ([accountId, from, to, amount, direction, duplicates, q].some(v => v !== undefined && typeof v !== 'string') ||
      [from, to].some(v => v !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(v)) ||
      (direction !== undefined && !['incoming', 'outgoing'].includes(direction)) ||
      (duplicates !== undefined && !['true', 'false'].includes(duplicates)) ||
      (q?.length ?? 0) > 128 || (accountId?.length ?? 0) > 128) {
    throw new BadRequestException('Periksa filter mutasi bank.');
  }
  const bank = accountId === undefined ? undefined : await bankFor(tx, businessId, accountId, []);
  const base: Where = { businessId, direction, currencyCode: bank?.currencyCode,
    ...(from || to ? { date: reportDateRange(from, to) } : {}),
    ...(amount !== undefined && { OR: exactAmounts(amount) }) };
  const search = q?.trim();
  const flagged = duplicates === 'true' ? await duplicateIds(tx, base) : undefined;
  const scope: Where = { ...base, accountKey: bank?.accountKey,
    ...(flagged && { id: { in: [...flagged] } }),
    ...(search && { AND: [{ OR: [{ reference: { contains: search } }, { description: { contains: search } }] }] }) };
  const pending = { ...scope, invoiceId: null, recordId: null, allocations: { none: {} } };
  const where = unmatchedOnly ? pending : scope;
  const rows = await tx.bankStatementEntry.findMany({ where, include: withReceipt,
    orderBy: [{ date: 'desc' }, { id: 'desc' }], ...options });
  const unmatched = await tx.bankStatementEntry.count({ where: pending });
  const total = unmatchedOnly ? unmatched : await tx.bankStatementEntry.count({ where });
  const ids = flagged ?? await duplicateIds(tx, { ...base, reference: { in: rows.map(r => r.reference) } });
  return { data: rows.map(row => ({ ...rowView(row), ...(ids.has(row.id) && { possibleDuplicate: true }) })), total, unmatched };
}
