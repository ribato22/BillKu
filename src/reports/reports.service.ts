import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { getInvoiceBalance, invoiceBalanceRelations } from '../invoices/invoice-balance';
import { reportCurrency } from './report-currency';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { reportDateRange as dateRange, inPeriod, reportEndExclusive, returnActivity } from './report-period';
import { documentAmount } from '../payments/payment-receipt';
import { carryingValue } from '../products/stock-ledger';
import { cashProfit } from './cash-profit';
import { issuedCostSelect, returnCostSelect, saleTax } from '../invoices/invoice-margin';

interface Period { from?: string; to?: string; currencyCode?: string }

const refundSelect = { createdAt: true, reversedAt: true, refundAmount: true } as const;

// Positive amounts are outflows. A reversal offsets the original refund on
// its posting day. A replacement contributes its own full amount separately.
function refundEvents<T extends { createdAt: Date; reversedAt: Date | null; refundAmount: bigint }>(
  rows: T[], range: ReturnType<typeof dateRange>,
) {
  const events: { row: T; date: Date; amount: bigint }[] = [];
  for (const row of rows) {
    if (inPeriod(row.createdAt, range)) events.push({ row, date: row.createdAt, amount: row.refundAmount });
    if (row.reversedAt && inPeriod(row.reversedAt, range)) {
      events.push({ row, date: row.reversedAt, amount: -row.refundAmount });
    }
  }
  return events;
}

function monthStartInJakarta(now: Date, offset: number) {
  const localDate = new Date(jakartaDateKey(now));
  const first = new Date(Date.UTC(localDate.getUTCFullYear(), localDate.getUTCMonth() + offset, 1));
  return jakartaDateRange(jakartaDay(first)).gte;
}

@Injectable()
export class ReportsService {
  constructor(
    private prisma: PrismaService,
    private receivables: ReceivablesService,
  ) {}

  private invoiceCounts(businessId: string, currencyCode: string) {
    return this.prisma.invoice.groupBy({ by: ['status'], where: { businessId, currencyCode }, _count: true });
  }

  /**
   * Get dashboard summary
   */
  async getDashboard(businessId: string, requested?: string) {
    const summary = await this.receivables.getSummary(businessId, requested);
    const { currencyCode, currencyMinorUnit, availableCurrencies } = summary;
    const now = new Date(Date.now());
    const from = monthStartInJakarta(now, 0);
    const next = monthStartInJakarta(now, 1);
    const scope = { currencyCode, invoice: { businessId, currencyCode, customer: { businessId } } };
    const [counts, all, month, refunds, monthlyRefunds, reversed, customerCount] = await this.prisma.$transaction([
      this.invoiceCounts(businessId, currencyCode),
      this.prisma.payment.aggregate({ where: scope, _sum: { amount: true } }),
      this.prisma.payment.aggregate({ where: { ...scope, date: { gte: from, lt: next } }, _sum: { amount: true } }),
      this.prisma.salesReturn.aggregate({ where: { ...scope, businessId, reversedAt: null }, _sum: { refundAmount: true } }),
      this.prisma.salesReturn.aggregate({ where: { ...scope, businessId, createdAt: { gte: from, lt: next } }, _sum: { refundAmount: true } }),
      this.prisma.salesReturn.aggregate({ where: { ...scope, businessId, reversedAt: { gte: from, lt: next } }, _sum: { refundAmount: true } }),
      this.prisma.customer.count({ where: { businessId, deletedAt: null } }),
    ]);
    const invoices = { total: 0, draft: 0, sent: 0, partial: 0, paid: 0, overdue: summary.overdueCount };
    for (const row of counts) {
      invoices.total += row._count;
      invoices[row.status] = row._count;
    }
    return {
      currencyCode, currencyMinorUnit, availableCurrencies, invoices,
      revenue: { total: documentAmount((all._sum.amount ?? 0n) - (refunds._sum.refundAmount ?? 0n)),
        thisMonth: documentAmount((month._sum.amount ?? 0n) - (monthlyRefunds._sum.refundAmount ?? 0n) + (reversed._sum.refundAmount ?? 0n)),
        outstanding: summary.totalOutstanding },
      customers: { total: customerCount },
    };
  }

