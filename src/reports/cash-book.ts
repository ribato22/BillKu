import type { Prisma } from '@prisma/client';
import { bankDateRange, jakartaDateKey, jakartaDay } from '../common/jakarta-calendar';
import { refundPortions } from '../invoices/refund-portions';
import { legacyPayment } from '../purchase-orders/supplier-history';
import { documentAmount } from '../payments/payment-receipt';
import { currencyScale, posReturnScope, posScope } from './report-currency';

type Scope = { currencyCode: string; currencyMinorUnit: number; catalogMinorUnit: number; assets: { cash: number | string }; legacyPosCount?: number };
export const accountKinds = ['payment', 'pos', 'posRefund', 'expense', 'supplierPayment', 'supplierRefund', 'legacyPurchase', 'saleRefund', 'balanceRefund'] as const;
export type AccountKind = typeof accountKinds[number];
type Posting = { id: string; kind: string; date: Date; amount: bigint; label: string;
  assignable: boolean; correctable: boolean; group: string; linked: boolean };

// The statement attributes existing postings to accounts. It must never create a second cash movement.
export async function cashBook(tx: Prisma.TransactionClient, businessId: string, sheet: Scope, end: Date,
  frozenQris?: ReadonlyMap<string, unknown> | null) {
  const { currencyCode, catalogMinorUnit } = sheet;
  const where = { businessId, currencyCode };
  const date = { lt: end };
  // A later bank statement can identify the account of a posting already in
  // this period. Only the link crosses the cutoff, never the statement amount.
  const linkWindowEnd = bankDateRange(new Date(end.getTime() - 1)).lt;
  const invoice = { ...where, customer: { businessId } };
  const [accounts, bank, payments, sales, posReturns, expenses, suppliers, returns, refunds, transfers] = await Promise.all([
    tx.openingBalance.findMany({ where: { ...where, date }, orderBy: [{ kind: 'asc' }, { accountKey: 'asc' }] }),
    tx.bankStatementEntry.findMany({ where: { ...where, OR: [
      { date: { lt: linkWindowEnd } },
      // A later QRIS settlement still identifies the bank of the earlier
      // receipts. Follow the saved link without changing other match windows.
      { recordKind: 'pos', posRefunds: { some: { kind: 'qris', refund: posReturnScope(businessId, currencyCode, date) } } },
      { recordKind: 'pos', posMatch: { allocations: { some: { transaction: posScope(businessId, currencyCode, date) } } } },
    ] },
      select: { accountKey: true, direction: true, amount: true, currencyMinorUnit: true, date: true,
          paymentId: true, recordId: true, recordKind: true, allocations: { select: { paymentId: true } },
          posRefunds: { where: { kind: 'qris' }, select: { returnId: true } },
          posMatch: { select: { feeExpenseId: true, allocations: { select: { transactionId: true } } } } } }),
    tx.payment.findMany({ where: { invoice, currencyCode, date, balanceUse: null },
      select: { id: true, amount: true, date: true, cashAccountId: true,
        invoice: { select: { invoiceNumber: true, currencyMinorUnit: true } } } }),
    tx.pOSTransaction.findMany({ where: { ...posScope(businessId, currencyCode, date), total: { gt: 0n } },
      select: { id: true, cashAccountId: true, receiptNumber: true, createdAt: true, total: true, currencyMinorUnit: true,
        paymentMethod: true, session: { select: { drawerAccountId: true } } } }),
    tx.pOSReturn.findMany({ where: { ...posReturnScope(businessId, currencyCode, date), total: { gt: 0n } },
      select: { id: true, cashAccountId: true, createdAt: true, total: true, currencyMinorUnit: true,
        paymentMethod: true, session: { select: { drawerAccountId: true } }, transaction: { select: { receiptNumber: true } } } }),
    tx.expense.findMany({ where: { ...where, date },
      select: { id: true, date: true, cashAccountId: true, description: true, amount: true,
        drawerMovement: { select: { id: true } }, transferFee: { select: { id: true } } } }),
    tx.purchaseOrder.findMany({ where, select: { id: true, orderNumber: true, currencyMinorUnit: true, orderDate: true,
      paidAmount: true, legacyCashAccountId: true, returns: { select: { refundAmount: true } }, payments: {
        select: { id: true, date: true, amount: true, cashAccountId: true, correctsPaymentId: true, requestId: true, kind: true } } } }),
    tx.salesReturn.findMany({ where: { ...where, invoice, createdAt: date, refundAmount: { gt: 0n } },
      select: { id: true, invoiceId: true, cashAccountId: true, returnNumber: true, replacementId: true, refundAmount: true, createdAt: true, reversedAt: true,
        invoice: { select: { currencyMinorUnit: true } } } }),
    tx.customerBalanceUse.findMany({ where: { ...where, date, kind: 'refund', sourceInvoice: invoice },
      select: { id: true, cashAccountId: true, date: true, amount: true, sourceInvoice: { select: { invoiceNumber: true, currencyMinorUnit: true } } } }),
    tx.internalTransfer.findMany({ where: { ...where, date: { lt: linkWindowEnd }, cancelledAt: null }, orderBy: [{ date: 'asc' }, { id: 'asc' }],
      select: { id: true, sourceId: true, targetId: true, date: true, amount: true, fee: true, feeExpenseId: true,
        source: { select: { account: true } }, target: { select: { account: true } } } }),
  ]);
  const currencyMinorUnit = bank.reduce((digits, x) => x.date < end ? Math.max(digits, x.currencyMinorUnit) : digits,
    sheet.currencyMinorUnit);
  const scaled = (amount: bigint, digits: number) => amount * currencyScale(digits, currencyMinorUnit);
  const cash = scaled(BigInt(sheet.assets.cash), sheet.currencyMinorUnit);
  const byId = new Map(accounts.map(a => [a.id, a]));
  const byKey = new Map(accounts.filter(a => a.kind === 'bank').map(a => [a.accountKey, a]));
  const statements = new Map(accounts.map(a => [a.id, { balance: scaled(a.amount, a.currencyMinorUnit), unmatched: 0, count: 0 }]));
  const links = new Map<string, string | null>();
  const transferDates = new Map<string, Date>();
  for (const entry of bank) {
    const account = byKey.get(entry.accountKey);
    const valid = account && jakartaDay(account.date) <= jakartaDay(entry.date);
    const id = valid ? account.id : null;
    if (entry.paymentId) links.set('payment:' + entry.paymentId, id);
    for (const part of entry.allocations) links.set('payment:' + part.paymentId, id);
    if (entry.recordKind === 'pos' && entry.posMatch) {
      // Attribute each existing receipt separately, keeping its original WIB date.
      // A link created after closing cannot reassign an unassigned receipt in that frozen book.
      for (const part of entry.posMatch.allocations) {
        if (!frozenQris?.has('sale:' + part.transactionId)) links.set('pos:' + part.transactionId, id);
      }
      for (const refund of entry.posRefunds) {
        if (!frozenQris?.has('refund:' + refund.returnId)) links.set('posRefund:' + refund.returnId, id);
      }
      if (entry.posMatch.feeExpenseId) links.set('expense:' + entry.posMatch.feeExpenseId, id);
    } else if (entry.recordId) links.set(entry.recordKind + ':' + entry.recordId, id);
    if (entry.recordId && (entry.recordKind === 'internalIn' || entry.recordKind === 'internalOut' || entry.recordKind === 'expense')) {
      transferDates.set(entry.recordKind + ':' + entry.recordId, entry.date);
    }
    if (!id || entry.date >= end) continue;
    const statement = statements.get(id)!;
    statement.balance += scaled(entry.direction === 'outgoing' ? -entry.amount : entry.amount, entry.currencyMinorUnit);
    statement.count++;
    if (!entry.paymentId && !entry.recordId && !entry.allocations.length) statement.unmatched++;
  }

  const groups = new Map<string, Posting[]>();
  const totals = new Map<string, bigint>();
  let posted = 0n;
  function add(kind: string, id: string, when: Date, amount: bigint, label: string, selected?: string | null, link = id, editable = true) {
    const group = kind + ':' + link;
    const key = kind === 'saleRefund' || kind === 'balanceRefund' ? 'customerRefund:' + link : group;
    const account = byId.get(selected ?? links.get(key) ?? '');
    const target = account && jakartaDay(account.date) <= jakartaDay(when) ? account.id : '';
    const linked = links.has(key);
    const eligible = editable && id === link && !linked && accountKinds.some(value => value === kind);
    const assignable = eligible && !target && !selected;
    totals.set(group, (totals.get(group) ?? 0n) + amount);
    const list = groups.get(target) ?? [];
    list.push({ kind, id, date: when, amount, label, assignable, correctable: eligible && !!target, group, linked });
    groups.set(target, list);
    posted += amount;
  }
  for (const p of payments) add('payment', p.id, p.date, scaled(p.amount, p.invoice.currencyMinorUnit),
    p.invoice.invoiceNumber, p.cashAccountId);
  for (const sale of sales) add('pos', sale.id, sale.createdAt, scaled(sale.total, sale.currencyMinorUnit!),
    sale.receiptNumber, sale.cashAccountId, sale.id, sale.paymentMethod !== 'cash' || !sale.session.drawerAccountId);
  for (const refund of posReturns) add('posRefund', refund.id, refund.createdAt, -scaled(refund.total, refund.currencyMinorUnit),
    refund.transaction.receiptNumber, refund.cashAccountId, refund.id, refund.paymentMethod !== 'cash' || !refund.session?.drawerAccountId);
  for (const e of expenses) add('expense', e.id, e.date, -scaled(e.amount, catalogMinorUnit), e.description,
    e.cashAccountId, e.id, !e.transferFee && !e.drawerMovement);
  // Explain both sides of the cutoff without backdating either bank entry.
  const transit = transfers.flatMap(t => {
    const debit = transferDates.get('internalOut:' + t.id);
    const credit = transferDates.get('internalIn:' + t.id);
    const separateFee = t.feeExpenseId && transferDates.get('expense:' + t.feeExpenseId);
    if (!debit || !credit || [debit, credit, separateFee].every(day => !day || (day < end) === (t.date < end))) return [];
    return [{ id: t.id, source: t.source.account, target: t.target.account, date: jakartaDateKey(t.date),
      outgoingDate: jakartaDateKey(debit), incomingDate: jakartaDateKey(credit),
      ...(separateFee && { feeDate: jakartaDateKey(separateFee) }),
      amount: documentAmount(scaled(t.amount, catalogMinorUnit)), fee: documentAmount(scaled(t.fee, catalogMinorUnit)) }];
  });
  for (const t of transfers) {
    if (t.date >= end) continue;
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
    const legacy = legacyPayment(order);
    if (legacy && order.orderDate < end) {
      add('legacyPurchase', order.id, order.orderDate, -scaled(legacy, order.currencyMinorUnit), order.orderNumber, order.legacyCashAccountId);
    }
    const paymentIds = new Map(order.payments.map(p => [p.requestId, p.id]));
    const originals = new Map(order.payments.map(p => [p.id, p]));
    for (const p of order.payments) {
      if (p.date >= end) continue;
      const link = p.correctsPaymentId ?? paymentIds.get(corrections.get(p.requestId) ?? '') ?? p.id;
      const original = originals.get(link);
      const kind = original?.kind === 'supplier_refund' ? 'supplierRefund' : 'supplierPayment';
      add(kind, p.id, p.date, -scaled(p.amount, order.currencyMinorUnit), order.orderNumber, original?.cashAccountId, link,
        !!original && ['supplier_refund', 'cash', 'installment'].includes(original.kind));
    }
  }
  for (const { origin, amount, reversals } of refundPortions(returns, end)) {
    const units = origin.invoice.currencyMinorUnit;
    add('saleRefund', origin.id, origin.createdAt, -scaled(amount, units), origin.returnNumber, origin.cashAccountId);
    for (const reversal of reversals) {
      add('saleRefund', reversal.row.id + ':' + origin.id, reversal.date, scaled(reversal.amount, units),
        reversal.row.returnNumber, origin.cashAccountId, origin.id);
    }
  }
  for (const r of refunds) add('balanceRefund', r.id, r.date, -scaled(r.amount, r.sourceInvoice.currencyMinorUnit),
    r.sourceInvoice.invoiceNumber, r.cashAccountId);

  function book(id: string, initial: bigint) {
    let balance = initial;
    const entries = (groups.get(id) ?? []).sort((a, b) => a.date.getTime() - b.date.getTime() ||
      a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id)).map(row => {
      balance += row.amount;
      const net = totals.get(row.group)!;
      return { ...row, assignable: row.assignable && net !== 0n, correctable: row.correctable && net !== 0n,
        net: documentAmount(net), date: jakartaDateKey(row.date), amount: documentAmount(row.amount), balance: documentAmount(balance) };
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
    ...(sheet.legacyPosCount && { legacyPosCount: sheet.legacyPosCount }),
    accounts: rows, transit, unassigned: book('', 0n), difference: documentAmount(cash - posted) };
}
