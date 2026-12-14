import { BadRequestException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { pendingCount } from '../payment-gateway/pending-payment';
import { getInvoiceBalance, invoiceBalanceRelations } from '../invoices/invoice-balance';
import { currencyScale, reportCurrency } from './report-currency';
import { jakartaDateKey, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { reportDateRange as dateRange, inPeriod, reportEndExclusive, returnActivity } from './report-period';
import { documentAmount } from '../payments/payment-receipt';
import { balanceProofNumber } from '../payments/customer-balance-proof';
import { carryingValue } from '../products/stock-ledger';
import { pendingReturn } from '../purchase-orders/purchase-returns';
import { cashProfit, profitScope } from './cash-profit';
import { issuedCostSelect, saleTax } from '../invoices/invoice-margin';

interface Period { from?: string; to?: string; currencyCode?: string }

const refundSelect = { createdAt: true, reversedAt: true, refundAmount: true } as const;
const isSupplierRefund = (kind: string) => kind === 'supplier_refund' || kind === 'supplier_refund_correction';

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

  // A payment or refund uses the invoice's stored precision, including after
  // a change to the currency catalog. Aggregate only after normalization.
  private customerMovements(businessId: string, currencyCode: string, date = dateRange(), db: Prisma.TransactionClient = this.prisma) {
    const scope = { currencyCode, invoice: { businessId, currencyCode, customer: { businessId } } };
    const invoice = { select: { currencyMinorUnit: true } } as const;
    return [
      db.payment.findMany({
        where: { ...scope, date, balanceUse: null }, select: { date: true, amount: true, method: true, invoice },
      }),
      db.salesReturn.findMany({
        where: { ...scope, businessId, ...returnActivity(date), refundAmount: { gt: 0n } }, select: { ...refundSelect, invoice },
      }),
      db.customerBalanceUse.findMany({
        where: { businessId, currencyCode, kind: 'refund', date, sourceInvoice: scope.invoice },
        select: { date: true, amount: true, sourceInvoice: invoice },
      }),
    ] as const;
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
    const [counts, payments, refunds, creditRefunds, customerCount] = await this.prisma.$transaction([
      this.invoiceCounts(businessId, currencyCode),
      ...this.customerMovements(businessId, currencyCode),
      this.prisma.customer.count({ where: { businessId, deletedAt: null } }),
    ]);
    let total = 0n, thisMonth = 0n;
    const add = (date: Date, amount: bigint, digits: number) => {
      const value = amount * currencyScale(digits, currencyMinorUnit);
      total += value;
      if (date >= from && date < next) thisMonth += value;
    };
    for (const payment of payments) add(payment.date, payment.amount, payment.invoice.currencyMinorUnit);
    for (const event of refundEvents(refunds, dateRange())) add(event.date, -event.amount, event.row.invoice.currencyMinorUnit);
    for (const refund of creditRefunds) add(refund.date, -refund.amount, refund.sourceInvoice.currencyMinorUnit);
    const invoices = { total: 0, draft: 0, sent: 0, partial: 0, paid: 0, overdue: summary.overdueCount };
    for (const row of counts) {
      invoices.total += row._count;
      invoices[row.status] = row._count;
    }
    return {
      currencyCode, currencyMinorUnit, availableCurrencies, invoices,
      revenue: { total: documentAmount(total), thisMonth: documentAmount(thisMonth), outstanding: summary.totalOutstanding },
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
    const paymentScope = { currencyCode, date: dateRange(options.startDate, options.endDate), balanceUse: null };
    const creditRefundScope = { businessId, currencyCode, date: paymentScope.date, kind: 'refund' };
    const refundScope = { businessId, currencyCode, ...returnActivity(paymentScope.date), refundAmount: { gt: 0n } };
    const invoices = await this.prisma.invoice.findMany({
      where: { businessId, currencyCode, customer: { businessId }, OR: [
        { payments: { some: paymentScope } }, { salesReturns: { some: refundScope } }, { balanceUses: { some: creditRefundScope } },
      ] },
      select: { id: true, invoiceNumber: true, currencyMinorUnit: true, customer: { select: { id: true, name: true } },
        salesReturns: { where: refundScope, select: refundSelect },
        balanceUses: { where: creditRefundScope, select: { date: true, amount: true } },
        total: true, payments: { where: paymentScope, select: { amount: true, date: true }, orderBy: { date: 'desc' } } },
    });
    let total = 0n;
    const rows = invoices.map(invoice => {
      const factor = currencyScale(invoice.currencyMinorUnit, currency.currencyMinorUnit);
      const events = [...refundEvents(invoice.salesReturns, paymentScope.date), ...invoice.balanceUses];
      const refunded = events.reduce((sum, event) => sum + event.amount, 0n) * factor;
      const received = invoice.payments.reduce((sum, row) => sum + row.amount, 0n) * factor - refunded;
      total += received;
      const paidAt = events.reduce((last, event) => !last || event.date > last ? event.date : last, invoice.payments[0]?.date);
      return {
        id: invoice.id, invoiceNumber: invoice.invoiceNumber, customer: invoice.customer,
        invoiceTotal: documentAmount(invoice.total * factor), total: documentAmount(received), customerRefunds: documentAmount(refunded),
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
    const invoices = await this.receivables.getOpenInvoices(businessId, currency.currencyCode, currency.currencyMinorUnit);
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
        ...(inv.invoiceCurrencyMinorUnit != null && { invoiceCurrencyMinorUnit: inv.invoiceCurrencyMinorUnit }),
      };

      if (inv.daysOverdue === 0) aging.current.push(item);
      else if (inv.daysOverdue <= 30) aging.days1_30.push(item);
      else if (inv.daysOverdue <= 60) aging.days31_60.push(item);
      else if (inv.daysOverdue <= 90) aging.days61_90.push(item);
      else aging.over90.push(item);
    });

    const sum = (bucket: AgingItem[]) => documentAmount(bucket.reduce((total, row) => total + BigInt(row.remaining), 0n));
    return {
      ...currency, aging,
      summary: {
        current: sum(aging.current), days1_30: sum(aging.days1_30), days31_60: sum(aging.days31_60),
        days61_90: sum(aging.days61_90), over90: sum(aging.over90),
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
    const where: any = { businessId, customer: { businessId }, currencyCode: options.currencyCode, issueDate: dateRange(options.startDate, options.endDate) };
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
      // Each CSV row carries its original precision. Preserve the exact integer
      // strings even when the document exceeds Number.MAX_SAFE_INTEGER.
      return [
        inv.invoiceNumber, inv.customer.name, jakartaDateKey(inv.issueDate), jakartaDateKey(inv.dueDate), inv.status,
        inv.subtotal, inv.taxAmount, inv.total, inv.currencyCode, inv.currencyMinorUnit,
        balance.totalPaid, balance.totalCredited, balance.remaining,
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
    const [invoices, payments, refunds, creditRefunds, statuses] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({ where: { businessId, currencyCode, issueDate: date }, select: { issueDate: true, status: true } }),
      ...this.customerMovements(businessId, currencyCode, date),
      this.invoiceCounts(businessId, currencyCode),
    ]);
    const byMonth = new Map(monthlyRevenue.map(bucket => [jakartaDateKey(bucket.start).slice(0, 7), bucket]));
    for (const invoice of invoices) {
      const bucket = byMonth.get(jakartaDateKey(invoice.issueDate).slice(0, 7))!;
      bucket.invoiceCount++;
      if (invoice.status === 'paid') bucket.paidCount++;
    }
    const add = (posted: Date, amount: bigint, digits: number) => {
      byMonth.get(jakartaDateKey(posted).slice(0, 7))!.revenue += amount * currencyScale(digits, currencyMinorUnit);
    };
    for (const payment of payments) add(payment.date, payment.amount, payment.invoice.currencyMinorUnit);
    for (const event of refundEvents(refunds, date)) add(event.date, -event.amount, event.row.invoice.currencyMinorUnit);
    for (const refund of creditRefunds) add(refund.date, -refund.amount, refund.sourceInvoice.currencyMinorUnit);
    const statusDistribution = { draft: 0, sent: 0, partial: 0, paid: 0 };
    for (const row of statuses) statusDistribution[row.status] = row._count;
    return {
      currencyCode, currencyMinorUnit, availableCurrencies,
      monthlyRevenue: monthlyRevenue.map(({ start, revenue, ...row }) => ({ ...row, revenue: documentAmount(revenue) })), statusDistribution,
      topDebtors: summary.topDebtors.map(d => ({ id: d.customerId, name: d.customerName, total: d.remainingAmountExact ?? d.remainingAmount })),
    };
  }

  /**
   * Get recent invoices for dashboard
   */
  async getRecentInvoices(businessId: string, limit = 5, requested?: string) {
    const { currencyCode, currencyMinorUnit } = await reportCurrency(this.prisma, businessId, requested);
    const invoices = await this.prisma.invoice.findMany({
      where: { businessId, currencyCode, customer: { businessId } },
      include: { customer: { select: { id: true, name: true } }, _count: { select: { paymentLinks: pendingCount } } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return invoices.map((inv) => ({
      id: inv.id,
      ...(inv._count.paymentLinks && { pendingPosting: true }),
      invoiceNumber: inv.invoiceNumber,
      customer: inv.customer.name,
      total: documentAmount(inv.total * currencyScale(inv.currencyMinorUnit, currencyMinorUnit)), currencyCode, currencyMinorUnit,
      status: inv.status,
      dueDate: inv.dueDate,
    }));
  }

  /**
   * Profit & Loss report
   */
  async getProfitLoss(businessId: string, options: Period = {}, tx?: Prisma.TransactionClient) {
    const db = tx ?? this.prisma;
    const scope = await reportCurrency(db, businessId, options.currencyCode);
    const { currencyCode } = scope;
    const date = dateRange(options.from, options.to);
    const activity = profitScope(businessId, currencyCode, date);
    const queries = [
      db.invoice.findMany({
        where: { businessId, currencyCode, status: { not: 'draft' }, customer: { businessId }, ...activity.where },
        select: { ...issuedCostSelect, ...activity.select },
      }),
      db.expense.findMany({ where: { businessId, currencyCode, date },
        select: { categoryType: true, amount: true }, orderBy: { categoryType: 'asc' } }),
    ] as const;
    const [invoices, expenses] = tx ? await Promise.all(queries) : await this.prisma.$transaction([...queries]);
    return {
      ...scope, ...cashProfit(invoices, expenses, scope.currencyMinorUnit, date.gte, reportEndExclusive(date), scope.catalogMinorUnit), basis: 'cash',
      period: { from: options.from ?? null, to: options.to ?? null },
    };
  }

  async getBalanceSheet(businessId: string, requested?: string) {
    const scope = await reportCurrency(this.prisma, businessId, requested);
    const { currencyCode, currencyMinorUnit } = scope;
    const catalogScale = currencyScale(scope.catalogMinorUnit, currencyMinorUnit);
    const defaultCurrency = scope.defaultCurrencyCode === currencyCode;
    const [invoices, spent, purchases, products] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({
        where: { businessId, currencyCode, customer: { businessId } }, select: { businessId: true, customerId: true, currencyCode: true,
          salesReturns: { where: { businessId, currencyCode, reversedAt: null }, select: { refundAmount: true } },
          currencyMinorUnit: true, total: true, taxAmount: true, status: true, ...invoiceBalanceRelations,
          balanceUses: { where: { businessId, currencyCode }, select: { ...invoiceBalanceRelations.balanceUses.select, kind: true } } },
      }),
      this.prisma.expense.findMany({ where: { businessId, currencyCode }, select: { amount: true } }),
      this.prisma.purchaseOrder.findMany({
        where: { businessId, currencyCode },
        select: {
          currencyMinorUnit: true, receivedAmount: true, paidAmount: true,
          payments: { select: { amount: true, kind: true } },
          returns: { where: { settledAt: null }, select: {
            mode: true, total: true, qty: true, refundAmount: true, settlements: { select: { amount: true, qty: true } },
          } },
        },
      }),
      this.prisma.product.findMany({
        where: { businessId, trackStock: true, currentStock: { gt: 0 }, ...(!defaultCurrency && { unitCostCurrencyCode: currencyCode }) },
        select: { currentStock: true, unitCost: true, unitCostCurrencyCode: true, stockValue: true },
      }),
    ]);
    let receipts = 0n, customerRefunds = 0n, customerBalances = 0n, open = 0n, collectedTax = 0n, openTax = 0n;
    let outstanding = 0, paid = 0;
    for (const invoice of invoices) {
      const factor = currencyScale(invoice.currencyMinorUnit, currencyMinorUnit);
      const { totalPaid, remaining, overpaid } = getInvoiceBalance(invoice);
      const refunded = invoice.salesReturns.reduce((sum, row) => sum + row.refundAmount, 0n);
      const returnedExcess = invoice.balanceUses.reduce((sum, row) => row.kind === 'refund' ? sum + row.amount : sum, 0n);
      customerRefunds += (refunded + returnedExcess) * factor;
      customerBalances += overpaid * factor;
      // The source balance already nets refunds and transfers. The matching
      // target payment offsets a transfer without adding any cash.
      receipts += (totalPaid - refunded) * factor;
      const paidBase = totalPaid - overpaid - refunded;
      collectedTax += saleTax(invoice, paidBase) * factor;
      if (invoice.status === 'paid' && remaining === 0n) paid++;
      if ((invoice.status === 'sent' || invoice.status === 'partial') && remaining > 0n) {
        outstanding++;
        open += remaining * factor;
        openTax += (saleTax(invoice, paidBase + remaining) - saleTax(invoice, paidBase)) * factor;
      }
    }
    const expenses = spent.reduce((total, expense) => total + expense.amount, 0n) * catalogScale;
    let supplierPayments = 0n, supplierPayables = 0n, supplierRefunds = 0n;
    let supplierRefundsDue = 0n, supplierReplacementsDue = 0n;
    for (const order of purchases) {
      const factor = currencyScale(order.currencyMinorUnit, currencyMinorUnit);
      // A purchase return reallocates paidAmount immediately, while cash
      // changes only when a signed supplier payment is recorded.
      supplierPayables += (order.receivedAmount - order.paidAmount) * factor;
      if (!order.payments.length) supplierPayments += order.paidAmount * factor; // Legacy orders without a payment history.
      for (const payment of order.payments) {
        supplierPayments += payment.amount * factor;
        if (isSupplierRefund(payment.kind)) supplierRefunds -= payment.amount * factor;
      }
      for (const claim of order.returns) {
        // Only the outstanding claim is an asset. Confirmed refunds already
        // appear in signed payments, and received replacements in inventory.
        const { remainingRefundAmount, remainingReplacementQty } = pendingReturn(claim);
        if (claim.mode === 'refund' && remainingRefundAmount > 0n) {
          supplierRefundsDue += remainingRefundAmount * factor;
        } else if (claim.mode === 'replacement' && claim.qty > 0 && remainingReplacementQty > 0) {
          supplierReplacementsDue += claim.total * BigInt(remainingReplacementQty) * factor / BigInt(claim.qty);
        }
      }
    }
    const cash = receipts - expenses - supplierPayments;
    let valuedStock = 0n;
    let missingCostCount = 0;
    for (const product of products) {
      if (product.unitCost === null || product.unitCostCurrencyCode !== currencyCode) {
        missingCostCount++;
      } else {
        valuedStock += carryingValue(product)! * catalogScale;
      }
    }
    const total = cash + open + valuedStock + supplierRefundsDue + supplierReplacementsDue;
    const liabilities = collectedTax + supplierPayables + customerBalances;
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
        customerBalances: documentAmount(customerBalances),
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
    tx?: Prisma.TransactionClient,
  ) {
    const db = tx ?? this.prisma;
    const currency = await reportCurrency(db, businessId, options.currencyCode);
    const { currencyCode } = currency;
    const dateFilter = dateRange(options.from, options.to);

    const queries = [
      ...this.customerMovements(businessId, currencyCode, dateFilter, db),
      db.expense.findMany({
        where: { businessId, currencyCode, date: dateFilter }, select: { amount: true, date: true, categoryType: true },
      }),
      db.supplierPayment.findMany({
        where: { purchaseOrder: { businessId, currencyCode }, date: dateFilter },
        select: { amount: true, date: true, kind: true, purchaseOrder: { select: { currencyMinorUnit: true } } },
      }),
    ] as const;
    const [payments, refunds, creditRefunds, expenses, supplierPayments] = tx ? await Promise.all(queries) : await this.prisma.$transaction([...queries]);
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
    const scale = (document: { currencyMinorUnit: number }) => currencyScale(document.currencyMinorUnit, currency.currencyMinorUnit);
    const catalogScale = currencyScale(currency.catalogMinorUnit, currency.currencyMinorUnit);
    const incoming = group([
      ...payments.map(p => ({ date: p.date, amount: p.amount * scale(p.invoice), category: p.method })),
      ...supplierPayments.filter(p => isSupplierRefund(p.kind)).map(p => ({
        date: p.date, amount: -p.amount * scale(p.purchaseOrder), category: 'supplierRefunds',
      })),
    ], 'inflow');
    // Supplier adjustments are signed deltas on their own posting day. Keep a
    // reversal in supplier outflows rather than treating it as a customer sale.
    const outgoing = group([
      ...expenses.map(e => ({ date: e.date, amount: e.amount * catalogScale, category: e.categoryType })),
      ...supplierPayments.filter(p => !isSupplierRefund(p.kind)).map(p => ({
        date: p.date, amount: p.amount * scale(p.purchaseOrder), category: 'supplierPayments',
      })),
      ...refundEvents(refunds, dateFilter).map(({ amount, date, row }) => ({
        date, amount: amount * scale(row.invoice), category: 'customerRefunds',
      })),
      ...creditRefunds.map(row => ({
        date: row.date, amount: row.amount * scale(row.sourceInvoice), category: 'customerRefunds',
      })),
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
    db: Prisma.TransactionClient = this.prisma,
  ) {
    const { page = 1, limit = 50 } = options;
    const currency = await reportCurrency(db, businessId, options.currencyCode);
    const { currencyCode, currencyMinorUnit } = currency;
    const catalogScale = currencyScale(currency.catalogMinorUnit, currencyMinorUnit);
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
    const invoices = await db.invoice.findMany({
      where: {
        businessId, currencyCode, customer: { businessId }, status: { not: 'draft' }, issueDate: dateFilter,
      },
      include: { customer: { select: { name: true } } },
    });

    invoices.forEach((inv) => {
      entries.push({
        date: inv.issueDate,
        type: 'INVOICE',
        reference: inv.invoiceNumber,
        description: `Invoice ke ${inv.customer.name}`,
        debit: inv.total * currencyScale(inv.currencyMinorUnit, currencyMinorUnit),
        credit: 0n,
      });
    });

    // 2. Payments received (Debit: Cash, Credit: Receivables)
    const payments = await db.payment.findMany({
      where: {
        invoice: { businessId, currencyCode, customer: { businessId } }, currencyCode, date: dateFilter, balanceUse: null,
      },
      include: {
        invoice: { select: { invoiceNumber: true, currencyMinorUnit: true, customer: { select: { name: true } } } },
      },
    });

    payments.forEach((p) => {
      entries.push({
        date: p.date,
        type: 'PAYMENT',
        reference: p.invoice.invoiceNumber,
        description: `Pembayaran dari ${p.invoice.customer.name} via ${p.method}`,
        debit: 0n,
        credit: p.amount * currencyScale(p.invoice.currencyMinorUnit, currencyMinorUnit),
      });
    });

    // An application moves credit from the balance to another receivable.
    // Only an actual refund reduces cash and reverses the original excess.
    const balanceUses = await db.customerBalanceUse.findMany({
      where: { businessId, currencyCode, date: dateFilter, sourceInvoice: { businessId, currencyCode, customer: { businessId } } },
      select: { id: true, date: true, amount: true, kind: true,
        sourceInvoice: { select: { invoiceNumber: true, currencyMinorUnit: true } },
        targetPayment: { select: { invoice: { select: { businessId: true, invoiceNumber: true } } } } },
    });
    for (const use of balanceUses) {
      const source = use.sourceInvoice.invoiceNumber;
      const target = use.targetPayment?.invoice;
      const refund = use.kind === 'refund';
      if (!refund && target?.businessId !== businessId) continue;
      const amount = use.amount * currencyScale(use.sourceInvoice.currencyMinorUnit, currencyMinorUnit);
      entries.push({
        date: use.date, reference: balanceProofNumber(use.id),
        type: refund ? 'CUSTOMER_BALANCE_REFUND' : 'CUSTOMER_BALANCE_APPLIED',
        description: refund ? 'Pengembalian kelebihan bayar ' + source : 'Pemakaian saldo dari ' + source + ' untuk ' + target!.invoiceNumber,
        debit: amount, credit: refund ? 0n : amount,
      });
    }

    // 3. Expenses recorded (Debit: Expense, Credit: Cash)
    const expenses = await db.expense.findMany({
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
        debit: e.amount * catalogScale,
        credit: 0n,
      });
    });

    const settlements = await db.supplierPayment.findMany({
      where: { purchaseOrder: { businessId, currencyCode }, date: dateFilter },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: { date: true, amount: true, kind: true, note: true,
        purchaseOrder: { select: { orderNumber: true, vendorName: true, currencyMinorUnit: true } } },
    });
    for (const row of settlements) {
      const amount = row.amount * currencyScale(row.purchaseOrder.currencyMinorUnit, currencyMinorUnit);
      if (isSupplierRefund(row.kind)) {
        const changed = row.kind === 'supplier_refund_correction';
        entries.push({
          date: row.date, reference: row.purchaseOrder.orderNumber, type: changed ? 'SUPPLIER_REFUND_CORRECTION' : 'SUPPLIER_REFUND',
          description: (changed ? 'Koreksi pengembalian dana dari ' : 'Pengembalian dana dari ') +
            row.purchaseOrder.vendorName + (row.note ? ' · ' + row.note : ''),
          debit: amount > 0n ? amount : 0n, credit: amount < 0n ? -amount : 0n,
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
        debit: reversal ? 0n : amount, credit: reversal ? -amount : 0n,
      });
    }

    // The applied credit note already accounts for the unpaid portion of a
    // return. Only the refunded portion needs a return entry and cash outflow.
    const refunds = await db.salesReturn.findMany({
      where: { businessId, currencyCode, invoice: { businessId, currencyCode, customer: { businessId } },
        ...returnActivity(dateFilter), refundAmount: { gt: 0n } },
      select: { ...refundSelect, returnNumber: true, invoice: { select: { invoiceNumber: true, currencyMinorUnit: true } } },
    });
    for (const { row, date, amount } of refundEvents(refunds, dateFilter)) {
      const source = { date, reference: row.returnNumber };
      const reversal = amount < 0n;
      const refund = row.refundAmount * currencyScale(row.invoice.currencyMinorUnit, currencyMinorUnit);
      entries.push({
        ...source, type: reversal ? 'SALES_RETURN_REVERSAL' : 'SALES_RETURN',
        description: (reversal ? 'Pembalikan retur untuk ' : 'Retur untuk ') + row.invoice.invoiceNumber,
        debit: reversal ? refund : 0n, credit: reversal ? 0n : refund,
      }, {
        ...source, type: reversal ? 'CUSTOMER_REFUND_REVERSAL' : 'CUSTOMER_REFUND',
        description: (reversal ? 'Pembalikan pengembalian dana untuk ' : 'Pengembalian dana untuk ') + row.invoice.invoiceNumber,
        debit: reversal ? 0n : refund, credit: reversal ? refund : 0n,
      });
    }

    // Credits reduce receivables when applied. A reversal restores the amount.
    const credits = await db.creditNote.findMany({
      where: { businessId, currencyCode, appliedAmount: { gt: 0 },
        invoice: { businessId, currencyCode, customer: { businessId } }, status: { in: ['applied', 'cancelled'] } },
      select: { customerId: true, appliedAmount: true, appliedAt: true, cancelledAt: true, status: true,
        creditNoteNumber: true, invoice: { select: { invoiceNumber: true, customerId: true, currencyMinorUnit: true } } },
    });
    const undatedCredits = { count: 0, total: 0n };
    for (const credit of credits) {
      if (!credit.invoice || credit.customerId !== credit.invoice.customerId) continue;
      const amount = credit.appliedAmount * currencyScale(credit.invoice.currencyMinorUnit, currencyMinorUnit);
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