  /**
   * Get revenue report by period
   */
  async getRevenueReport(
    businessId: string, options: { startDate?: string; endDate?: string; currencyCode?: string } = {},
  ) {
    const currency = await reportCurrency(this.prisma, businessId, options.currencyCode);
    const currencyCode = currency.currencyCode;
    const paymentScope = { currencyCode, date: dateRange(options.startDate, options.endDate) };
    const refundScope = { businessId, currencyCode, ...returnActivity(paymentScope.date), refundAmount: { gt: 0n } };
    const invoices = await this.prisma.invoice.findMany({
      where: { businessId, currencyCode, customer: { businessId }, OR: [
        { payments: { some: paymentScope } }, { salesReturns: { some: refundScope } },
      ] },
      select: { id: true, invoiceNumber: true, customer: { select: { id: true, name: true } },
        salesReturns: { where: refundScope, select: refundSelect },
        total: true, payments: { where: paymentScope, select: { amount: true, date: true }, orderBy: { date: 'desc' } } },
    });
    let total = 0n;
    const rows = invoices.map(invoice => {
      const events = refundEvents(invoice.salesReturns, paymentScope.date);
      const refunded = events.reduce((sum, event) => sum + event.amount, 0n);
      const received = invoice.payments.reduce((sum, row) => sum + row.amount, 0n) - refunded;
      total += received;
      const paidAt = events.reduce((last, event) => !last || event.date > last ? event.date : last, invoice.payments[0]?.date);
      return {
        id: invoice.id, invoiceNumber: invoice.invoiceNumber, customer: invoice.customer,
        invoiceTotal: documentAmount(invoice.total), total: documentAmount(received), customerRefunds: documentAmount(refunded),
        paidAt,
      };
    }).sort((a,b) => b.paidAt.getTime() - a.paidAt.getTime());
    return { ...currency, invoices: rows, summary: { count: rows.length, total: documentAmount(total) } };
  }

  /**
   * Get aging report (outstanding invoices by age)
   */
  async getAgingReport(businessId: string, requested?: string) {
    const currency = await reportCurrency(this.prisma, businessId, requested);
    const invoices = await this.receivables.getOpenInvoices(businessId, currency.currencyCode);
    type AgingItem = Omit<(typeof invoices)[number], 'taxAmount'>;

    const aging = {
      current: [] as AgingItem[],
      days1_30: [] as AgingItem[],
      days31_60: [] as AgingItem[],
      days61_90: [] as AgingItem[],
      over90: [] as AgingItem[],
    };

    invoices.forEach((inv) => {
      const item = {
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        customer: inv.customer,
        dueDate: inv.dueDate,
        total: inv.total,
        remaining: inv.remaining,
        daysOverdue: inv.daysOverdue,
      };

      if (inv.daysOverdue === 0) aging.current.push(item);
      else if (inv.daysOverdue <= 30) aging.days1_30.push(item);
      else if (inv.daysOverdue <= 60) aging.days31_60.push(item);
      else if (inv.daysOverdue <= 90) aging.days61_90.push(item);
      else aging.over90.push(item);
    });

    return {
      ...currency, aging,
      summary: {
        current: aging.current.reduce((s, i) => s + i.remaining, 0),
        days1_30: aging.days1_30.reduce((s, i) => s + i.remaining, 0),
        days31_60: aging.days31_60.reduce((s, i) => s + i.remaining, 0),
        days61_90: aging.days61_90.reduce((s, i) => s + i.remaining, 0),
        over90: aging.over90.reduce((s, i) => s + i.remaining, 0),
      },
    };
  }

  /**
   * Export invoices as CSV data
   */
  async exportInvoicesCSV(
    businessId: string,
    options: { startDate?: string; endDate?: string; status?: string; currencyCode?: string } = {},
  ) {
    const where: any = { businessId, currencyCode: options.currencyCode, issueDate: dateRange(options.startDate, options.endDate) };
    if (options.status) {
      where.status = options.status;
    }

    const invoices = await this.prisma.invoice.findMany({
      where,
      include: { customer: true, ...invoiceBalanceRelations },
      orderBy: { issueDate: 'desc' },
    });

    // Generate CSV content
    const headers = [
      'Invoice Number',
      'Customer',
      'Issue Date',
      'Due Date',
      'Status',
      'Subtotal',
      'Tax',
      'Total', 'Currency', 'Minor Unit', 'Paid', 'Applied Credit', 'Remaining',
    ];

    const rows = invoices.map((inv) => {
      const balance = getInvoiceBalance(inv);
      return [
      inv.invoiceNumber,
      inv.customer.name,
      jakartaDateKey(inv.issueDate),
      jakartaDateKey(inv.dueDate),
      inv.status,
      Number(inv.subtotal),
      Number(inv.taxAmount),
      Number(inv.total), inv.currencyCode, inv.currencyMinorUnit, balance.totalPaid.toString(), balance.totalCredited.toString(), balance.remaining.toString(),
      ];
    });

    const csv = [
      headers.join(','),
      ...rows.map(row => row.map(value => '"' + String(value).replaceAll('"', '""') + '"').join(',')),
    ].join('\n');

    return { csv, count: invoices.length };
  }

