import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { bankDateRange, bankDayDistance, jakartaDateKey } from '../common/jakarta-calendar';
import { isPeriodClosed } from '../common/period-lock';
import { digest, entryVersion, inInvoiceUnits, type EntryWithReceipt } from './bank-match';
import { matchingRecords } from './bank-records';
import { exactPosSources } from './bank-pos';

type Source = {
  kind: 'internalIn' | 'supplierRefund' | 'pos'; label: string; date: string;
  id: string; revision: number; distance: number;
  possibleFee?: { amount: number; debit: number; currencyMinorUnit: number };
};

// Look at the whole deposit, including when the customer payment will be
// split. Only warn about cash that could still be linked to this statement.
export async function depositSources(tx: Prisma.TransactionClient, row: EntryWithReceipt) {
  const { businessId, accountKey, currencyCode } = row;
  const records: Source[] = [];
  for (const ticket of await exactPosSources(tx, row)) {
    records.push({ ...ticket, kind: 'pos', revision: 0 });
  }
  const refunds = await matchingRecords(tx, row);
  for (const r of refunds) {
    if (r.kind === 'supplierRefund') records.push({ kind: r.kind, label: r.label, date: r.date,
      id: r.id, revision: 0, distance: r.dayDistance });
  }
  const scope = { businessId, currencyCode };
  const banks = await tx.openingBalance.findMany({ where: { ...scope, kind: 'bank' },
    select: { id: true, accountKey: true, account: true, date: true } });
  const target = banks.find(b => b.accountKey === accountKey);
  if (target) {
    const date = bankDateRange(row.date);
    const currency = await tx.currency.findUniqueOrThrow({ where: { code: currencyCode }, select: { minorUnit: true } });
    const units = { currencyCode, currencyMinorUnit: currency.minorUnit };
    const amount = inInvoiceUnits(row, units);
    const transfers = !amount || amount > 9223372036854775807n ? [] : await tx.internalTransfer.findMany({
      where: { ...scope, date, targetId: target.id, cancelledAt: null, amount, source: scope },
      select: { id: true, revision: true, date: true, source: { select: { account: true } } },
    });
    const paired = transfers.length ? await tx.bankStatementEntry.findMany({
      where: { ...scope, recordKind: 'internalIn', recordId: { in: transfers.map(t => t.id) } },
      select: { recordId: true },
    }) : [];
    const used = new Set(paired.map(p => p.recordId));
    for (const t of transfers) {
      if (!used.has(t.id)) records.push({ kind: 'internalIn', label: t.source.account + ' → ' + target.account,
        date: jakartaDateKey(t.date), id: t.id, revision: t.revision, distance: bankDayDistance(t.date, row.date) });
    }
    // Match the cash book's unbooked transfer suggestions. A difference
    // of up to 10% is evidence for review only, never a fee posting.
    const others = new Map(banks.filter(b => b.id !== target.id).map(b => [b.accountKey, b]));
    const debits = others.size ? await tx.bankStatementEntry.findMany({ where: {
      ...scope, date, accountKey: { in: [...others.keys()] }, direction: 'outgoing',
      recordId: null, paymentId: null, invoiceId: null, allocations: { none: {} },
    } }) : [];
    const period = debits.length ? await tx.business.findUniqueOrThrow({ where: { id: businessId },
      select: { closedThrough: true } }) : null;
    const today = jakartaDateKey(new Date());
    for (const debit of debits) {
      const bank = others.get(debit.accountKey)!;
      const day = jakartaDateKey(debit.date);
      if (day < jakartaDateKey(bank.date)) continue;
      let possibleFee: Source['possibleFee'];
      if (inInvoiceUnits(debit, row) !== row.amount) {
        const outgoing = inInvoiceUnits(debit, units);
        if (!amount || !outgoing || outgoing > BigInt(Number.MAX_SAFE_INTEGER) || outgoing <= amount ||
            day < jakartaDateKey(target.date) || day > today || jakartaDateKey(row.date) > today ||
            isPeriodClosed(period!.closedThrough, debit.date) || isPeriodClosed(period!.closedThrough, row.date)) continue;
        const difference = outgoing - amount;
        if (difference * 10n > amount) continue;
        possibleFee = { amount: Number(difference), debit: Number(outgoing), currencyMinorUnit: units.currencyMinorUnit };
      }
      records.push({ kind: 'internalIn', label: bank.account + ' → ' + target.account + ' · ' + debit.reference,
        date: day, id: debit.id, revision: debit.matchVersion, distance: bankDayDistance(debit.date, row.date), possibleFee });
    }
  }
  if (!records.length) return;
  records.sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id));
  return {
    version: digest([entryVersion(row), row.date, accountKey, currencyCode, row.currencyMinorUnit, String(row.amount), records]),
    records: records.map(({ kind, label, date, possibleFee }) => ({ kind, label, date, possibleFee })),
  };
}

// The acknowledgement is scoped to the reviewed invoice, correction or split.
export function sourceWarning(sources: Awaited<ReturnType<typeof depositSources>>, choice: unknown) {
  if (sources) return { records: sources.records, version: digest([sources.version, choice]) };
}

export function checkSource(warning: ReturnType<typeof sourceWarning>, version?: string) {
  if (warning?.version !== version) {
    throw new ConflictException('Periksa kembali sumber dana. Mutasi ini mungkin penjualan kasir, transfer internal, atau pengembalian dari pemasok.');
  }
}
