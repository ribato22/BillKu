import type { Prisma } from '@prisma/client';
import { pendingReturn } from '../purchase-orders/purchase-returns';
import { currencyScale } from './report-currency';

export const isSupplierRefund = (kind: string) => kind === 'supplier_refund' || kind === 'supplier_refund_correction';

export async function supplierPosition(
  db: Prisma.TransactionClient, businessId: string, currencyCode: string, currencyMinorUnit: number, end: Date,
) {
  const orders = await db.purchaseOrder.findMany({
    where: { businessId, currencyCode },
    select: {
      id: true, orderDate: true, currencyMinorUnit: true, receivedAmount: true, paidAmount: true,
      _count: { select: { receipts: true, payments: true } },
      receipts: {
        where: { billable: true, createdAt: { lt: end } },
        select: { items: { select: {
          qty: true, item: { select: { purchaseOrderId: true, unitPrice: true } },
          corrections: { where: { createdAt: { lt: end } }, select: { previousQty: true, actualQty: true } },
        } } },
      },
      payments: { where: { date: { lt: end } }, select: { amount: true, kind: true } },
      returns: {
        where: { createdAt: { lt: end } },
        select: {
          mode: true, qty: true, total: true, creditAmount: true, refundAmount: true,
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
    // Only undated legacy totals use the order date. A future receipt/payment is
    // different from an order with no transaction history at all.
    let due = !order._count.receipts && order.orderDate < end ? order.receivedAmount : 0n;
    for (const receipt of order.receipts) {
      for (const line of receipt.items) {
        if (line.item.purchaseOrderId !== order.id) continue;
        const qty = line.corrections.reduce((n, change) => n + change.actualQty - change.previousQty, line.qty);
        due += BigInt(qty) * line.item.unitPrice;
      }
    }
    if (!order._count.payments && order.orderDate < end) {
      supplierPayments += order.paidAmount * factor;
      due -= order.paidAmount;
    }
    for (const payment of order.payments) {
      supplierPayments += payment.amount * factor;
      if (isSupplierRefund(payment.kind)) supplierRefunds -= payment.amount * factor;
      else due -= payment.amount;
    }
    for (const claim of order.returns) {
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