  /**
   * Get chart data for dashboard visualization
   */
  async getChartData(businessId: string, months = 6, requested?: string) {
    if (!Number.isInteger(months) || months < 1 || months > 120) throw new BadRequestException('Rentang bulan tidak valid.');
    const summary = await this.receivables.getSummary(businessId, requested);
    const { currencyCode, currencyMinorUnit, availableCurrencies } = summary;
    const today = new Date(Date.now());
    const monthlyRevenue = Array.from({ length: months }, (_, i) => {
      const start = monthStartInJakarta(today, i + 1 - months);
      return { start, month: start.toLocaleDateString('id-ID', { month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' }),
        revenue: 0n, invoiceCount: 0, paidCount: 0 };
    });
    const date = { gte: monthlyRevenue[0].start, lt: monthStartInJakarta(today, 1) };
    const [invoices, payments, refunds, statuses] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({ where: { businessId, currencyCode, issueDate: date }, select: { issueDate: true, status: true } }),
      this.prisma.payment.findMany({ where: { invoice: { businessId, currencyCode, customer: { businessId } }, currencyCode, date },
        select: { amount: true, date: true } }),
      this.prisma.salesReturn.findMany({ where: { businessId, invoice: { businessId, currencyCode, customer: { businessId } },
        currencyCode, ...returnActivity(date), refundAmount: { gt: 0n } }, select: refundSelect }),
      this.invoiceCounts(businessId, currencyCode),
    ]);
    const byMonth = new Map(monthlyRevenue.map(bucket => [jakartaDateKey(bucket.start).slice(0, 7), bucket]));
    for (const invoice of invoices) {
      const bucket = byMonth.get(jakartaDateKey(invoice.issueDate).slice(0, 7))!;
      bucket.invoiceCount++;
      if (invoice.status === 'paid') bucket.paidCount++;
    }
    for (const payment of payments) byMonth.get(jakartaDateKey(payment.date).slice(0, 7))!.revenue += payment.amount;
    for (const event of refundEvents(refunds, date)) byMonth.get(jakartaDateKey(event.date).slice(0, 7))!.revenue -= event.amount;
    const statusDistribution = { draft: 0, sent: 0, partial: 0, paid: 0 };
    for (const row of statuses) statusDistribution[row.status] = row._count;
    return {
      currencyCode, currencyMinorUnit, availableCurrencies,
      monthlyRevenue: monthlyRevenue.map(({ start, revenue, ...row }) => ({ ...row, revenue: documentAmount(revenue) })), statusDistribution,
      topDebtors: summary.topDebtors.map(d => ({ id: d.customerId, name: d.customerName, total: d.remainingAmount })),
    };
  }

