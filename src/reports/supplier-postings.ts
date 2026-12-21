import type { Prisma } from '@prisma/client';
import { legacyPayment } from '../purchase-orders/supplier-history';

type Posting = {
  kind: 'supplierPayment' | 'supplierRefund' | 'legacyPurchase'; id: string; link: string;
  accountId: string | null; label: string; editable: boolean;
  amount: bigint; digits: number; date: Date; createdAt: Date;
};

// A correction uses the original payment account, even if it was reassigned.
// Query the entire history of the affected orders to link later adjustments.
export async function supplierPostings(tx: Prisma.TransactionClient, where: { businessId: string; currencyCode: string },
  end: Date, accountId?: string) {
  const date = { lt: end };
  const suppliers = await tx.purchaseOrder.findMany({
    where: { ...where, ...(accountId && { OR: [
      { legacyCashAccountId: accountId }, { payments: { some: { cashAccountId: accountId } } },
    ] }) },
    select: { id: true, orderNumber: true, currencyMinorUnit: true, orderDate: true, createdAt: true,
      paidAmount: true, legacyCashAccountId: true, returns: { select: { refundAmount: true } }, payments: {
        select: { id: true, date: true, createdAt: true, amount: true, cashAccountId: true, correctsPaymentId: true, requestId: true, kind: true } } },
  });
  const postings: Posting[] = [];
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
      postings.push({ kind: 'legacyPurchase', id: order.id, link: order.id, accountId: order.legacyCashAccountId,
        label: order.orderNumber, editable: true, amount: -legacy, digits: order.currencyMinorUnit,
        date: order.orderDate, createdAt: order.createdAt });
    }
    const paymentIds = new Map(order.payments.map(p => [p.requestId, p.id]));
    const originals = new Map(order.payments.map(p => [p.id, p]));
    for (const p of order.payments) {
      if (p.date >= end) continue;
      const link = p.correctsPaymentId ?? paymentIds.get(corrections.get(p.requestId) ?? '') ?? p.id;
      const original = originals.get(link);
      const kind = original?.kind === 'supplier_refund' ? 'supplierRefund' : 'supplierPayment';
      postings.push({ kind, id: p.id, link, accountId: original?.cashAccountId ?? null, label: order.orderNumber,
        amount: -p.amount, digits: order.currencyMinorUnit, date: p.date, createdAt: p.createdAt,
        editable: !!original && ['supplier_refund', 'cash', 'installment'].includes(original.kind) });
    }
  }
  return postings;
}
