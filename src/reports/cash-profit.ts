import { Expense } from '@prisma/client';
import { costAt, CostedInvoice, saleTax } from '../invoices/invoice-margin';
import { documentAmount } from '../payments/payment-receipt';

type ProfitInvoice = CostedInvoice & {
  payments: { date: Date; amount: bigint }[];
};

// Allocate integer minor units against cumulative receipts. Subtracting two
// cutoffs releases each rounding remainder exactly once on final settlement.
function recognised(invoice: ProfitInvoice, before?: Date) {
  const basis = costAt(invoice, before);
  const paid = invoice.payments.reduce((sum, row) => before && row.date >= before ? sum : sum + row.amount, 0n);
  const netCash = paid - basis.refunded;
  const gross = netCash <= 0n ? 0n : netCash < basis.total ? netCash : basis.total;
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
  invoices: ProfitInvoice[], expenses: Pick<Expense, 'amount' | 'categoryType'>[], minorUnit: number,
  startDate?: Date, endExclusive?: Date,
) {
  // Historical invoices can predate a change in the currency's decimal precision.
  const currencyMinorUnit = invoices.reduce((digits, row) => Math.max(digits, row.currencyMinorUnit), minorUnit);
  const scale = (digits: number) => 10n ** BigInt(currencyMinorUnit - digits);
  let revenue = 0n, taxCollected = 0n, costOfGoodsSold = 0n;
  let customerRefunds = 0n, returns = 0n;
  let missingCostCount = 0, missingInvoiceCount = 0;
  for (const invoice of invoices) {
    const start = startDate ? recognised(invoice, startDate) : { gross: 0n, net: 0n, tax: 0n, cost: 0n, refunded: 0n, returned: 0n };
    const end = recognised(invoice, endExclusive);
    if (end.gross === start.gross && end.returned === start.returned &&
        end.refunded === start.refunded && end.cost === start.cost) continue;
    const factor = scale(invoice.currencyMinorUnit);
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
  const expenseScale = scale(minorUnit);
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
