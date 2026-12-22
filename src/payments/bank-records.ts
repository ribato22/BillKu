import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { bankDateRange, bankDayDistance, jakartaDateKey } from '../common/jakarta-calendar';
import { refundPortions } from '../invoices/refund-portions';
import { bankDates, digest, EntryWithReceipt, entryVersion, inInvoiceUnits, matchAuditId, rowView, withReceipt } from './bank-match';
import { documentAmount } from './payment-receipt';
import { assertPeriodOpen, isPeriodClosed } from '../common/period-lock';
import { posReturnScope } from '../reports/report-currency';
import { exactPrices } from './bank-pos';

type Tx = Prisma.TransactionClient;
export type Kind = 'supplierPayment' | 'supplierRefund' | 'expense' | 'customerRefund' | 'posRefund';
export type RecordSelection = { expectedVersion: string } & ({ kind: string; id: string } | { reason: string });

export function posRefundLabel(receiptNumber: string, id: string) {
  return receiptNumber + ' · #' + id.slice(-8);
}

// A refund may appear as a bank debit or a deduction on a QRIS payout.
// Both paths claim the same refund ID and leave the original cash entry intact.
export function registerRefundScope(entry: EntryWithReceipt, createdAt: Prisma.DateTimeFilter): Prisma.POSReturnWhereInput {
  return { ...posReturnScope(entry.businessId, entry.currencyCode, createdAt),
    paymentMethod: { not: 'cash' }, bankRefund: null, OR: exactPrices(entry) };
}

async function debitRefunds(tx: Tx, entry: EntryWithReceipt) {
  const { businessId, currencyCode, accountKey } = entry;
  const bank = await tx.openingBalance.findUnique({
    where: { businessId_currencyCode_kind_accountKey: { businessId, currencyCode, accountKey, kind: 'bank' } },
    select: { id: true, date: true, business: { select: { closedThrough: true } } },
  });
  if (!bank || isPeriodClosed(bank.business.closedThrough, entry.date) ||
      jakartaDateKey(entry.date) < jakartaDateKey(bank.date)) return [];
  const refunds = await tx.pOSReturn.findMany({
    where: { ...registerRefundScope(entry, bankDateRange(entry.date)),
      AND: { OR: [{ cashAccountId: bank.id }, { cashAccountId: null }] } },
    select: { id: true, createdAt: true, total: true, currencyMinorUnit: true,
      transaction: { select: { receiptNumber: true } } },
  });
  return refunds.filter(r => !isPeriodClosed(bank.business.closedThrough, r.createdAt) &&
    jakartaDateKey(r.createdAt) >= jakartaDateKey(bank.date));
}

// A bank can post before or after the book date. Keep the original date and
// effective amount, including signed corrections, without posting cash again.
export async function findRecords(tx: Tx, entry: EntryWithReceipt) {
  if (entry.invoiceId || entry.recordId || entry.allocations.length) return [];
  return matchingRecords(tx, entry);
}

