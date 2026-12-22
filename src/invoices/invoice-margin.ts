import { InvoiceStatus, Prisma } from '@prisma/client';
import { NotFoundException } from '@nestjs/common';
import { assertPeriodOpen } from '../common/period-lock';
import { lineAmount } from './line-amount';
import { attachDeliveryCosts, deliveryDifference, deliveryEvidence, type ValuedDelivery } from './delivery-cost';
import { documentAmount } from '../payments/payment-receipt';

const CostDecimal = Prisma.Decimal.clone({ precision: 40 });
export const historicalCostResource = 'invoice-historical-cost';

export const manualCreditSelect = {
  customerId: true, appliedAmount: true, status: true, appliedAt: true, issueDate: true, cancelledAt: true,
} as const;

// The report query already filters the currency. Single-invoice reads
// determine the currency from the same snapshot as the original costs.
export const invoiceCreditSelect = (businessId: string) => ({
  customerId: true,
  creditNotes: {
    where: { businessId, salesReturn: null, appliedAmount: { gt: 0n } },
    select: { ...manualCreditSelect, currencyCode: true },
    orderBy: { id: 'asc' },
  },
} as const);

type ManualCredit = Prisma.CreditNoteGetPayload<{ select: typeof manualCreditSelect }>;
type CreditSource = {
  customerId: string; currencyCode?: string;
  creditNotes: readonly (ManualCredit & { currencyCode?: string })[];
};

export function manualCreditAmount(invoice: CreditSource, before?: Date): bigint {
  return invoice.creditNotes.reduce((sum, row) => {
    if (row.customerId !== invoice.customerId || row.appliedAmount <= 0n ||
        (row.currencyCode && row.currencyCode !== invoice.currencyCode) ||
        (before && (row.appliedAt ?? row.issueDate) >= before)) return sum;
    const laterCancelled = row.status === 'cancelled' && before && row.cancelledAt && row.cancelledAt >= before;
    return row.status === 'applied' || laterCancelled ? sum + row.appliedAmount : sum;
  }, 0n);
}

export const issuedCostSelect = {
  id: true, currencyCode: true, currencyMinorUnit: true, total: true, taxAmount: true,
  costSnapshot: { select: { invoiceId: true } },
  items: { select: { id: true, qty: true, issuedCost: { select: {
    invoiceId: true, unitCost: true, lineCost: true, currencyCode: true,
  } } } },
} as const;

export const returnCostSelect = {
  currencyCode: true, createdAt: true, reversedAt: true, total: true, refundAmount: true,
  items: { select: { invoiceItemId: true, restock: true, deliveryItemId: true, costAmount: true, qty: true } },
} as const;

export type CostedInvoice = Prisma.InvoiceGetPayload<{ select: typeof issuedCostSelect }> & {
  deliveriesAtCost?: ValuedDelivery[];
  salesReturns: Prisma.SalesReturnGetPayload<{ select: typeof returnCostSelect }>[];
};

export function issuedLineCost(invoice: CostedInvoice, item: CostedInvoice['items'][number]) {
  const cost = item.issuedCost;
  if (!invoice.costSnapshot || !cost || cost.invoiceId !== invoice.id || cost.currencyCode !== invoice.currencyCode) return null;
  if (cost.lineCost !== null) return /^\d+$/.test(cost.lineCost) ? BigInt(cost.lineCost) : null;
  return cost.unitCost === null || cost.unitCost < 0n ? null : lineAmount(item.qty, cost.unitCost);
}

// Use the same issued quantities, rounding and return costs in the invoice
// margin and in every cash-basis report. Never read a later catalog price.
export function costAt(invoice: CostedInvoice, before?: Date) {
  let returned = 0n, refunded = 0n, returnCount = 0;
  const reductions = new Map<string, { amount: bigint; loss: bigint; unknown: boolean; qty: Prisma.Decimal;
    lines: CostedInvoice['salesReturns'][number]['items'] }>();
  for (const row of invoice.salesReturns) {
    if (row.currencyCode !== invoice.currencyCode || (before && row.createdAt >= before)) continue;
    if (row.reversedAt && (!before || row.reversedAt < before)) continue;
    returned += row.total;
    refunded += row.refundAmount;
    returnCount++;
    for (const item of row.items) {
      const cost = reductions.get(item.invoiceItemId) ?? { amount: 0n, loss: 0n, unknown: false,
        qty: new Prisma.Decimal(0), lines: [] as typeof row.items };
      cost.qty = cost.qty.plus(item.qty);
      cost.lines.push(item);
      if (item.costAmount == null || !/^\d+$/.test(item.costAmount)) cost.unknown = true;
      else {
        const amount = BigInt(item.costAmount);
        cost.amount += amount;
        // Goods already delivered and written off are an immediate loss.
        if (item.deliveryItemId && !item.restock) cost.loss += amount;
      }
      reductions.set(item.invoiceItemId, cost);
    }
  }
  let saleCost = 0n, loss = 0n, missing = 0;
  const deliveries = new Map<string, ValuedDelivery[]>();
  for (const line of invoice.deliveriesAtCost ?? []) {
    if (!line.invoiceItemId) continue;
    const lines = deliveries.get(line.invoiceItemId) ?? [];
    lines.push(line);
    deliveries.set(line.invoiceItemId, lines);
  }
  const deliveryCost = { issued: 0n, actual: 0n, unverifiedCount: 0 };
  const deliveredDelta = new Map<string, bigint>();
  for (const item of invoice.items) {
    const reduction = reductions.get(item.id);
    const original = issuedLineCost(invoice, item);
    const deducted = reduction?.amount ?? 0n;
    if (original === null || reduction?.unknown || deducted > original) {
      missing++;
      continue;
    }
    saleCost += original - deducted;
    loss += reduction?.loss ?? 0n;
    const lines = deliveries.get(item.id);
    if (lines) {
      const diff = deliveryDifference(lines, item.qty, original, reduction, before);
      saleCost += diff.saleDelta;
      loss += diff.lossDelta;
      deliveryCost.issued += diff.issued;
      deliveryCost.actual += diff.actual;
      deliveryCost.unverifiedCount += diff.unverifiedCount;
      deliveredDelta.set(item.id, diff.actual - diff.issued);
    }
  }
  const total = invoice.total > returned ? invoice.total - returned : 0n;
  return { total, refunded, returned, returnCount, saleCost, loss, missing, deliveryCost, deliveredDelta,
    incomplete: missing > 0 || !invoice.items.length };
}

