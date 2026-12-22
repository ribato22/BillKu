import { Expense, Prisma } from '@prisma/client';
import { costAt, CostedInvoice, issuedLineCost, manualCreditAmount, manualCreditSelect, returnCostSelect, saleTax } from '../invoices/invoice-margin';
import { availablePortion } from '../invoices/return-allocation';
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
  const mayBeFree: Prisma.InvoiceWhereInput = { OR: [{ total: 0n }, { creditNotes: { some: credits } }] };
  const where: Prisma.InvoiceWhereInput = { OR: [
    { payments: { some: { currencyCode, date } } },
    { salesReturns: { some: { businessId, currencyCode, ...returnActivity(date) } } },
    { ...mayBeFree, deliveryNotes: { some: { businessId, confirmedAt: { not: null },
      items: { some: { invoiceItemId: { not: null } } },
      OR: [{ confirmedAt: { ...date, not: null } },
        { items: { some: { invoiceItemId: { not: null }, corrections: { some: { createdAt: date } } } } }],
    } } },
    { creditNotes: { some: { ...credits, OR: [{ appliedAt: date }, { appliedAt: null, issueDate: date }, { cancelledAt: date }] } } },
  ] };
  const select = {
    customerId: true,
    deliveryNotes: {
      where: { businessId, invoice: mayBeFree, confirmedAt: { ...throughEnd, not: null } },
      select: { confirmedAt: true, items: { where: { invoiceItemId: { not: null } }, select: {
        id: true, invoiceItemId: true, qty: true,
        corrections: { where: { createdAt: throughEnd }, select: { actualQty: true, createdAt: true } },
      } } },
    },
    salesReturns: { where: { businessId, currencyCode, createdAt: throughEnd }, select: {
      ...returnCostSelect, items: { select: { ...returnCostSelect.items.select, qty: true } },
    } },
    payments: { where: { currencyCode, date: throughEnd }, select: { date: true, amount: true } },
    balanceUses: { where: { businessId, currencyCode, date: throughEnd }, select: { date: true, amount: true } },
    creditNotes: { where: credits, select: manualCreditSelect },
  } as const;
  return { where, select };
}

type ProfitInvoice = Omit<CostedInvoice, 'salesReturns'> & Prisma.InvoiceGetPayload<{ select: ReturnType<typeof profitScope>['select'] }>;

// Free goods generate no cash event. Charge only confirmed units, using the
// original cost snapshot. Damaged goods stay expensed until actually restocked.
function freeGoodsAt(invoice: ProfitInvoice, before?: Date) {
  const shipped = new Map<string, Prisma.Decimal>();
  const deliveries = new Map<string, string>();
  const zero = new Prisma.Decimal(0);
  for (const note of invoice.deliveryNotes) {
    if (!note.confirmedAt || (before && note.confirmedAt >= before)) continue;
    for (const line of note.items) {
      if (!line.invoiceItemId) continue;
      let qty = line.qty;
      for (const correction of line.corrections) {
        if (!before || correction.createdAt < before) qty = Prisma.Decimal.min(qty, correction.actualQty);
      }
      deliveries.set(line.id, line.invoiceItemId);
      shipped.set(line.invoiceItemId, (shipped.get(line.invoiceItemId) ?? zero).plus(qty));
    }
  }
  const restored = new Map<string, { qty: Prisma.Decimal; cost: bigint; unknown: boolean }>();
  for (const row of invoice.salesReturns) {
    if ((before && row.createdAt >= before) || (row.reversedAt && (!before || row.reversedAt < before))) continue;
    for (const line of row.items) {
      if (!line.restock || !line.deliveryItemId || deliveries.get(line.deliveryItemId) !== line.invoiceItemId) continue;
      const prior = restored.get(line.invoiceItemId) ?? { qty: zero, cost: 0n, unknown: false };
      prior.qty = prior.qty.plus(line.qty);
      if (line.costAmount === null || !/^\d+$/.test(line.costAmount)) prior.unknown = true;
      else prior.cost += BigInt(line.costAmount);
      restored.set(line.invoiceItemId, prior);
    }
  }
  return invoice.items.map(item => {
    const back = restored.get(item.id);
    const actual = shipped.get(item.id) ?? zero;
    const qty = actual.minus(back?.qty ?? zero);
    if (qty.isZero()) return { qty, cost: 0n };
    const original = issuedLineCost(invoice, item);
    const allocated = back?.cost ?? 0n;
    if (qty.lt(0) || actual.gt(item.qty) || original === null || back?.unknown || allocated > original) {
      return { qty, cost: null };
    }
    return { qty, cost: availablePortion(original, allocated, back?.qty ?? zero, qty, item.qty) };
  });
}

