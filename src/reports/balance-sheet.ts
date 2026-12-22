import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { getInvoiceBalance, invoiceBalanceRelations } from '../invoices/invoice-balance';
import { saleTax } from '../invoices/invoice-margin';
import { documentAmount } from '../payments/payment-receipt';
import { carryingValue } from '../products/stock-ledger';
import { currencyScale, legacyPosScope, posReturnScope, posScope, reportCurrency } from './report-currency';
import { reportDateRange, reportEndExclusive } from './report-period';
import { historicalInventory, type StockIssue } from './historical-inventory';
import { supplierPosition } from './supplier-position';

type Tx = Prisma.TransactionClient;

export async function balanceSheet(db: Tx, businessId: string, requested?: string, asOf?: string, issues?: StockIssue[]) {
  const today = jakartaDateKey(new Date());
  if (asOf !== undefined && (typeof asOf !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(asOf) || asOf > today)) {
    throw new BadRequestException('Gunakan tanggal Neraca sampai hari ini dalam format YYYY-MM-DD WIB.');
  }
  const end = reportEndExclusive(reportDateRange(undefined, asOf ?? today))!;
  const through = { lt: end };
  const historical = asOf !== undefined && asOf < today;
  const scope = await reportCurrency(db, businessId, requested);
  const { currencyCode, currencyMinorUnit } = scope;
  const catalogScale = currencyScale(scope.catalogMinorUnit, currencyMinorUnit);
  const defaultCurrency = scope.defaultCurrencyCode === currencyCode;
  // Apply the same exclusive cutoff to both sides of a credit transfer. A later
  // reversal of a return or credit must not erase it from an earlier period.
  const creditWhere: Prisma.CreditNoteWhereInput = {
    businessId, currencyCode,
    OR: [{ status: 'applied' }, { status: 'cancelled', cancelledAt: { gte: end } }],
  };
  const [invoices, sales, posReturns, legacyPosCount, spent, openings, adjustments, suppliers, inventory] = await Promise.all([
    db.invoice.findMany({
      where: { businessId, currencyCode, customer: { businessId },
        // The live receivables list includes all issued invoices, even those
        // sent ahead of their document date. Closed dates use the issue date.
        ...(historical && { OR: [{ issueDate: through }, { payments: { some: { date: through } } }] }),
      },
      select: { businessId: true, customerId: true, currencyCode: true, issueDate: true,
        currencyMinorUnit: true, total: true, taxAmount: true, status: true,
        salesReturns: { where: { businessId, currencyCode, createdAt: through,
          OR: [{ reversedAt: null }, { reversedAt: { gte: end } }] },
          select: { refundAmount: true } },
        payments: { where: { currencyCode }, select: { ...invoiceBalanceRelations.payments.select, date: true } },
        creditNotes: { where: creditWhere,
          select: { ...invoiceBalanceRelations.creditNotes.select, appliedAt: true, issueDate: true } },
        balanceUses: { where: { businessId, currencyCode },
          select: { ...invoiceBalanceRelations.balanceUses.select, kind: true, date: true } } },
    }),
    db.pOSTransaction.findMany({ where: posScope(businessId, currencyCode, through),
      select: { total: true, taxAmount: true, currencyMinorUnit: true } }),
    db.pOSReturn.findMany({ where: posReturnScope(businessId, currencyCode, through),
      select: { total: true, taxAmount: true, currencyMinorUnit: true } }),
    db.pOSTransaction.count({ where: legacyPosScope(businessId, through) }),
    db.expense.findMany({ where: { businessId, currencyCode, date: through }, select: { amount: true } }),
    db.openingBalance.findMany({ where: { businessId, currencyCode, date: through },
      select: { amount: true, currencyMinorUnit: true } }),
    db.cashCount.findMany({ where: { businessId, currencyCode, createdAt: through },
      select: { delta: true, currencyMinorUnit: true } }),
    supplierPosition(db, businessId, currencyCode, currencyMinorUnit, end),
    historical ? historicalInventory(db, businessId, currencyCode, defaultCurrency, end, issues)
      : db.product.findMany({
        where: { businessId, trackStock: true, currentStock: { gt: 0 }, ...(!defaultCurrency && { unitCostCurrencyCode: currencyCode }) },
        select: { id: true, name: true, currentStock: true, unitCost: true, unitCostCurrencyCode: true, stockValue: true },
      }).then(products => {
        if (issues) for (const p of products) {
          if ((p.unitCost === null || !p.unitCostCurrencyCode) && (p.unitCostCurrencyCode ?? scope.defaultCurrencyCode) === currencyCode) {
            issues.push({ id: p.id, name: p.name, reason: 'cost' });
          }
        }
        return { products, historyIncomplete: false };
      }),
  ]);
  const { products, historyIncomplete } = inventory;
  const { supplierPayments, supplierPayables, supplierRefunds, supplierRefundsDue, supplierReplacementsDue, supplierAdvances } = suppliers;
  let receipts = 0n, customerRefunds = 0n, customerBalances = 0n, open = 0n, collectedTax = 0n, openTax = 0n;
  let outstanding = 0, paid = 0;
  for (const invoice of invoices) {
    const factor = currencyScale(invoice.currencyMinorUnit, currencyMinorUnit);
    const balanceUses = invoice.balanceUses.filter(row => row.date < end);
    const { totalPaid, remaining, overpaid } = getInvoiceBalance({
      ...invoice, balanceUses, payments: invoice.payments.filter(row => row.date < end),
      creditNotes: invoice.creditNotes.filter(note => (note.appliedAt ?? note.issueDate) < end)
        .map(note => ({ ...note, status: 'applied' })),
    });
    const refunded = invoice.salesReturns.reduce((sum, row) => sum + row.refundAmount, 0n);
    const returnedExcess = balanceUses.reduce((sum, row) => row.kind === 'refund' ? sum + row.amount : sum, 0n);
    customerRefunds += (refunded + returnedExcess) * factor;
    // Money received before the invoice date is still held for the customer.
    if ((historical && invoice.issueDate >= end) || invoice.status === 'draft') {
      const advance = (totalPaid - refunded) * factor;
      customerBalances += advance;
      receipts += advance;
      continue;
    }
    customerBalances += overpaid * factor;
    // The source balance already nets refunds and transfers. The matching
    // target payment offsets a transfer without adding any cash.
    receipts += (totalPaid - refunded) * factor;
    const paidBase = totalPaid - overpaid - refunded;
    collectedTax += saleTax(invoice, paidBase) * factor;
    // Legacy paid flags without settlement evidence stay in reconciliation.
    // A settlement after the cutoff explains why a historical debt is now paid.
    if (remaining === 0n && (historical || invoice.status === 'paid')) paid++;
    if (remaining > 0n && (invoice.status !== 'paid' || getInvoiceBalance(invoice).remaining === 0n)) {
      outstanding++;
      open += remaining * factor;
      openTax += (saleTax(invoice, paidBase + remaining) - saleTax(invoice, paidBase)) * factor;
    }
  }
  // Each till sale has settled in full. Opening float and tender returned as
  // change do not generate income or a second cash movement.
  let posReceipts = 0n, posTaxCollected = 0n;
  for (const sale of sales) {
    const factor = currencyScale(sale.currencyMinorUnit!, currencyMinorUnit);
    posReceipts += sale.total * factor;
    posTaxCollected += sale.taxAmount * factor;
  }
  let posRefunds = 0n;
  for (const refund of posReturns) {
    const factor = currencyScale(refund.currencyMinorUnit, currencyMinorUnit);
    posRefunds += refund.total * factor;
    posTaxCollected -= refund.taxAmount * factor;
  }
  customerRefunds += posRefunds;
  posReceipts -= posRefunds;
  collectedTax += posTaxCollected;
  const expenses = spent.reduce((total, expense) => total + expense.amount, 0n) * catalogScale;
  const openingCash = openings.reduce((sum, a) => sum + a.amount * currencyScale(a.currencyMinorUnit, currencyMinorUnit), 0n);
  const cashAdjustment = adjustments.reduce((sum, a) => sum + a.delta * currencyScale(a.currencyMinorUnit, currencyMinorUnit), 0n);
  const cash = openingCash + receipts + posReceipts - expenses - supplierPayments + cashAdjustment;
  let valuedStock = 0n;
  let missingCostCount = 0;
  for (const product of products) {
    if (product.unitCost === null || product.unitCostCurrencyCode !== currencyCode) {
      missingCostCount++;
    } else {
      valuedStock += carryingValue(product)! * catalogScale;
    }
  }
  const total = cash + open + valuedStock + supplierRefundsDue + supplierReplacementsDue + supplierAdvances;
  const liabilities = collectedTax + supplierPayables + customerBalances;
  return {
    ...scope, asOf: new Date(end.getTime() - 1), openingCash: documentAmount(openingCash), assets: {
      cash: documentAmount(cash), receivables: documentAmount(open), inventory: documentAmount(valuedStock),
      supplierAdvances: documentAmount(supplierAdvances),
      supplierRefundsDue: documentAmount(supplierRefundsDue), supplierReplacementsDue: documentAmount(supplierReplacementsDue),
      total: documentAmount(total),
    },
    inventoryValuation: { basis: 'unitCost', applicable: defaultCurrency || products.length > 0, missingCostCount, historyIncomplete },
    ...(sales.length > 0 && { posCount: sales.length, posReceipts: documentAmount(posReceipts), posTaxCollected: documentAmount(posTaxCollected) }),
    ...(posReturns.length > 0 && { posRefunds: documentAmount(posRefunds) }),
    ...(legacyPosCount > 0 && { legacyPosCount }),
    supplierPayments: documentAmount(supplierPayments), supplierRefunds: documentAmount(supplierRefunds),
    customerRefunds: documentAmount(customerRefunds),
    liabilities: { expenses: documentAmount(expenses), supplierPayables: documentAmount(supplierPayables),
      customerBalances: documentAmount(customerBalances),
      taxCollected: documentAmount(collectedTax), taxFromReceivables: documentAmount(openTax), total: documentAmount(liabilities) },
    equity: documentAmount(total - liabilities),
    tax: { collected: documentAmount(collectedTax), outstanding: documentAmount(openTax), totalTaxLiability: documentAmount(collectedTax) },
    invoiceCounts: { paid, outstanding },
  };
}
