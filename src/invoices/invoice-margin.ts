import { InvoiceStatus, Prisma } from '@prisma/client';
import { NotFoundException } from '@nestjs/common';
import { lineAmount } from './line-amount';

const CostDecimal = Prisma.Decimal.clone({ precision: 40 });

// Must run inside the same transaction that first changes the draft to an issued status.
export async function captureIssuedCosts(tx: Prisma.TransactionClient, id: string, businessId: string, previous: InvoiceStatus) {
  if (previous !== 'draft') return;
  const items = await tx.invoiceItem.findMany({
    where: { invoiceId: id, invoice: { businessId } },
    select: { id: true, qty: true, product: { select: {
      businessId: true, unitCost: true, unitCostCurrencyCode: true, currentStock: true, stockValue: true, trackStock: true,
    } } },
  });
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
      status: true, currencyCode: true, currencyMinorUnit: true, subtotal: true, discountAmount: true,
      costSnapshot: { select: { invoiceId: true } },
      items: { select: { qty: true, issuedCost: { select: { invoiceId: true, unitCost: true, lineCost: true, currencyCode: true } } } },
    },
  });
  if (!invoice) throw new NotFoundException('Invoice not found');

  const netSales = invoice.subtotal - invoice.discountAmount;
  const reportedSales = Number(netSales);
  const itemCount = invoice.items.length;
  const base = {
    currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
    netSales: Number.isSafeInteger(reportedSales) ? reportedSales : null,
    itemCount, missingCostCount: itemCount, totalCost: null, grossProfit: null, marginPercent: null,
  };
  if (invoice.status === 'draft') return { ...base, status: 'draft' };
  if (!invoice.costSnapshot) return { ...base, status: 'historical' };

  let totalCost = 0n;
  let missingCostCount = 0;
  for (const { qty, issuedCost } of invoice.items) {
    if (!issuedCost || issuedCost.invoiceId !== id || issuedCost.unitCost === null || issuedCost.unitCost < 0n ||
        issuedCost.currencyCode !== invoice.currencyCode) {
      missingCostCount++;
    } else {
      totalCost += issuedCost.lineCost != null ? BigInt(issuedCost.lineCost) : lineAmount(qty, issuedCost.unitCost);
    }
  }
  if (missingCostCount) return { ...base, missingCostCount, status: 'incomplete' };
  const grossProfit = netSales - totalCost;
  if (![totalCost, grossProfit, netSales].every(n => Number.isSafeInteger(Number(n)))) {
    return { ...base, missingCostCount, status: 'out_of_range' };
  }
  const marginPercent = netSales === 0n ? null : new CostDecimal(grossProfit.toString())
    .mul(100).div(netSales.toString()).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();
  return {
    ...base, status: 'complete', missingCostCount, totalCost: Number(totalCost), grossProfit: Number(grossProfit), marginPercent,
  };
}