// Allocate integer minor units against cumulative receipts. Subtracting two
// cutoffs releases each rounding remainder exactly once on final settlement.
function recognised(invoice: ProfitInvoice, before?: Date) {
  const basis = costAt(invoice, before);
  const paid = invoice.payments.reduce((sum, row) => before && row.date >= before ? sum : sum + row.amount, 0n);
  const used = invoice.balanceUses.reduce((sum, row) => before && row.date >= before ? sum : sum + row.amount, 0n);
  const credited = manualCreditAmount(invoice, before);
  const cap = basis.total > credited ? basis.total - credited : 0n;
  const netCash = paid - basis.refunded - used;
  const gross = netCash <= 0n ? 0n : netCash < cap ? netCash : cap;
  const tax = saleTax(invoice, gross);
  // The remaining price is the settlement target. A price concession does
  // not put inventory back on the shelf. With no price left, use deliveries.
  const free = invoice.total === 0n || (basis.total > 0n && cap === 0n);
  const cost = free ? 0n : basis.loss + (cap > 0n ? gross * basis.saleCost / cap : 0n);
  return { ...basis, gross, tax, net: gross - tax, cost, free };
}

function margin(profit: bigint, revenue: bigint) {
  if (revenue === 0n) return null;
  const magnitude = profit < 0n ? -profit : profit;
  const divisor = revenue < 0n ? -revenue : revenue;
  const hundredths = (magnitude * 10000n + divisor / 2n) / divisor;
  return Number((profit < 0n) !== (revenue < 0n) ? -hundredths : hundredths) / 100;
}

export const posProfitSelect = {
  currencyMinorUnit: true, total: true, taxAmount: true, items: { select: { costAmount: true } },
} as const;
type PosSale = Prisma.POSTransactionGetPayload<{ select: typeof posProfitSelect }>;
export const posReturnProfitSelect = {
  currencyMinorUnit: true, total: true, taxAmount: true, costAmount: true, transaction: { select: { total: true } },
} as const;
type PosReturn = Prisma.POSReturnGetPayload<{ select: typeof posReturnProfitSelect }>;