export function saleTax(invoice: { total: bigint; taxAmount: bigint }, gross: bigint) {
  return invoice.total > 0n && gross > 0n ? gross * invoice.taxAmount / invoice.total : 0n;
}

// In a preview, incomplete figures represent only the known cost lines.
export function invoiceMarginFigures(invoice: CostedInvoice & CreditSource & { subtotal: bigint; discountAmount: bigint }) {
  const cost = costAt(invoice);
  const credited = manualCreditAmount(invoice);
  const gross = cost.total > credited ? cost.total - credited : 0n;
  const netSales = cost.returnCount || credited ? gross - saleTax(invoice, gross) : invoice.subtotal - invoice.discountAmount;
  const totalCost = cost.saleCost + cost.loss;
  const grossProfit = netSales - totalCost;
  const marginPercent = netSales === 0n ? null : new CostDecimal(grossProfit.toString())
    .mul(100).div(netSales.toString()).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();
  return { cost, credited, netSales, totalCost, grossProfit, marginPercent };
}

// Must run inside the same transaction that first changes the draft to an issued status.
export async function captureIssuedCosts(tx: Prisma.TransactionClient, id: string, businessId: string, previous: InvoiceStatus) {
  if (previous !== 'draft') return;
  // Manual publishing, collecting a payment and applying credit can all
  // issue a draft. Each posts the invoice on its own original issue date.
  const { issueDate, items, payments } = await tx.invoice.findUniqueOrThrow({
    where: { id, businessId },
    select: {
      issueDate: true, payments: { orderBy: { date: 'asc' }, take: 1, select: { date: true } },
      items: { select: { id: true, qty: true, product: { select: {
        businessId: true, unitCost: true, unitCostCurrencyCode: true, currentStock: true, stockValue: true, trackStock: true,
      } } } },
    },
  });
  await assertPeriodOpen(tx, businessId, issueDate, payments[0]?.date);
  await tx.invoiceCostSnapshot.create({ data: {
    invoiceId: id,
    items: { create: items.map(({ id: itemId, qty, product }) => {
      const ownProduct = product?.businessId === businessId ? product : null;
      const lineCost = ownProduct?.trackStock && ownProduct.stockValue !== null && ownProduct.currentStock > 0
        ? new CostDecimal(ownProduct.stockValue).times(qty).div(ownProduct.currentStock).toFixed(0, Prisma.Decimal.ROUND_HALF_UP)
        : null;
      return { itemId, lineCost, unitCost: ownProduct?.unitCost ?? null, currencyCode: ownProduct?.unitCostCurrencyCode ?? null };
    }) },
  } });
}

export async function readInvoiceMargin(db: Prisma.TransactionClient, id: string, businessId: string, userId: string) {
  const invoice = await db.invoice.findFirst({
    where: { id, businessId, business: { userId }, customer: { businessId } },
    select: {
      status: true, subtotal: true, discountAmount: true, ...issuedCostSelect, ...invoiceCreditSelect(businessId),
      ...deliveryEvidence(businessId),
      salesReturns: { where: { businessId }, select: returnCostSelect },
    },
  });
  if (!invoice) throw new NotFoundException('Invoice not found');
  await attachDeliveryCosts(db, businessId, [invoice]);

  const { cost, credited, netSales, totalCost, grossProfit, marginPercent } = invoiceMarginFigures(invoice);
  const historicalCostCount = await db.auditLog.count({
    where: { businessId, resource: historicalCostResource, resourceId: id },
  });
  const reportedSales = Number(netSales);
  const itemCount = invoice.items.length;
  const { actual, issued, unverifiedCount } = cost.deliveryCost;
  const base = {
    ...((actual !== issued || unverifiedCount > 0) && { deliveryCost: { issued: documentAmount(issued),
      actual: documentAmount(actual), difference: documentAmount(actual - issued), unverifiedCount } }),
    currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
    netSales: Number.isSafeInteger(reportedSales) ? reportedSales : null,
    itemCount, missingCostCount: itemCount, totalCost: null, grossProfit: null, marginPercent: null,
    ...(credited > 0n && Number.isSafeInteger(Number(credited)) && { manualCreditAmount: Number(credited) }),
    ...(cost.returnCount > 0 && { returnCount: cost.returnCount }),
    ...(historicalCostCount > 0 && { historicalCostCount }),
  };
  if (invoice.status === 'draft') return { ...base, status: 'draft' };
  if (!invoice.costSnapshot) return { ...base, status: 'historical' };

  const missingCostCount = cost.missing;
  if (cost.incomplete) return { ...base, missingCostCount, status: 'incomplete' };
  if (![totalCost, grossProfit, netSales].every(n => Number.isSafeInteger(Number(n)))) {
    return { ...base, missingCostCount, status: 'out_of_range' };
  }
  return {
    ...base, status: 'complete', missingCostCount, totalCost: Number(totalCost), grossProfit: Number(grossProfit), marginPercent,
  };
}
