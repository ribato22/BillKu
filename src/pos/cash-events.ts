import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { refundPortions } from '../invoices/refund-portions';
import { digest } from '../payments/bank-match';
import { documentAmount } from '../payments/payment-receipt';
import { currencyScale, posReturnScope, posScope } from '../reports/report-currency';
import { supplierPostings } from '../reports/supplier-postings';
import { netReplacements } from './cash-replacements';

type Source = 'payment' | 'supplierPayment' | 'supplierRefund' | 'saleRefund' | 'balanceRefund' | 'pos' | 'posRefund' | 'cashCount';
type Event = { kind: 'in' | 'out' | 'expense'; amount: number | string; date: string; interDrawer?: boolean; source?: Source };

async function latestCount(tx: Prisma.TransactionClient, businessId: string,
  currency: { code: string; minorUnit: number }, id: string, start: Date | undefined, now: Date) {
  const rows = await tx.cashCount.findMany({
    where: { businessId, accountId: id, currencyCode: currency.code, createdAt: { gt: start, lte: now } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, priorId: true, action: true, createdAt: true, after: true, currencyMinorUnit: true },
  });
  const replaced = new Set(rows.map(row => row.priorId));
  const latest = rows.find(row => row.action !== 'cancel' && !replaced.has(row.id));
  if (latest && latest.currencyMinorUnit !== currency.minorUnit) throw new ConflictException('Periksa ketelitian saldo akun kas.');
  return latest;
}

// Before any shift has closed, a physical count is the only valid reference.
// Movements already included in that count must not be applied again.
export async function firstShiftEvents(tx: Prisma.TransactionClient, businessId: string,
  currency: { code: string; minorUnit: number }, id: string) {
  const now = new Date();
  const count = await latestCount(tx, businessId, currency, id, undefined, now);
  if (!count) return null;
  return { count, ...await postings(tx, businessId, currency, id, count.createdAt, now) };
}

// A physical count fixes the amount actually on hand, even if earlier book
// entries are edited later. Keep the intervening movements visible at handover.
export async function cashEvents(tx: Prisma.TransactionClient, businessId: string,
  currency: { code: string; minorUnit: number }, id: string, start: Date, now: Date, base: bigint, firstCount = false) {
  const latest = await latestCount(tx, businessId, currency, id, start, now);
  const since = latest?.createdAt ?? start;
  const movements = await postings(tx, businessId, currency, id, since, now, firstCount && !latest);
  if (!latest) return { ...movements, countedAt: null };
  const earlier = firstCount ? null : await postings(tx, businessId, currency, id, start, since, false);
  const difference = latest.after - base - (earlier?.delta ?? 0n);
  const entries = earlier?.entries ?? [];
  if (difference !== 0n) entries.push({ kind: difference > 0n ? 'in' : 'out', date: jakartaDateKey(since),
    source: 'cashCount', amount: documentAmount(difference < 0n ? -difference : difference) });
  return { entries: entries.concat(movements.entries), delta: latest.after - base + movements.delta,
    version: digest([latest.id, earlier?.version, movements.version]), countedAt: since };
}