  /**
   * Get recent invoices for dashboard
   */
  async getRecentInvoices(businessId: string, limit = 5, requested?: string) {
    const { currencyCode } = await reportCurrency(this.prisma, businessId, requested);
    const invoices = await this.prisma.invoice.findMany({
      where: { businessId, currencyCode },
      include: { customer: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return invoices.map((inv) => ({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      customer: inv.customer.name,
      total: Number(inv.total), currencyCode: inv.currencyCode, currencyMinorUnit: inv.currencyMinorUnit,
      status: inv.status,
      dueDate: inv.dueDate,
    }));
  }

  /**
   * Profit & Loss report
   */
  async getProfitLoss(businessId: string, options: Period = {}) {
    const scope = await reportCurrency(this.prisma, businessId, options.currencyCode);
    const { currencyCode } = scope;
    const date = dateRange(options.from, options.to);
    const throughEnd = { ...date, gte: undefined };
    const [invoices, expenses] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({
        where: { businessId, currencyCode, status: { not: 'draft' }, customer: { businessId },
          OR: [
            { payments: { some: { currencyCode, date } } },
            { salesReturns: { some: { businessId, currencyCode, ...returnActivity(date) } } },
          ] },
        select: { ...issuedCostSelect,
          salesReturns: { where: { businessId, currencyCode, createdAt: throughEnd }, select: returnCostSelect },
          payments: { where: { currencyCode, date: throughEnd }, select: { date: true, amount: true } } },
      }),
      this.prisma.expense.findMany({ where: { businessId, currencyCode, date },
        select: { categoryType: true, amount: true }, orderBy: { categoryType: 'asc' } }),
    ]);
    return {
      ...scope, ...cashProfit(invoices, expenses, scope.currencyMinorUnit, date.gte, reportEndExclusive(date)), basis: 'cash',
      period: { from: options.from ?? null, to: options.to ?? null },
    };
  }

  async getBalanceSheet(businessId: string, requested?: string) {
    const scope = await reportCurrency(this.prisma, businessId, requested);
    const { currencyCode } = scope;
    const defaultCurrency = scope.defaultCurrencyCode === currencyCode;
    const [invoices, spent, purchases, products] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({
        where: { businessId, currencyCode, customer: { businessId } }, select: { businessId: true, customerId: true, currencyCode: true,
          salesReturns: { where: { businessId, currencyCode, reversedAt: null }, select: { refundAmount: true } },
          total: true, taxAmount: true, status: true, ...invoiceBalanceRelations },
      }),
      this.prisma.expense.aggregate({ where: { businessId, currencyCode }, _sum: { amount: true } }),
      this.prisma.purchaseOrder.findMany({
        where: { businessId, currencyCode },
        select: {
          receivedAmount: true, paidAmount: true,
          payments: { select: { amount: true, kind: true } },
          returns: { where: { settledAt: null }, select: { mode: true, total: true, refundAmount: true } },
        },
      }),
      this.prisma.product.findMany({
        where: { businessId, trackStock: true, currentStock: { gt: 0 }, ...(!defaultCurrency && { unitCostCurrencyCode: currencyCode }) },
        select: { currentStock: true, unitCost: true, unitCostCurrencyCode: true, stockValue: true },
      }),
    ]);
    let receipts = 0n, customerRefunds = 0n, open = 0n, collectedTax = 0n, openTax = 0n;
    let outstanding = 0, paid = 0;
    for (const invoice of invoices) {
      const { totalPaid, remaining } = getInvoiceBalance(invoice);
      const refunded = invoice.salesReturns.reduce((sum, row) => sum + row.refundAmount, 0n);
      customerRefunds += refunded;
      receipts += totalPaid - refunded;
      const paidBase = (totalPaid > invoice.total ? invoice.total : totalPaid) - refunded;
      collectedTax += saleTax(invoice, paidBase);
      if (invoice.status === 'paid' && remaining === 0n) paid++;
      if ((invoice.status === 'sent' || invoice.status === 'partial') && remaining > 0n) {
        outstanding++;
        open += remaining;
        openTax += saleTax(invoice, paidBase + remaining) - saleTax(invoice, paidBase);
      }
    }
    const expenses = spent._sum.amount ?? 0n;
    let supplierPayments = 0n, supplierPayables = 0n, supplierRefunds = 0n;
    let supplierRefundsDue = 0n, supplierReplacementsDue = 0n;
    for (const order of purchases) {
      // A purchase return reallocates paidAmount immediately, while cash
      // changes only when a signed supplier payment is recorded.
      supplierPayables += order.receivedAmount - order.paidAmount;
      if (!order.payments.length) supplierPayments += order.paidAmount; // Legacy orders without a payment history.
      for (const payment of order.payments) {
        supplierPayments += payment.amount;
        if (payment.kind === 'supplier_refund') supplierRefunds -= payment.amount;
      }
      for (const claim of order.returns) {
        if (claim.mode === 'refund') supplierRefundsDue += claim.refundAmount;
        if (claim.mode === 'replacement') supplierReplacementsDue += claim.total;
      }
    }
    const cash = receipts - expenses - supplierPayments;
    let valuedStock = 0n;
    let missingCostCount = 0;
    for (const product of products) {
      if (product.unitCost === null || product.unitCostCurrencyCode !== currencyCode) {
        missingCostCount++;
      } else {
        valuedStock += carryingValue(product)!;
      }
    }
    const total = cash + open + valuedStock + supplierRefundsDue + supplierReplacementsDue;
    const liabilities = collectedTax + supplierPayables;
    return {
      ...scope, asOf: new Date(), assets: {
        cash: documentAmount(cash), receivables: documentAmount(open), inventory: documentAmount(valuedStock),
        supplierRefundsDue: documentAmount(supplierRefundsDue), supplierReplacementsDue: documentAmount(supplierReplacementsDue),
        total: documentAmount(total),
      },
      inventoryValuation: { basis: 'unitCost', applicable: defaultCurrency || products.length > 0, missingCostCount },
      supplierPayments: documentAmount(supplierPayments), supplierRefunds: documentAmount(supplierRefunds),
      customerRefunds: documentAmount(customerRefunds),
      liabilities: { expenses: documentAmount(expenses), supplierPayables: documentAmount(supplierPayables),
        taxCollected: documentAmount(collectedTax), taxFromReceivables: documentAmount(openTax), total: documentAmount(liabilities) },
      equity: documentAmount(total - liabilities),
      tax: { collected: documentAmount(collectedTax), outstanding: documentAmount(openTax), totalTaxLiability: documentAmount(collectedTax) },
      invoiceCounts: { paid, outstanding },
    };
  }

  /**
   * Cash Flow Statement (Direct Method)
   * Supplier settlements are cash movements, not an additional operating expense.
   */
  async getCashFlowStatement(
    businessId: string,
    options: Period = {},
  ) {
    const currency = await reportCurrency(this.prisma, businessId, options.currencyCode);
    const { currencyCode } = currency;
    const dateFilter = dateRange(options.from, options.to);

    const [payments, expenses, supplierPayments, refunds] = await this.prisma.$transaction([
      this.prisma.payment.findMany({
        where: { invoice: { businessId, currencyCode, customer: { businessId } }, currencyCode, date: dateFilter },
        select: { amount: true, date: true, method: true },
      }),
      this.prisma.expense.findMany({
        where: { businessId, currencyCode, date: dateFilter }, select: { amount: true, date: true, categoryType: true },
      }),
      this.prisma.supplierPayment.findMany({
        where: { purchaseOrder: { businessId, currencyCode }, date: dateFilter }, select: { amount: true, date: true, kind: true },
      }),
      this.prisma.salesReturn.findMany({
        where: { businessId, currencyCode, invoice: { businessId, currencyCode, customer: { businessId } },
          ...returnActivity(dateFilter), refundAmount: { gt: 0n } },
        select: refundSelect,
      }),
    ]);
    const monthly = new Map<string, { inflow: bigint; outflow: bigint }>();
    function group(rows: { date: Date; amount: bigint; category: string }[], side: 'inflow' | 'outflow') {
      const totals = new Map<string, bigint>();
      let total = 0n;
      for (const { amount, category, date } of rows) {
        total += amount;
        totals.set(category, (totals.get(category) ?? 0n) + amount);
        const month = jakartaDateKey(date).slice(0, 7);
        const entry = monthly.get(month) ?? { inflow: 0n, outflow: 0n };
        entry[side] += amount;
        monthly.set(month, entry);
      }
      const breakdown = Object.fromEntries([...totals].map(([key, amount]) => [key, documentAmount(amount)]));
      return { total, breakdown, transactionCount: rows.length };
    }
    const incoming = group([
      ...payments.map(p => ({ ...p, category: p.method })),
      ...supplierPayments.filter(p => p.kind === 'supplier_refund').map(p => ({
        date: p.date, amount: -p.amount, category: 'supplierRefunds',
      })),
    ], 'inflow');
    // Supplier adjustments are signed deltas on their own posting day. Keep a
    // reversal in supplier outflows rather than treating it as a customer sale.
    const outgoing = group([
      ...expenses.map(e => ({ ...e, category: e.categoryType })),
      ...supplierPayments.filter(p => p.kind !== 'supplier_refund').map(p => ({ ...p, category: 'supplierPayments' })),
      ...refundEvents(refunds, dateFilter).map(({ amount, date }) => ({ amount, date, category: 'customerRefunds' })),
    ], 'outflow');
    const monthlyBreakdown = [...monthly.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, { inflow, outflow }]) => ({
        month, inflow: documentAmount(inflow), outflow: documentAmount(outflow), netCash: documentAmount(inflow - outflow),
      }));
    const netCashFlow = documentAmount(incoming.total - outgoing.total);

    return {
      ...currency,
      operatingActivities: {
        inflows: {
          total: documentAmount(incoming.total), byMethod: incoming.breakdown, transactionCount: incoming.transactionCount,
          supplierRefunds: incoming.breakdown.supplierRefunds ?? 0,
        },
        outflows: {
          total: documentAmount(outgoing.total), byCategory: outgoing.breakdown,
          supplierPayments: outgoing.breakdown.supplierPayments ?? 0, customerRefunds: outgoing.breakdown.customerRefunds ?? 0,
          transactionCount: outgoing.transactionCount,
        },
        netOperating: netCashFlow,
      },
      netCashFlow,
      monthlyBreakdown,
      period: {
        from: options.from || null,
        to: options.to || null,
      },
    };
  }

  /**
   * General Ledger (Buku Besar)
   * Chronological journal of all financial transactions
   */
  async getGeneralLedger(
    businessId: string,
    options: Period & { page?: number; limit?: number } = {},
  ) {
    const { page = 1, limit = 50 } = options;
    const currency = await reportCurrency(this.prisma, businessId, options.currencyCode);
    const { currencyCode } = currency;
    const dateFilter = dateRange(options.from, options.to);

    // Collect all financial transactions
    const entries: Array<{
      date: Date;
      type: string;
      reference: string;
      description: string;
      debit: bigint;
      credit: bigint;
    }> = [];

    // 1. Invoices created (Debit: Receivables, Credit: Revenue)
    const invoices = await this.prisma.invoice.findMany({
      where: {
        businessId, currencyCode, status: { not: 'draft' }, issueDate: dateFilter,
      },
      include: { customer: { select: { name: true } } },
    });

    invoices.forEach((inv) => {
      entries.push({
        date: inv.issueDate,
        type: 'INVOICE',
        reference: inv.invoiceNumber,
        description: `Invoice ke ${inv.customer.name}`,
        debit: inv.total,
        credit: 0n,
      });
    });

    // 2. Payments received (Debit: Cash, Credit: Receivables)
    const payments = await this.prisma.payment.findMany({
      where: {
        invoice: { businessId, currencyCode }, currencyCode, date: dateFilter,
      },
      include: {
        invoice: { select: { invoiceNumber: true, customer: { select: { name: true } } } },
      },
    });

    payments.forEach((p) => {
      entries.push({
        date: p.date,
        type: 'PAYMENT',
        reference: p.invoice.invoiceNumber,
        description: `Pembayaran dari ${p.invoice.customer.name} via ${p.method}`,
        debit: 0n,
        credit: p.amount,
      });
    });

    // 3. Expenses recorded (Debit: Expense, Credit: Cash)
    const expenses = await this.prisma.expense.findMany({
      where: {
        businessId, currencyCode, date: dateFilter,
      },
    });

    expenses.forEach((e) => {
      entries.push({
        date: e.date,
        type: 'EXPENSE',
        reference: `EXP-${e.id.slice(-6).toUpperCase()}`,
        description: `${e.categoryType}: ${e.description}`,
        debit: e.amount,
        credit: 0n,
      });
    });

    const settlements = await this.prisma.supplierPayment.findMany({
      where: { purchaseOrder: { businessId, currencyCode }, date: dateFilter },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: { date: true, amount: true, kind: true, note: true, purchaseOrder: { select: { orderNumber: true, vendorName: true } } },
    });
    for (const row of settlements) {
      if (row.kind === 'supplier_refund') {
        entries.push({
          date: row.date, reference: row.purchaseOrder.orderNumber, type: 'SUPPLIER_REFUND',
          description: 'Pengembalian dana dari ' + row.purchaseOrder.vendorName + (row.note ? ' · ' + row.note : ''),
          debit: 0n, credit: -row.amount,
        });
        continue;
      }
      const correction = row.kind === 'installment_correction';
      const reversal = row.amount < 0n;
      const description = row.kind === 'installment_cancellation' ? 'Pembatalan cicilan ke '
        : correction ? 'Koreksi cicilan ke ' : reversal ? 'Koreksi pembayaran ke ' : 'Pembayaran ke ';
      entries.push({
        date: row.date, reference: row.purchaseOrder.orderNumber,
        type: correction ? 'SUPPLIER_CORRECTION' : reversal ? 'SUPPLIER_REVERSAL' : 'SUPPLIER_PAYMENT',
        description: description + row.purchaseOrder.vendorName + ((correction || reversal) && row.note ? ' · ' + row.note : ''),
        debit: reversal ? 0n : row.amount, credit: reversal ? -row.amount : 0n,
      });
    }

    // The applied credit note already accounts for the unpaid portion of a
    // return. Only the refunded portion needs a return entry and cash outflow.
    const refunds = await this.prisma.salesReturn.findMany({
      where: { businessId, currencyCode, invoice: { businessId, currencyCode, customer: { businessId } },
        ...returnActivity(dateFilter), refundAmount: { gt: 0n } },
      select: { ...refundSelect, returnNumber: true, invoice: { select: { invoiceNumber: true } } },
    });
    for (const { row, date, amount } of refundEvents(refunds, dateFilter)) {
      const source = { date, reference: row.returnNumber };
      const reversal = amount < 0n;
      entries.push({
        ...source, type: reversal ? 'SALES_RETURN_REVERSAL' : 'SALES_RETURN',
        description: (reversal ? 'Pembalikan retur untuk ' : 'Retur untuk ') + row.invoice.invoiceNumber,
        debit: reversal ? row.refundAmount : 0n, credit: reversal ? 0n : row.refundAmount,
      }, {
        ...source, type: reversal ? 'CUSTOMER_REFUND_REVERSAL' : 'CUSTOMER_REFUND',
        description: (reversal ? 'Pembalikan pengembalian dana untuk ' : 'Pengembalian dana untuk ') + row.invoice.invoiceNumber,
        debit: reversal ? 0n : row.refundAmount, credit: reversal ? row.refundAmount : 0n,
      });
    }

    // Credits reduce receivables when applied. A reversal restores the amount.
    const credits = await this.prisma.creditNote.findMany({
      where: { businessId, currencyCode, appliedAmount: { gt: 0 },
        invoice: { businessId, currencyCode }, status: { in: ['applied', 'cancelled'] } },
      select: { customerId: true, appliedAmount: true, appliedAt: true, cancelledAt: true, status: true,
        creditNoteNumber: true, invoice: { select: { invoiceNumber: true, customerId: true } } },
    });
    const undatedCredits = { count: 0, total: 0n };
    for (const credit of credits) {
      if (!credit.invoice || credit.customerId !== credit.invoice.customerId) continue;
      const amount = credit.appliedAmount;
      if (!credit.appliedAt) { undatedCredits.count++; undatedCredits.total += amount; }
      else if (inPeriod(credit.appliedAt, dateFilter)) entries.push({
        date: credit.appliedAt, type: 'CREDIT_NOTE', reference: credit.creditNoteNumber,
        description: `Kredit untuk ${credit.invoice.invoiceNumber}`, debit: 0n, credit: amount,
      });
      if (credit.cancelledAt && inPeriod(credit.cancelledAt, dateFilter)) entries.push({
        date: credit.cancelledAt, type: 'CREDIT_REVERSAL', reference: credit.creditNoteNumber,
        description: `Pembalikan kredit untuk ${credit.invoice.invoiceNumber}`, debit: amount, credit: 0n,
      });
    }
    entries.sort((a, b) => b.date.getTime() - a.date.getTime() || a.reference.localeCompare(b.reference));

    // Paginate
    const total = entries.length;
    const paginatedEntries = entries.slice((page - 1) * limit, page * limit);

    // Calculate totals
    const totalDebit = entries.reduce((sum, e) => sum + e.debit, 0n);
    const totalCredit = entries.reduce((sum, e) => sum + e.credit, 0n);

    return {
      ...currency, undatedCredits: { count: undatedCredits.count, total: documentAmount(undatedCredits.total) },
      entries: paginatedEntries.map((e) => ({
        ...e, debit: documentAmount(e.debit), credit: documentAmount(e.credit),
        date: e.date.toISOString(),
      })),
      summary: {
        totalDebit: documentAmount(totalDebit),
        totalCredit: documentAmount(totalCredit),
        balance: documentAmount(totalCredit - totalDebit),
        transactionCount: total,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      period: {
        from: options.from || null,
        to: options.to || null,
      },
    };
  }
}
