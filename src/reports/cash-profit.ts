import { Expense, Prisma } from '@prisma/client';
import { costAt, CostedInvoice, returnCostSelect, saleTax } from '../invoices/invoice-margin';
import { documentAmount } from '../payments/payment-receipt';
import { currencyScale } from './report-currency';
import { reportDateRange, returnActivity } from './report-period';

// Use the same cutoff evidence for the P&L and its missing-cost drilldown.
// Return credits are already included in costAt(). Standalone credits can
// lower the sales cap before a previously opened gateway link settles.
export function profitScope(businessId: string, currencyCode: string, date: ReturnType<typeof reportDateRange>) {
  const throughEnd = { ...date, gte: undefined };
  const credits: Prisma.CreditNoteWhereInput = { businessId, currencyCode, salesReturn: null,
    appliedAmount: { gt: 0 }, status: { in: ['applied', 'cancelled'] } };
  const where: Prisma.InvoiceWhereInput = { OR: [
    { payments: { some: { currencyCode, date } } },
    { salesReturns: { some: { businessId, currencyCode, ...returnActivity(date) } } },
    { payments: { some: { currencyCode } },
      creditNotes: { some: { ...credits, OR: [{ appliedAt: date }, { cancelledAt: date }] } } },
  ] };
  const select = {
    customerId: true,
    salesReturns: { where: { businessId, currencyCode, createdAt: throughEnd }, select: returnCostSelect },
    payments: { where: { currencyCode, date: throughEnd }, select: { date: true, amount: true } },
    balanceUses: { where: { businessId, currencyCode, date: throughEnd }, select: { date: true, amount: true } },
    creditNotes: { where: credits, select: { customerId: true, appliedAmount: true, appliedAt: true, cancelledAt: true, status: true } },
  } as const;
  return { where, select };
}

type ProfitInvoice = CostedInvoice & Prisma.InvoiceGetPayload<{ select: ReturnType<typeof profitScope>['select'] }>;

// Allocate integer minor units against cumulative receipts. Subtracting two
// cutoffs releases each rounding remainder exactly once on final settlement.
function recognised(invoice: ProfitInvoice, before?: Date) {
  const basis = costAt(invoice, before);
  const paid = invoice.payments.reduce((sum, row) => before && row.date >= before ? sum : sum + row.amount, 0n);
  const used = invoice.balanceUses.reduce((sum, row) => before && row.date >= before ? sum : sum + row.amount, 0n);
  const credited = invoice.creditNotes.reduce((sum, row) => {
    if (row.customerId !== invoice.customerId || (before && row.appliedAt && row.appliedAt >= before)) return sum;
    if (row.status === 'cancelled' && (!before || !row.cancelledAt || row.cancelledAt < before)) return sum;
    return sum + row.appliedAmount;
  }, 0n);
  const cap = basis.total > credited ? basis.total - credited : 0n;
  const netCash = paid - basis.refunded - used;
  const gross = netCash <= 0n ? 0n : netCash < cap ? netCash : cap;
  const tax = saleTax(invoice, gross);
  const cost = basis.loss + (basis.total > 0n ? gross * basis.saleCost / basis.total : 0n);
  return { ...basis, gross, tax, net: gross - tax, cost };
}

function margin(profit: bigint, revenue: bigint) {
  if (revenue === 0n) return null;
  const magnitude = profit < 0n ? -profit : profit;
  const divisor = revenue < 0n ? -revenue : revenue;
  const hundredths = (magnitude * 10000n + divisor / 2n) / divisor;
  return Number((profit < 0n) !== (revenue < 0n) ? -hundredths : hundredths) / 100;
}

export function cashProfit(
  invoices: ProfitInvoice[], expenses: Pick<Expense, 'amount' | 'categoryType'>[], currencyMinorUnit: number,
  startDate?: Date, endExclusive?: Date, catalogMinorUnit = currencyMinorUnit,
) {
  let revenue = 0n, taxCollected = 0n, costOfGoodsSold = 0n;
  let customerRefunds = 0n, returns = 0n;
  let missingCostCount = 0, missingInvoiceCount = 0;
  for (const invoice of invoices) {
    const start = startDate ? recognised(invoice, startDate) : { gross: 0n, net: 0n, tax: 0n, cost: 0n, refunded: 0n, returned: 0n };
    const end = recognised(invoice, endExclusive);
    if (end.gross === start.gross && end.returned === start.returned &&
        end.refunded === start.refunded && end.cost === start.cost) continue;
    // Allocate in the invoice's original units before normalizing the totals.
    const factor = currencyScale(invoice.currencyMinorUnit, currencyMinorUnit);
    revenue += (end.net - start.net) * factor;
    taxCollected += (end.tax - start.tax) * factor;
    costOfGoodsSold += (end.cost - start.cost) * factor;
    customerRefunds += (end.refunded - start.refunded) * factor;
    returns += (end.returned - start.returned) * factor;
    missingCostCount += end.missing;
    if (end.incomplete) missingInvoiceCount++;
  }

  // Supplier settlements belong to cash flow. Their inventory cost enters
  // profit through the invoice snapshot as the customer pays.
  const totals = new Map<Expense['categoryType'], bigint>();
  const expenseScale = currencyScale(catalogMinorUnit, currencyMinorUnit);
  let totalExpenses = 0n;
  for (const { amount, categoryType } of expenses) {
    const value = amount * expenseScale;
    totalExpenses += value;
    totals.set(categoryType, (totals.get(categoryType) ?? 0n) + value);
  }
  const expenseBreakdown = [...totals].map(([category, amount]) => ({ category, amount: documentAmount(amount) }));
  const grossProfit = revenue - costOfGoodsSold;
  const netProfit = grossProfit - totalExpenses;
  return {
    currencyMinorUnit, invoiceCount: invoices.length, missingCostCount, missingInvoiceCount,
    customerRefunds: documentAmount(customerRefunds), returns: documentAmount(returns),
    revenue: documentAmount(revenue), taxCollected: documentAmount(taxCollected),
    totalExpenses: documentAmount(totalExpenses), expenseBreakdown, costOfGoodsSold: documentAmount(costOfGoodsSold),
    grossProfit: documentAmount(grossProfit), netProfit: documentAmount(netProfit),
    grossMarginPercent: margin(grossProfit, revenue), netMarginPercent: margin(netProfit, revenue),
  };
}
