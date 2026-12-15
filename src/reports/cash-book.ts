import type { Prisma } from '@prisma/client';
import { jakartaDateKey, jakartaDay } from '../common/jakarta-calendar';
import { documentAmount } from '../payments/payment-receipt';
import { currencyScale } from './report-currency';

type Scope = { currencyCode: string; currencyMinorUnit: number; catalogMinorUnit: number; assets: { cash: number | string } };
type Posting = { id: string; kind: string; date: Date; amount: bigint; label: string; assignable: boolean };

// The statement attributes existing postings to accounts. It must never create a second cash movement.
export async function cashBook(tx: Prisma.TransactionClient, businessId: string, sheet: Scope, end: Date) {
  const { currencyCode, catalogMinorUnit } = sheet;
  const where = { businessId, currencyCode };
  const date = { lt: end };
  const invoice = { ...where, customer: { businessId } };
  const [accounts, bank, payments, expenses, suppliers, returns, refunds, transfers] = await Promise.all([
    tx.openingBalance.findMany({ where: { ...where, date }, orderBy: [{ kind: 'asc' }, { accountKey: 'asc' }] }),
    tx.bankStatementEntry.findMany({ where: { ...where, date },
      select: { accountKey: true, direction: true, amount: true, currencyMinorUnit: true, date: true,
        paymentId: true, recordId: true, recordKind: true, allocations: { select: { paymentId: true } } } }),
    tx.payment.findMany({ where: { invoice, currencyCode, date, balanceUse: null },
      select: { id: true, amount: true, date: true, cashAccountId: true,
        invoice: { select: { invoiceNumber: true, currencyMinorUnit: true } } } }),
    tx.expense.findMany({ where: { ...where, date },
      select: { id: true, date: true, cashAccountId: true, description: true, amount: true } }),
    tx.purchaseOrder.findMany({ where, select: { id: true, orderNumber: true, currencyMinorUnit: true, orderDate: true,
      paidAmount: true, _count: { select: { payments: true } }, payments: { where: { date },
        select: { id: true, date: true, amount: true, correctsPaymentId: true, requestId: true, kind: true } } } }),
    tx.salesReturn.findMany({ where: { ...where, invoice, createdAt: date, refundAmount: { gt: 0n } },
      select: { id: true, returnNumber: true, replacementId: true, refundAmount: true, createdAt: true, reversedAt: true,
        invoice: { select: { currencyMinorUnit: true } } } }),
    tx.customerBalanceUse.findMany({ where: { ...where, date, kind: 'refund', sourceInvoice: invoice },
      select: { id: true, date: true, amount: true, sourceInvoice: { select: { invoiceNumber: true, currencyMinorUnit: true } } } }),
    tx.internalTransfer.findMany({ where: { ...where, date }, select: { id: true, sourceId: true, targetId: true,
      date: true, amount: true } }),
  ]);
  const currencyMinorUnit = bank.reduce((digits, x) => Math.max(digits, x.currencyMinorUnit), sheet.currencyMinorUnit);
  const scaled = (amount: bigint, digits: number) => amount * currencyScale(digits, currencyMinorUnit);
  const cash = scaled(BigInt(sheet.assets.cash), sheet.currencyMinorUnit);
  const byId = new Map(accounts.map(a => [a.id, a]));
  const byKey = new Map(accounts.filter(a => a.kind === 'bank').map(a => [a.accountKey, a]));
  const statements = new Map(accounts.map(a => [a.id, { balance: scaled(a.amount, a.currencyMinorUnit), unmatched: 0, count: 0 }]));
  const links = new Map<string, string | null>();
  for (const entry of bank) {
    const account = byKey.get(entry.accountKey);
    const valid = account && jakartaDay(account.date) <= jakartaDay(entry.date);
    const id = valid ? account.id : null;
    if (entry.paymentId) links.set('payment:' + entry.paymentId, id);
    for (const part of entry.allocations) links.set('payment:' + part.paymentId, id);
    if (entry.recordId) links.set(entry.recordKind + ':' + entry.recordId, id);
    if (!id) continue;
    const statement = statements.get(id)!;
    statement.balance += scaled(entry.direction === 'outgoing' ? -entry.amount : entry.amount, entry.currencyMinorUnit);
    statement.count++;
    if (!entry.paymentId && !entry.recordId && !entry.allocations.length) statement.unmatched++;
  }

  const groups = new Map<string, Posting[]>();
  let posted = 0n;
  function add(kind: string, id: string, when: Date, amount: bigint, label: string, selected?: string | null, link = id) {
    const key = kind + ':' + link;
    const account = byId.get(selected ?? links.get(key) ?? '');
    const target = account && jakartaDay(account.date) <= jakartaDay(when) ? account.id : '';
    const assignable = !target && !selected && !links.has(key) && (kind === 'payment' || kind === 'expense');
    const list = groups.get(target) ?? [];
    list.push({ kind, id, date: when, amount, label, assignable });
    groups.set(target, list);
    posted += amount;
  }
  for (const p of payments) add('payment', p.id, p.date, scaled(p.amount, p.invoice.currencyMinorUnit),
    p.invoice.invoiceNumber, p.cashAccountId);
  for (const e of expenses) add('expense', e.id, e.date, -scaled(e.amount, catalogMinorUnit), e.description, e.cashAccountId);
  for (const t of transfers) {
    const amount = scaled(t.amount, catalogMinorUnit);
    const label = (byId.get(t.sourceId)?.account ?? '—') + ' → ' + (byId.get(t.targetId)?.account ?? '—');
    add('internalOut', t.id, t.date, -amount, label, t.sourceId);
    add('internalIn', t.id, t.date, amount, label, t.targetId);
  }
  // The bank matches the corrected amount against the original supplier payment.
  // Keep the original and each change on their actual posting dates in the same book.
  const corrections = new Map<string, string>();
  const supplierRows = suppliers.flatMap(order => order.payments);
  if (supplierRows.some(p => p.kind === 'correction')) {
    const revised = await tx.purchaseCorrection.findMany({
      where: { receiptItem: { receipt: { purchaseOrder: where } }, createdAt: date },
      select: { id: true, receiptItem: { select: { receiptId: true } } },
    });
    for (const r of revised) corrections.set('correction:' + r.id, 'cash:' + r.receiptItem.receiptId);
  }
  if (supplierRows.some(p => p.kind === 'supplier_refund_correction')) {
    const revised = await tx.purchaseReturnSettlementCorrection.findMany({
      where: { settlement: { purchaseReturn: { purchaseOrder: where } }, date },
      select: { requestId: true, settlement: { select: { requestId: true } } },
    });
    for (const r of revised) corrections.set(r.requestId, r.settlement.requestId);
  }
  for (const order of suppliers) {
    if (!order._count.payments && order.paidAmount && order.orderDate < end) {
      add('supplierPayment', order.id, order.orderDate, -scaled(order.paidAmount, order.currencyMinorUnit), order.orderNumber);
    }
    const paymentIds = new Map(order.payments.map(p => [p.requestId, p.id]));
    for (const p of order.payments) {
      const link = p.correctsPaymentId ?? paymentIds.get(corrections.get(p.requestId) ?? '') ?? p.id;
      const kind = links.has('supplierRefund:' + link) ? 'supplierRefund' : 'supplierPayment';
      add(kind, p.id, p.date, -scaled(p.amount, order.currencyMinorUnit), order.orderNumber, null, link);
    }
  }
  // A replacement refund includes money already returned. Its bank match
  // covers only the difference, even when the original was paid in cash.
  const returned = new Map(returns.map(r => [r.id, r.refundAmount]));
  const replaced = new Map(returns.filter(r => r.reversedAt && r.reversedAt < end && r.replacementId)
    .map(r => [r.replacementId, r.refundAmount]));
  for (const r of returns) {
    const amount = scaled(r.refundAmount - (replaced.get(r.id) ?? 0n), r.invoice.currencyMinorUnit);
    if (amount) add('customerRefund', r.id, r.createdAt, -amount, r.returnNumber);
    if (r.reversedAt && r.reversedAt < end && (!r.replacementId || !returned.has(r.replacementId))) {
      add('reversal', r.id, r.reversedAt, scaled(r.refundAmount, r.invoice.currencyMinorUnit), r.returnNumber);
    }
  }
  for (const r of refunds) add('customerRefund', r.id, r.date, -scaled(r.amount, r.sourceInvoice.currencyMinorUnit), r.sourceInvoice.invoiceNumber);

  function book(id: string, initial: bigint) {
    let balance = initial;
    const entries = (groups.get(id) ?? []).sort((a, b) => a.date.getTime() - b.date.getTime() ||
      a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id)).map(row => {
      balance += row.amount;
      return { ...row, date: jakartaDateKey(row.date), amount: documentAmount(row.amount), balance: documentAmount(balance) };
    }).reverse();
    return { entries, balance: documentAmount(balance) };
  }
  const rows = accounts.map(a => {
    const initial = scaled(a.amount, a.currencyMinorUnit);
    posted += initial;
    const statement = statements.get(a.id)!;
    return { id: a.id, account: a.account, kind: a.kind, date: jakartaDateKey(a.date), version: a.version,
      amount: documentAmount(a.amount), currencyMinorUnit: a.currencyMinorUnit, book: book(a.id, initial),
      ...(a.kind === 'bank' && { statement: { ...statement, balance: documentAmount(statement.balance) } }) };
  });
  return { currencyCode, currencyMinorUnit, catalogMinorUnit, cash: documentAmount(cash),
    accounts: rows, unassigned: book('', 0n), difference: documentAmount(cash - posted) };
}