// A correction must also check possible refund sources for an already assigned entry.
export async function matchingRecords(tx: Tx, entry: EntryWithReceipt) {
  const { businessId, currencyCode, direction } = entry;
  const results: { kind: Kind; id: string; label: string; date: string; dayDistance: number; amount: string | number;
    currencyCode: string; currencyMinorUnit: number }[] = [];
  const outgoing = direction === 'outgoing';
  const date = bankDateRange(entry.date);
  const account = { OR: [{ cashAccountId: null }, { cashAccount: { kind: 'bank', accountKey: entry.accountKey, businessId, currencyCode } }] };
  function add(kind: Kind, id: string, label: string, when: Date, amount: bigint, currencyMinorUnit: number) {
    if (amount > 0n && inInvoiceUnits(entry, { currencyCode, currencyMinorUnit }) === amount) {
      results.push({ kind, id, label, date: jakartaDateKey(when), dayDistance: bankDayDistance(when, entry.date),
        amount: documentAmount(amount), currencyCode, currencyMinorUnit });
    }
  }
  if (outgoing) {
    for (const refund of await debitRefunds(tx, entry)) {
      add('posRefund', refund.id, posRefundLabel(refund.transaction.receiptNumber, refund.id),
        refund.createdAt, refund.total, refund.currencyMinorUnit);
    }
    const currency = await tx.currency.findUniqueOrThrow({ where: { code: currencyCode } });
    const amount = inInvoiceUnits(entry, { currencyCode, currencyMinorUnit: currency.minorUnit });
    if (amount && amount <= 9223372036854775807n) {
      const expenses = await tx.expense.findMany({ where: { businessId, currencyCode, date, amount, posFee: null,
        ...account },
        select: { id: true, date: true, description: true, vendorName: true, transferFee: { select: { id: true, amount: true } } } });
      const fees = expenses.flatMap(e => e.transferFee ? [e.transferFee.id] : []);
      const debits = fees.length ? await tx.bankStatementEntry.findMany({ where: { businessId, currencyCode,
        recordKind: 'internalOut', recordId: { in: fees } } }) : [];
      for (const row of expenses) {
        if (row.transferFee) {
          const debit = debits.find(d => d.recordId === row.transferFee!.id);
          if (!debit || inInvoiceUnits(debit, { currencyCode, currencyMinorUnit: currency.minorUnit }) !== row.transferFee.amount) continue;
        }
        add('expense', row.id, [row.description, row.vendorName].filter(Boolean).join(' · '), row.date, amount, currency.minorUnit);
      }
    }
    const returnedBalances = await tx.customerBalanceUse.findMany({
      where: { businessId, currencyCode, kind: 'refund', method: 'transfer', date, ...account,
        sourceInvoice: { businessId, currencyCode, customer: { businessId } } },
      select: { id: true, date: true, amount: true,
        sourceInvoice: { select: { invoiceNumber: true, customer: { select: { name: true } }, currencyMinorUnit: true } } },
    });
    for (const row of returnedBalances) {
      add('customerRefund', row.id, 'Saldo ' + row.sourceInvoice.invoiceNumber + ' · ' + row.sourceInvoice.customer.name,
        row.date, row.amount, row.sourceInvoice.currencyMinorUnit);
    }
    const refunds = await tx.salesReturn.findMany({
      where: { businessId, currencyCode, createdAt: date, refundMethod: 'transfer', refundAmount: { gt: 0n }, ...account,
        invoice: { businessId, currencyCode, customer: { businessId } } },
      select: { id: true, invoiceId: true, returnNumber: true, createdAt: true,
        invoice: { select: { currencyMinorUnit: true, customer: { select: { name: true } } } } },
    });
    // Follow revisions across dates and accounts, then match on the original transfer only.
    const candidates = new Map(refunds.map(r => [r.id, r]));
    const related = refunds.length ? await tx.salesReturn.findMany({
      where: { businessId, currencyCode, invoiceId: { in: [...new Set(refunds.map(r => r.invoiceId))] } },
      select: { id: true, invoiceId: true, replacementId: true, createdAt: true, reversedAt: true, refundAmount: true },
    }) : [];
    for (const { origin, remaining } of refundPortions(related)) {
      const row = candidates.get(origin.id);
      if (!row || !remaining) continue;
      add('customerRefund', row.id, row.returnNumber + ' · ' + row.invoice.customer.name,
        row.createdAt, remaining, row.invoice.currencyMinorUnit);
    }
  }
  const purchaseOrder = { businessId, currencyCode };
  const payments = await tx.supplierPayment.findMany({
    where: { purchaseOrder, date, ...account, kind: { in: outgoing ? ['installment', 'cash'] : ['supplier_refund'] } },
    select: { id: true, requestId: true, date: true, kind: true, amount: true, purchaseOrderId: true,
      corrections: { select: { amount: true } },
      purchaseOrder: { select: { orderNumber: true, vendorName: true, currencyMinorUnit: true } } },
  });
  const settlements = outgoing || !payments.length ? [] : await tx.purchaseReturnSettlement.findMany({
    where: { purchaseReturn: { purchaseOrder }, requestId: { in: payments.map(p => p.requestId) }, refundMethod: 'transfer' },
    select: { requestId: true, amount: true, purchaseReturn: { select: { purchaseOrderId: true } } },
  });
  const refunds = new Map(settlements.map(row => [row.requestId, row]));
  const receipts = payments.filter(p => p.kind === 'cash').map(p => p.requestId.slice('cash:'.length));
  const deliveries = !receipts.length ? [] : await tx.purchaseReceipt.findMany({
    where: { purchaseOrder, id: { in: receipts } },
    select: { id: true, items: { select: { actualQty: true, item: { select: { unitPrice: true } } } } },
  });
  const totals = new Map(deliveries.map(r => ['cash:' + r.id,
    r.items.reduce((sum, line) => sum + line.item.unitPrice * BigInt(line.actualQty), 0n)]));
  for (const row of payments) {
    const order = row.purchaseOrder;
    const label = order.orderNumber + ' · ' + order.vendorName;
    if (outgoing) {
      const amount = totals.get(row.requestId) ?? row.corrections.reduce((sum, c) => sum + c.amount, row.amount);
      add('supplierPayment', row.id, label, row.date, amount, order.currencyMinorUnit);
    } else {
      const receipt = refunds.get(row.requestId);
      if (receipt?.purchaseReturn.purchaseOrderId === row.purchaseOrderId) {
        add('supplierRefund', row.id, label, row.date, receipt.amount, order.currencyMinorUnit);
      }
    }
  }
  if (!results.length) return results;
  const linked = await tx.bankStatementEntry.findMany({ where: { businessId, recordId: { in: results.map(r => r.id) } },
    select: { recordKind: true, recordId: true } });
  const used = new Set(linked.map(r => r.recordKind + ':' + r.recordId));
  return results.filter(r => !used.has(r.kind + ':' + r.id)).sort((a, b) =>
    a.dayDistance - b.dayDistance || a.date.localeCompare(b.date) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export async function linkRecord(tx: Tx, row: EntryWithReceipt, userId: string, input: RecordSelection, mode: 'save' | 'check' = 'save') {
  const { id, businessId } = row;
  const linking = 'kind' in input;
  const reason = !linking && typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!linking && (!reason || reason.length > 500)) throw new BadRequestException('Isi alasan melepas pencocokan.');
  const signature = digest([input.expectedVersion, linking ? [input.kind, input.id] : reason]);
  if (entryVersion(row) !== input.expectedVersion) {
    const prior = await tx.auditLog.findFirst({ where: { id: matchAuditId(id, row.matchVersion), businessId, userId,
      resource: 'bank-reconciliation', resourceId: id }, select: { changes: true } });
    if (prior?.changes && JSON.parse(prior.changes).recordSignature === signature) return rowView(row);
    throw new ConflictException('Versi mutasi berubah. Muat ulang sebelum mencocokkan.');
  }
  if (row.invoiceId || row.allocations.length || linking === Boolean(row.recordId)) throw new ConflictException('Periksa status mutasi sebelum melanjutkan.');
  if (row.recordKind === 'pos') {
    throw new ConflictException('Gunakan menu lepas tautan struk agar biaya pencairan juga dibatalkan.');
  }
  if (!linking && row.recordId && (row.recordKind === 'internalIn' || row.recordKind === 'internalOut')) {
    const other = await tx.bankStatementEntry.findFirst({ where: { businessId, recordId: row.recordId,
      recordKind: row.recordKind === 'internalOut' ? 'internalIn' : 'internalOut' } });
    const original = await tx.internalTransfer.findFirst({ where: { businessId, id: row.recordId, cancelledAt: null },
      select: { date: true } });
    if (!other || !original) throw new ConflictException('Pasangan mutasi tidak lengkap.');
    await assertPeriodOpen(tx, businessId, row.date, other.date, original.date);
    if (mode === 'check') return rowView(row);
    const detached = await tx.bankStatementEntry.update({ where: { id: other.id, businessId, matchVersion: other.matchVersion },
      data: { recordId: null, recordKind: null, recordLabel: null, matchVersion: { increment: 1 } } });
    await tx.auditLog.create({ data: { id: matchAuditId(other.id, detached.matchVersion), businessId, userId,
      action: 'correct', resource: 'bank-reconciliation', resourceId: other.id,
      changes: JSON.stringify({ mode: 'unlink', sourceRecordLabel: other.recordLabel, reason, recordId: row.recordId,
        recordKind: other.recordKind }) } });
  }
  const selected = linking ? (await findRecords(tx, row)).find(r => r.kind === input.kind && r.id === input.id) : null;
  if (linking && !selected) throw new ConflictException('Transaksi tidak lagi cocok atau sudah terhubung dengan mutasi lain.');
  if (selected) (await bankDates(tx, row)).requireValid(selected.date);
  if (!linking && row.recordKind === 'posRefund' && row.recordId) {
    const allocation = await tx.posRefundAllocation.findFirst({
      where: { entryId: id, returnId: row.recordId, kind: 'debit', refund: { businessId } },
      select: { refund: { select: { createdAt: true } } },
    });
    if (!allocation) throw new ConflictException('Tautan refund kasir berubah. Periksa kembali mutasi.');
    await assertPeriodOpen(tx, businessId, row.date, allocation.refund.createdAt);
  }
  if (mode === 'check') return rowView(row);
  if (selected?.kind === 'posRefund') {
    await tx.posRefundAllocation.create({ data: { returnId: selected.id, entryId: id, kind: 'debit' } });
  } else if (!linking && row.recordKind === 'posRefund' && row.recordId) {
    await tx.posRefundAllocation.delete({ where: { returnId: row.recordId, entryId: id, kind: 'debit' } });
  }
  const updated = await tx.bankStatementEntry.update({
    where: { id, businessId, matchVersion: row.matchVersion },
    data: { recordKind: selected?.kind ?? null, recordId: selected?.id ?? null, recordLabel: selected?.label ?? null,
      matchVersion: { increment: 1 } }, include: withReceipt,
  });
  await tx.auditLog.create({ data: { id: matchAuditId(id, updated.matchVersion), businessId, userId,
    action: linking ? 'match' : 'correct', resource: 'bank-reconciliation', resourceId: id,
    changes: JSON.stringify({ recordSignature: signature, recordKind: selected?.kind ?? row.recordKind,
      recordId: selected?.id ?? row.recordId, ...(selected ? { recordLabel: selected.label } :
        { mode: 'unlink', sourceRecordLabel: row.recordLabel, reason }) }) } });
  return rowView(updated);
}
