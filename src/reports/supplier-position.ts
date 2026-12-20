import type { Prisma } from '@prisma/client';
import { pendingReturn } from '../purchase-orders/purchase-returns';
import { isSupplierRefund, legacyPayment } from '../purchase-orders/supplier-history';
import { currencyScale } from './report-currency';

export async function supplierPosition(
  db: Prisma.TransactionClient, businessId: string, currencyCode: string, currencyMinorUnit: number, end: Date,
) {
  const orders = await db.purchaseOrder.findMany({
    where: { businessId, currencyCode },
    select: {
      id: true, orderDate: true, currencyMinorUnit: true, receivedAmount: true, paidAmount: true,
      receipts: {
        where: { billable: true },
        select: { createdAt: true, items: { select: {
          qty: true, actualQty: true, item: { select: { purchaseOrderId: true, unitPrice: true } },
          corrections: { where: { createdAt: { lt: end } }, select: { previousQty: true, actualQty: true } },
        } } },
      },
      payments: { select: { date: true, amount: true, kind: true } },
      returns: {
        select: {
          createdAt: true, mode: true, qty: true, total: true, creditAmount: true, refundAmount: true,
          correction: { select: { createdAt: true, previousQty: true, previousTotal: true,
            previousCreditAmount: true, previousRefundAmount: true } },
          settlements: { where: { date: { lt: end } }, select: {
            amount: true, qty: true,
            // Settlement corrections replace the live value. Revisions cannot be backdated
            // past an earlier revision, so the first later change holds the cutoff value.
            corrections: { where: { date: { gte: end } }, orderBy: { revision: 'asc' }, take: 1,
              select: { previousQty: true, previousAmount: true } },
          } },
        },
      },
    },
  });

  let supplierPayments = 0n, supplierPayables = 0n, supplierRefunds = 0n, supplierAdvances = 0n;
  let supplierRefundsDue = 0n, supplierReplacementsDue = 0n;
  for (const order of orders) {
    const factor = currencyScale(order.currencyMinorUnit, currencyMinorUnit);
    let due = 0n;
    // A later partial delivery must not overwrite an earlier undated receipt.
    let undated = order.receivedAmount + order.returns.reduce((n, r) => n + r.creditAmount + r.refundAmount, 0n);
    for (const receipt of order.receipts) {
      for (const line of receipt.items) {
        if (line.item.purchaseOrderId !== order.id) continue;
        undated -= BigInt(line.actualQty) * line.item.unitPrice;
        if (receipt.createdAt >= end) continue;
        const qty = line.corrections.reduce((n, change) => n + change.actualQty - change.previousQty, line.qty);
        due += BigInt(qty) * line.item.unitPrice;
      }
    }
    if (order.orderDate < end) {
      const paid = legacyPayment(order);
      supplierPayments += paid * factor;
      due += (undated > 0n ? undated : 0n) - paid;
    }
    for (const payment of order.payments) {
      if (payment.date >= end) continue;
      supplierPayments += payment.amount * factor;
      if (isSupplierRefund(payment.kind)) supplierRefunds -= payment.amount * factor;
      else due -= payment.amount;
    }
    for (const row of order.returns) {
      const { correction } = row;
      if (row.createdAt >= end || (correction && correction.createdAt < end)) continue;
      // A correction retires the original on its own date. Its replacement is
      // a separate row. Rebuild only the claim, not the live legacy residuals.
      const claim = correction ? {
        ...row, qty: correction.previousQty, total: correction.previousTotal,
        creditAmount: correction.previousCreditAmount, refundAmount: correction.previousRefundAmount,
      } : row;
      // A return offsets debt immediately. Cash changes only on a signed refund payment.
      due -= claim.creditAmount;
      const settlements = claim.settlements.map(part => {
        const next = part.corrections[0];
        return next ? { amount: next.previousAmount, qty: next.previousQty } : part;
      });
      const pending = pendingReturn({ ...claim, settlements });
      if (claim.mode === 'refund' && pending.remainingRefundAmount > 0n) {
        supplierRefundsDue += pending.remainingRefundAmount * factor;
      } else if (claim.mode === 'replacement' && pending.remainingReplacementQty > 0) {
        supplierReplacementsDue += claim.total * BigInt(pending.remainingReplacementQty) * factor / BigInt(claim.qty);
      }
    }
    // A dated installment can precede receipt. Keep its advance separate from other orders' debt.
    if (due < 0n) supplierAdvances -= due * factor;
    else supplierPayables += due * factor;
  }
  return { supplierPayments, supplierPayables, supplierRefunds, supplierRefundsDue, supplierReplacementsDue, supplierAdvances };
}