export function cashProfit(
  invoices: ProfitInvoice[], expenses: Pick<Expense, 'amount' | 'categoryType'>[], currencyMinorUnit: number,
  startDate?: Date, endExclusive?: Date, catalogMinorUnit = currencyMinorUnit, sales: PosSale[] = [], posReturns: PosReturn[] = [],
) {
  let revenue = 0n, taxCollected = 0n, costOfGoodsSold = 0n;
  let customerRefunds = 0n, returns = 0n, freeGoodsCost = 0n;
  let missingCostCount = 0, missingInvoiceCount = 0;
  for (const invoice of invoices) {
    const factor = currencyScale(invoice.currencyMinorUnit, currencyMinorUnit);
    const start = startDate ? recognised(invoice, startDate) :
      { gross: 0n, net: 0n, tax: 0n, cost: 0n, refunded: 0n, returned: 0n, free: false, missing: 0, incomplete: false };
    const end = recognised(invoice, endExclusive);
    let missing = 0;
    if (start.free || end.free) {
      const before = start.free && freeGoodsAt(invoice, startDate);
      const after = end.free && freeGoodsAt(invoice, endExclusive);
      const empty = { qty: new Prisma.Decimal(0), cost: 0n };
      for (let i = 0; i < invoice.items.length; i++) {
        const a = before ? before[i] : empty;
        const b = after ? after[i] : empty;
        if (a.cost === null || b.cost === null) {
          if (!a.qty.eq(b.qty) || a.cost !== b.cost) missing++;
        } else freeGoodsCost += (b.cost - a.cost) * factor;
      }
    }
    const settled = end.gross !== start.gross || end.cost !== start.cost || end.refunded !== start.refunded ||
      (end.returned !== start.returned && !end.free);
    // Allocate in the invoice's original units before normalizing the totals.
    revenue += (end.net - start.net) * factor;
    taxCollected += (end.tax - start.tax) * factor;
    costOfGoodsSold += (end.cost - start.cost) * factor;
    customerRefunds += (end.refunded - start.refunded) * factor;
    returns += (end.returned - start.returned) * factor;
    const basis = end.free ? start : end;
    missingCostCount += settled ? Math.max(missing, basis.missing) : missing;
    if (missing || (settled && basis.incomplete)) missingInvoiceCount++;
  }

  costOfGoodsSold += freeGoodsCost;

  // A register sale is settled and fulfilled at once. Each frozen line cost
  // is for the whole quantity, even on a fully discounted ticket.
  let posRevenue = 0n, posTax = 0n, posCost = 0n, missingPosCount = 0;
  for (const sale of sales) {
    const factor = currencyScale(sale.currencyMinorUnit!, currencyMinorUnit);
    posRevenue += (sale.total - sale.taxAmount) * factor;
    posTax += sale.taxAmount * factor;
    let missing = 0;
    for (const { costAmount } of sale.items) {
      if (costAmount === null || !/^\d+$/.test(costAmount)) {
        missing++;
        continue;
      }
      const value = BigInt(costAmount) * factor;
      posCost += value;
      if (sale.total === 0n) freeGoodsCost += value;
    }
    if (missing) missingPosCount++;
    missingCostCount += missing;
  }
  // A POS refund is independent of the original sale date. Its frozen cost
  // covers only goods restored to stock. Damaged goods remain expensed.
  let posRefunds = 0n;
  for (const row of posReturns) {
    const factor = currencyScale(row.currencyMinorUnit, currencyMinorUnit);
    const restored = BigInt(row.costAmount) * factor;
    posRevenue -= (row.total - row.taxAmount) * factor;
    posTax -= row.taxAmount * factor;
    posCost -= restored;
    posRefunds += row.total * factor;
    if (row.transaction.total === 0n) freeGoodsCost -= restored;
  }
  returns += posRefunds;
  customerRefunds += posRefunds;
  revenue += posRevenue;
  taxCollected += posTax;
  costOfGoodsSold += posCost;

  // Supplier settlements belong to cash flow. The issued invoice or receipt
  // already accounts for inventory costs.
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
    ...(posReturns.length && { posReturnCount: posReturns.length, posRefunds: documentAmount(posRefunds) }),
    ...((sales.length || posReturns.length) && { posCount: sales.length, missingPosCount, posRevenue: documentAmount(posRevenue),
      posTaxCollected: documentAmount(posTax), posCostOfGoodsSold: documentAmount(posCost) }),
    freeGoodsCost: documentAmount(freeGoodsCost),
    customerRefunds: documentAmount(customerRefunds), returns: documentAmount(returns),
    revenue: documentAmount(revenue), taxCollected: documentAmount(taxCollected),
    totalExpenses: documentAmount(totalExpenses), expenseBreakdown, costOfGoodsSold: documentAmount(costOfGoodsSold),
    grossProfit: documentAmount(grossProfit), netProfit: documentAmount(netProfit),
    grossMarginPercent: margin(grossProfit, revenue), netMarginPercent: margin(netProfit, revenue),
  };
}