// After a physical count use both the recording time and the WIB posting day.
// Before the first count the entire account history from its opening day applies.
async function postings(tx: Prisma.TransactionClient, businessId: string,
  { code, minorUnit }: { code: string; minorUnit: number }, drawerAccountId: string, start: Date, now: Date, firstCount = false) {
  const where = { businessId, currencyCode: code };
  const invoice = { ...where, customer: { businessId } };
  const date = { gte: jakartaDateRange(jakartaDay(start)).gte, lt: jakartaDateRange(jakartaDay(now)).lt };
  const createdAt = { gt: firstCount ? undefined : start, lte: now };
  const posDate = firstCount ? { gte: date.gte, lte: now } : createdAt;
  const scope = { ...where, date, createdAt, cashAccountId: drawerAccountId };
  const byId = { id: 'asc' } as const;
  const [transfers, expenses, payments, balances, suppliers, returns, sales, refunds] = await Promise.all([
    tx.internalTransfer.findMany({
      // The active drawer already counted its own movement. Only the opposite
      // drawer needs the linked transfer when it opens again.
      where: { ...where, date, createdAt, cancelledAt: null, OR: [{ sourceId: drawerAccountId }, { targetId: drawerAccountId }],
        AND: firstCount ? undefined : { OR: [{ drawerMovement: null }, { drawerMovement: {
          businessId, counterAccountId: drawerAccountId, cancelledAt: null,
        } }] } },
      select: { id: true, date: true, sourceId: true, targetId: true, amount: true, fee: true, revision: true,
        drawerMovement: { select: { id: true } } }, orderBy: byId,
    }),
    tx.expense.findMany({
      where: { ...scope, drawerMovement: firstCount ? undefined : null, transferFee: null, posFee: null },
      select: { id: true, date: true, updatedAt: true, amount: true }, orderBy: byId,
    }),
    tx.payment.findMany({
      where: { invoice, currencyCode: code, date, createdAt, cashAccountId: drawerAccountId, balanceUse: null },
      select: { id: true, date: true, amount: true, invoice: { select: { currencyMinorUnit: true } } }, orderBy: byId,
    }),
    tx.customerBalanceUse.findMany({
      where: { ...scope, sourceInvoice: invoice, kind: 'refund' },
      select: { id: true, date: true, amount: true, sourceInvoice: { select: { currencyMinorUnit: true } } }, orderBy: byId,
    }),
    supplierPostings(tx, where, date.lt, drawerAccountId),
    tx.salesReturn.findMany({
      // The original refund may predate the count or refer to another account.
      // Reconstruct the chain before filtering individual portions and reversals.
      where: { ...where, createdAt: { lte: now }, refundAmount: { gt: 0n },
        invoice: { ...invoice, salesReturns: { some: { cashAccountId: drawerAccountId } } } },
      select: { id: true, invoiceId: true, cashAccountId: true, refundAmount: true, replacementId: true, createdAt: true,
        reversedAt: true, invoice: { select: { currencyMinorUnit: true } } }, orderBy: byId,
    }),
    tx.pOSTransaction.findMany({
      where: { ...posScope(businessId, code, posDate), cashAccountId: drawerAccountId },
      select: { id: true, total: true, currencyMinorUnit: true, createdAt: true }, orderBy: byId,
    }),
    tx.pOSReturn.findMany({
      where: { ...posReturnScope(businessId, code, posDate), cashAccountId: drawerAccountId },
      select: { id: true, total: true, currencyMinorUnit: true, createdAt: true }, orderBy: byId,
    }),
  ]);
  const entries: Event[] = [];
  const versions: unknown[] = [];
  let delta = 0n;
  function add(key: unknown, when: Date, amount: bigint, digits: number, source?: Source, expense = false, interDrawer = false) {
    if (!amount) return;
    const divisor = digits > minorUnit ? currencyScale(minorUnit, digits) : 1n;
    if (amount % divisor) throw new ConflictException('Periksa ketelitian saldo akun kas.');
    const signed = digits < minorUnit ? amount * currencyScale(digits, minorUnit) : amount / divisor;
    delta += signed;
    versions.push([key, when, source, String(signed)]);
    entries.push({ kind: expense ? 'expense' : signed > 0n ? 'in' : 'out', date: jakartaDateKey(when),
      amount: documentAmount(signed < 0n ? -signed : signed), ...(source && { source }), ...(interDrawer && { interDrawer }) });
  }
  for (const row of transfers) {
    const debit = row.sourceId === drawerAccountId;
    add([row.id, row.revision, row.sourceId, row.targetId], row.date, debit ? -row.amount : row.amount,
      minorUnit, undefined, false, !!row.drawerMovement);
    if (debit && row.fee) add(row.id, row.date, -row.fee, minorUnit, undefined, true);
  }
  for (const row of expenses) add([row.id, row.updatedAt], row.date, -row.amount, minorUnit, undefined, true);
  const customer = [
    ...payments.map(p => ({ source: 'payment' as const, id: p.id, date: p.date, amount: p.amount, digits: p.invoice.currencyMinorUnit })),
    ...balances.map(r => ({ source: 'balanceRefund' as const, id: r.id, date: r.date, amount: -r.amount, digits: r.sourceInvoice.currencyMinorUnit })),
  ];
  const posted = firstCount ? customer : await netReplacements(tx, businessId, code, drawerAccountId, start, now, date, customer);
  for (const p of posted) add(p.id, p.date, p.amount, p.digits, p.source);
  const recorded = (time: Date) => (firstCount ? time >= date.gte : time > start) && time <= now;
  for (const p of suppliers.sort((a, b) => a.id.localeCompare(b.id))) {
    if (p.accountId !== drawerAccountId || p.date < date.gte || p.createdAt > now || (!firstCount && p.createdAt <= start)) continue;
    add([p.id, p.link], p.date, p.amount, p.digits, p.kind === 'legacyPurchase' ? 'supplierPayment' : p.kind);
  }
  for (const { origin, amount, reversals } of refundPortions(returns, new Date(now.getTime() + 1))) {
    if (origin.cashAccountId !== drawerAccountId) continue;
    const units = origin.invoice.currencyMinorUnit;
    if (recorded(origin.createdAt)) add(origin.id, origin.createdAt, -amount, units, 'saleRefund');
    for (const undo of reversals) {
      if (recorded(undo.date)) add([origin.id, undo.row.id], undo.date, undo.amount, units, 'saleRefund');
    }
  }
  for (const s of sales) add(s.id, s.createdAt, s.total, s.currencyMinorUnit!, 'pos');
  for (const r of refunds) add(r.id, r.createdAt, -r.total, r.currencyMinorUnit, 'posRefund');
  return { entries: entries.sort((a, b) => a.date.localeCompare(b.date)), delta, version: digest(versions) };
}
