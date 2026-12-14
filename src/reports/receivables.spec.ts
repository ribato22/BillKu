import { InvoiceStatus } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { ReportsService } from './reports.service';
import { AuditService } from '../audit/audit.service';
import { ProductsService } from '../products/products.service';
import { PurchaseOrdersService } from '../purchase-orders/purchase-orders.service';

describe('receivables across reports', () => {
  const day = 86_400_000;
  let directory: string;
  let db: PrismaService;
  let reports: ReportsService;
  let receivables: ReceivablesService;
  let businessId: string;
  let customerId: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-reports-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl },
      stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: {
      code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix',
    } });
    await db.currency.create({ data: { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' } });
    const business = await db.business.create({ data: {
      name: 'Usaha Uji', user: { create: { email: 'reports@example.test', passwordHash: 'fixture' } },
    } });
    businessId = business.id;
    const customer = await db.customer.create({ data: { businessId, name: 'Pelanggan' } });
    customerId = customer.id;
    receivables = new ReceivablesService(db);
    reports = new ReportsService(db, receivables);
  }, 30000);

  beforeEach(async () => {
    await db.purchaseOrder.deleteMany();
    await db.creditNote.deleteMany();
    await db.invoice.deleteMany();
    await db.product.deleteMany();
    await db.expense.deleteMany();
  });

  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  function createInvoice(
    number: string, status: InvoiceStatus, total: number, daysOverdue: number, payment?: number,
    owner = { businessId, customerId },
  ) {
    const todayInJakarta = Math.floor((Date.now() + 7 * 3_600_000) / day);
    const dueDate = new Date((todayInJakarta - daysOverdue) * day);
    return db.invoice.create({ data: {
      ...owner, invoiceNumber: number, publicId: number, issueDate: dueDate, dueDate,
      status, currencyCode: 'IDR', currencyMinorUnit: 0, total,
      payments: payment ? { create: { amount: payment, date: new Date(), currencyCode: 'IDR', method: 'transfer' } } : undefined,
    } });
  }

  it('recognizes supplier debt on receipt, then counts a retried installment once in the correct currency and WIB month', async () => {
    const service = new PurchaseOrdersService(db);
    const product = await db.product.create({ data: { businessId, name: 'Barang', price: 60000, trackStock: true } });
    const po = await service.create(businessId, {
      vendorName: 'Toko', orderDate: '2025-01-01', paymentTerms: 'credit', dueDate: '2025-02-20',
      items: [{ productId: product.id, description: 'Barang', qty: 10, unitPrice: 50000 }],
    });
    const balance = () => reports.getBalanceSheet(businessId);
    expect((await balance()).liabilities.supplierPayables).toBe(0);
    await service.receiveStock(businessId, po.id);
    expect(await balance()).toMatchObject({ assets: { cash: 0, inventory: 500000 }, liabilities: { supplierPayables: 500000 }, equity: 0 });
    const dto = { requestId: crypto.randomUUID(), amount: 200000, expectedRemainingAmount: 500000 };
    const pay = () => service.paySupplier(businessId, po.id, dto);
    await pay();
    await pay();
    expect(await balance()).toMatchObject({ assets: { cash: -200000, inventory: 500000 }, liabilities: { supplierPayables: 300000, total: 300000 }, equity: 0 });
    expect(await reports.getBalanceSheet(businessId, 'USD')).toMatchObject({ assets: { cash: 0 }, liabilities: { supplierPayables: 0 } });
    expect((await reports.getProfitLoss(businessId)).totalExpenses).toBe(0);
    await db.supplierPayment.updateMany({ where: { purchaseOrderId: po.id }, data: { date: new Date('2025-01-31T17:00:00Z') } });
    const feb = { from: '2025-02-01', to: '2025-02-28' };
    expect(await reports.getCashFlowStatement(businessId, { to: '2025-01-31' })).toMatchObject({ netCashFlow: 0 });
    expect(await reports.getCashFlowStatement(businessId, feb)).toMatchObject({
      netCashFlow: -200000, operatingActivities: { outflows: { transactionCount: 1, supplierPayments: 200000 } },
      monthlyBreakdown: [{ month: '2025-02', outflow: 200000 }],
    });
    expect((await reports.getGeneralLedger(businessId, feb)).entries).toMatchObject([{ type: 'SUPPLIER_PAYMENT', debit: 200000 }]);
    try {
      await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
      expect(await reports.getBalanceSheet(businessId, 'IDR')).toMatchObject({
        inventoryValuation: { applicable: true }, assets: { cash: -200000, inventory: 500000 },
        liabilities: { supplierPayables: 300000 }, equity: 0,
      });
    } finally {
      await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'IDR' } });
    }
  });

  it('uses recorded acquisition costs for stocked units and identifies incomplete valuations', async () => {
    const products = new ProductsService(db, new AuditService(db));
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const stock = { price: 100_000, trackStock: true, currentStock: 3 };
    const known = await products.create(businessId, userId, { ...stock, name: 'Known', unitCost: 70_000 });
    const legacy = await products.create(businessId, userId, { ...stock, name: 'Legacy' });
    await products.create(businessId, userId, { ...stock, name: 'Gift', unitCost: 0 });
    await products.create(businessId, userId, { ...stock, name: 'Out of stock', currentStock: 0 });
    await products.create(businessId, userId, { ...stock, name: 'Service', trackStock: false });
    const another = await db.business.create({ data: {
      name: 'Other inventory', user: { create: { email: 'other-inventory@example.test', passwordHash: 'fixture' } },
    } });
    await products.create(another.id, another.userId, { ...stock, name: 'Other', unitCost: 40_000 });

    expect(known).toMatchObject({ price: 100_000, unitCost: 70_000, unitCostCurrencyCode: 'IDR' });
    expect(legacy).toMatchObject({ unitCost: null, unitCostCurrencyCode: null });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { inventory: 210_000, total: 210_000 }, equity: 210_000,
      inventoryValuation: { basis: 'unitCost', applicable: true, missingCostCount: 1 },
    });
    expect(await reports.getBalanceSheet(businessId, 'USD')).toMatchObject({
      assets: { inventory: 0 }, inventoryValuation: { applicable: false, missingCostCount: 0 },
    });
    await products.update(businessId, known.id, { price: 200_000 });
    expect(await products.findOne(businessId, known.id)).toMatchObject({ price: 200_000, unitCost: 70_000 });
    await expect(products.update(businessId, known.id, { unitCost: 500, unitCostCurrencyCode: 'ZZZ' }))
      .rejects.toThrow('Mata uang harga perolehan');
    await products.update(businessId, legacy.id, { unitCost: 0 });
    expect((await reports.getBalanceSheet(businessId)).inventoryValuation.missingCostCount).toBe(0);

    try {
      await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
      expect(await products.update(businessId, known.id, { unitCost: 75_000, unitCostCurrencyCode: 'IDR' }))
        .toMatchObject({ unitCost: 75_000, unitCostCurrencyCode: 'IDR' });
      expect(await reports.getBalanceSheet(businessId)).toMatchObject({
        assets: { inventory: 0 }, inventoryValuation: { applicable: true, missingCostCount: 3 },
      });
      await products.update(businessId, known.id, { unitCost: 150, unitCostCurrencyCode: 'USD' });
      expect(await reports.getBalanceSheet(businessId)).toMatchObject({
        currencyMinorUnit: 2, assets: { inventory: 450 }, inventoryValuation: { missingCostCount: 2 },
      });
      expect(await products.update(businessId, known.id, { unitCost: null })).toMatchObject({
        unitCost: null, unitCostCurrencyCode: null,
      });
    } finally {
      await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'IDR' } });
    }
  });

  it('reports the unpaid part of an installment invoice and the actual cash collected', async () => {
    const invoice = await createInvoice('PARTIAL', 'partial', 1_000_000, 9, 400_000);
    await createInvoice('DRAFT', 'draft', 2_000_000, 9);
    const summary = await receivables.getSummary(businessId);
    const dashboard = await reports.getDashboard(businessId);
    const aging = await reports.getAgingReport(businessId);
    const { buckets } = await receivables.getAging(businessId);
    const chart = await reports.getChartData(businessId, 1);
    const balance = await reports.getBalanceSheet(businessId);
    expect(dashboard.revenue.outstanding).toBe(600_000);
    expect(summary).toMatchObject({
      totalOutstanding: 600_000, totalOverdue: 600_000, totalCurrent: 0, invoiceCount: 1, customerCount: 1,
      topDebtors: [{ customerId, customerName: 'Pelanggan', invoiceCount: 1, remainingAmount: 600_000, oldestDueDate: invoice.dueDate }],
    });
    expect(aging.summary.days1_30).toBe(600_000);
    expect(aging.aging.days1_30).toEqual([expect.objectContaining({ id: invoice.id, total: 1_000_000, remaining: 600_000 })]);
    expect(buckets[1]).toMatchObject({ count: 1, totalAmount: 600_000, invoiceIds: [invoice.id] });
    expect(chart.topDebtors).toEqual([{ id: customerId, name: 'Pelanggan', total: 600_000 }]);
    expect(balance.assets).toMatchObject({ cash: 400_000, receivables: 600_000 });

    await db.invoice.update({ where: { id: invoice.id }, data: {
      status: 'paid', payments: { create: { amount: 600_000, date: new Date(), currencyCode: 'IDR', method: 'transfer' } },
    } });
    expect((await reports.getBalanceSheet(businessId)).assets).toMatchObject({ cash: 1_000_000, receivables: 0 });
    expect((await receivables.getSummary(businessId)).invoiceCount).toBe(0);
  });

  it('keeps invoices due today current and excludes legacy fully covered balances even with an open status', async () => {
    await createInvoice('DUE-TODAY', 'sent', 80_000, 0);
    await createInvoice('COVERED', 'partial', 100_000, 20, 120_000);
    const summary = await receivables.getSummary(businessId);
    expect(summary).toMatchObject({ totalCurrent: 80_000, totalOverdue: 0, totalOutstanding: 80_000, invoiceCount: 1, overdueCount: 0 });
    expect((await reports.getDashboard(businessId)).invoices.overdue).toBe(0);
    expect((await reports.getAgingReport(businessId)).summary.current).toBe(80_000);
    expect((await receivables.getAging(businessId)).buckets.every(bucket => bucket.count === 0)).toBe(true);
  });

  it('drills down all five aging groups on the Jakarta date and keeps the original four-bucket response', async () => {
    // At 17:00 UTC, Jakarta has just moved to 5 December.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-04T17:00:00.000Z'));
    try {
      for (const days of [-1, 0, 1, 6, 7, 14, 15, 30, 31]) {
        await createInvoice('AGE-' + days, 'sent', 1000, days);
      }
      const part = await createInvoice('AGE-1-B', 'partial', 1000, 1, 200);
      await db.creditNote.create({ data: {
        invoiceId: part.id, businessId, customerId, status: 'applied', appliedAmount: 150, total: 150,
        issueDate: new Date(), creditNoteNumber: 'AGING-CREDIT',
      } });
      await createInvoice('DRAFT-IGNORED', 'draft', 1000, 10);
      await createInvoice('PAID-IGNORED', 'paid', 1000, 10);
      await createInvoice('COVERED-IGNORED', 'partial', 1000, 10, 1000);
      const detailed = await receivables.getAging(businessId, 'IDR', true);
      const groups = detailed.groups!;
      expect(groups.map(group => [group.key, group.count, group.totalAmount, group.invoices.map(row => row.invoiceNumber)])).toEqual([
        ['current', 2, 2000, ['AGE-0', 'AGE--1']], ['days1_6', 3, 2650, ['AGE-6', 'AGE-1', 'AGE-1-B']],
        ['days7_14', 2, 2000, ['AGE-14', 'AGE-7']], ['days15_30', 2, 2000, ['AGE-30', 'AGE-15']],
        ['days31_plus', 1, 1000, ['AGE-31']],
      ]);
      for (const group of groups) {
        expect(group.count).toBe(group.invoices.length);
        expect(BigInt(group.totalAmount)).toBe(group.invoices.reduce((sum, row) => sum + BigInt(row.remaining), 0n));
      }
      expect(groups[1].invoices[2]).toEqual({
        id: part.id, invoiceNumber: 'AGE-1-B', customerName: 'Pelanggan', dueDate: new Date('2026-12-04'),
        daysOverdue: 1, remaining: 650,
      });
      const original = await receivables.getAging(businessId, 'IDR');
      expect(original).not.toHaveProperty('groups');
      expect(detailed.buckets).toEqual(original.buckets);
      expect(original.buckets.map(b => b.label)).toEqual(['< 7 days', '7-14 days', '15-30 days', '> 30 days']);
      expect(original.buckets.map(b => b.invoiceIds)).toEqual(groups.slice(1).map(g => g.invoices.map(row => row.id)));
      expect(groups.reduce((sum, group) => sum + BigInt(group.totalAmount), 0n)).toBe(BigInt((await receivables.getSummary(businessId)).totalOutstanding));
      clock.mockReturnValue(Date.parse('2026-12-04T16:59:59.999Z'));
      const beforeMidnight = await receivables.getAging(businessId, 'IDR', true);
      expect(beforeMidnight.groups![0].invoices).toContainEqual(expect.objectContaining({ id: part.id, daysOverdue: 0 }));
    } finally {
      clock.mockRestore();
    }
  });

  it('returns exact minor units when a group or an individual legacy balance exceeds safe JSON precision', async () => {
    await createInvoice('LARGE', 'sent', Number.MAX_SAFE_INTEGER, 3);
    await createInvoice('PLUS-TWO', 'sent', 2, 2);
    const other = await db.customer.create({ data: { businessId, name: 'Large legacy balance' } });
    const historical = await createInvoice('LEGACY-LARGE', 'sent', 0, 20, undefined, { businessId, customerId: other.id });
    await db.invoice.update({ where: { id: historical.id }, data: { total: 9007199254740995n } });
    const { groups, buckets } = await receivables.getAging(businessId, undefined, true);
    expect(groups![1].totalAmount).toBe('9007199254740993');
    expect(groups![1].invoices.map(row => row.remaining)).toEqual([Number.MAX_SAFE_INTEGER, 2]);
    expect(groups![3]).toMatchObject({
      totalAmount: '9007199254740995', invoices: [{ remaining: '9007199254740995' }],
    });
    expect(typeof buckets[0].totalAmount).toBe('number');
    expect((await receivables.getSummary(businessId)).topDebtors).toMatchObject([
      { customerId: other.id, remainingAmountExact: '9007199254740995' }, { customerId, remainingAmountExact: '9007199254740993' },
    ]);
  });

  it('keeps foreign currency, noncash credits and unsupported paid flags out of rupiah receipts', async () => {
    const invoice = await createInvoice('LOCAL', 'partial', 1_000_000, 10, 400_000);
    const usd = await createInvoice('DOLLARS', 'partial', 9_900, 12);
    await db.invoice.update({ where: { id: usd.id }, data: {
      currencyCode: 'USD', currencyMinorUnit: 2,
      payments: { create: { currencyCode: 'USD', date: new Date(), amount: 2_500, method: 'transfer' } },
    } });
    const legacy = await createInvoice('LEGACY', 'paid', 150_000, 12);
    await db.creditNote.create({ data: {
      invoiceId: invoice.id, businessId, customerId, status: 'applied', appliedAmount: 200_000,
      total: 200_000, issueDate: new Date(), creditNoteNumber: 'CREDIT',
    } });
    const summary = await receivables.getSummary(businessId);
    expect(summary).toMatchObject({ currencyCode: 'IDR', currencyMinorUnit: 0, totalOutstanding: 400_000,
      reconciliation: [{ id: legacy.id, remaining: 150_000 }] });
    expect((await reports.getDashboard(businessId)).revenue).toMatchObject({ total: 400_000, outstanding: 400_000 });
    const recent = await reports.getRecentInvoices(businessId);
    expect(recent.map(row => row.id).sort()).toEqual([invoice.id, legacy.id].sort());
    expect(await reports.getRecentInvoices(businessId, 1, 'USD')).toMatchObject([
      { id: usd.id, total: 9_900, currencyCode: 'USD', currencyMinorUnit: 2 },
    ]);
    expect((await reports.getCashFlowStatement(businessId)).netCashFlow).toBe(400_000);
    expect((await reports.getBalanceSheet(businessId)).assets).toMatchObject({ cash: 400_000, receivables: 400_000 });
    expect(await receivables.getSummary(businessId, 'USD')).toMatchObject({
      currencyCode: 'USD', currencyMinorUnit: 2, availableCurrencies: ['IDR', 'USD'],
      totalOutstanding: 7_400, reconciliation: [],
    });
    const dollarGroups = (await receivables.getAging(businessId, 'USD', true)).groups!;
    expect(dollarGroups.flatMap(group => group.invoices.map(row => row.id))).toEqual([usd.id]);
    expect(dollarGroups[2]).toMatchObject({ count: 1, totalAmount: 7400 });
    expect(dollarGroups.filter(group => group !== dollarGroups[2]).every(group => group.count === 0 && group.totalAmount === 0)).toBe(true);
    expect((await reports.getDashboard(businessId, 'USD')).revenue).toMatchObject({ total: 2_500, outstanding: 7_400 });
    expect(await reports.getGeneralLedger(businessId)).toMatchObject({ undatedCredits: { count: 1, total: 200_000 } });
    expect(await reports.getBalanceSheet(businessId, 'USD')).toMatchObject({
      currencyMinorUnit: 2, assets: { cash: 2_500, receivables: 7_400 },
    });
    await expect(receivables.getSummary(businessId, 'ZZZ')).rejects.toThrow('Mata uang');
  });

  it('posts installments and rounded tax in their receipt periods, including the last calendar day', async () => {
    const invoice = await createInvoice('CROSS-PERIOD', 'paid', 1_000_000, 0);
    const january = { from: '2025-01-01', to: '2025-01-31' };
    const february = { from: '2025-02-01', to: '2025-02-28' };
    const first = new Date('2025-01-31T16:59:59.999Z'), second = new Date('2025-01-31T17:00:00Z');
    await db.invoice.update({ where: { id: invoice.id }, data: {
      issueDate: new Date('2025-01-01'), taxAmount: 100_003,
      payments: { create: [
        { currencyCode: 'IDR', date: first, amount: 400_000, method: 'transfer' },
        { currencyCode: 'IDR', date: second, amount: 610_000, method: 'transfer' },
      ] },
    } });
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({
      revenue: 359_999, taxCollected: 40_001, invoiceCount: 1,
    });
    expect(await reports.getProfitLoss(businessId, february)).toMatchObject({
      revenue: 539_998, taxCollected: 60_002, invoiceCount: 1,
    });
    expect(await reports.getCashFlowStatement(businessId, january)).toMatchObject({ netCashFlow: 400_000 });
    expect(await reports.getCashFlowStatement(businessId, february)).toMatchObject({ netCashFlow: 610_000 });
    expect(await reports.getRevenueReport(businessId, { startDate: january.from, endDate: january.to })).toMatchObject({
      summary: { total: 400_000, count: 1 }, invoices: [{ id: invoice.id, invoiceTotal: 1_000_000, total: 400_000, paidAt: first }],
    });
    expect((await reports.getGeneralLedger(businessId, january)).entries).toEqual([
      expect.objectContaining({ type: 'PAYMENT', credit: 400_000 }), expect.objectContaining({ type: 'INVOICE', debit: 1_000_000 }),
    ]);
  });

  it('uses midnight WIB for dashboard, charts, calendar filters and cash movements across New Year', async () => {
    const lastDecember = new Date('2025-12-31T16:59:59.999Z');
    const firstJanuary = new Date('2025-12-31T17:00:00Z');
    const recordedAt = new Date('2025-12-31T22:42:15Z');
    const invoice = await createInvoice('WIB-DEC', 'partial', 1_000_000, 0);
    await db.invoice.update({ where: { id: invoice.id }, data: {
      issueDate: lastDecember,
      payments: { create: [
        { currencyCode: 'IDR', date: lastDecember, amount: 150_000, method: 'transfer' },
        { currencyCode: 'IDR', date: firstJanuary, amount: 400_000, method: 'qris' },
        { currencyCode: 'IDR', date: new Date('2026-01-01'), amount: 100_000, method: 'transfer' },
      ] },
    } });
    const januaryInvoice = await createInvoice('WIB-JAN', 'sent', 100_000, 0);
    await db.invoice.update({ where: { id: januaryInvoice.id }, data: { issueDate: new Date('2026-01-01') } });
    await db.expense.createMany({ data: [
      { businessId, date: lastDecember, amount: 50_000, categoryType: 'other', description: '31 Desember' },
      { businessId, date: recordedAt, amount: 60_000, categoryType: 'other', description: '1 Januari' },
    ] });
    await db.creditNote.create({ data: {
      businessId, customerId, invoiceId: invoice.id, creditNoteNumber: 'WIB-CN', status: 'cancelled',
      issueDate: lastDecember, appliedAmount: 5_000, total: 5_000, appliedAt: lastDecember, cancelledAt: firstJanuary,
    } });
    const now = jest.spyOn(Date, 'now').mockReturnValue(recordedAt.getTime());
    try {
      expect((await reports.getDashboard(businessId)).revenue).toMatchObject({ total: 650_000, thisMonth: 500_000 });
      expect((await reports.getChartData(businessId, 2)).monthlyRevenue).toEqual([
        { month: 'Des 2025', revenue: 150_000, invoiceCount: 1, paidCount: 0 },
        { month: 'Jan 2026', revenue: 500_000, invoiceCount: 1, paidCount: 0 },
      ]);
    } finally { now.mockRestore(); }

    const januaryDay = { from: '2026-01-01', to: '2026-01-01' };
    expect((await reports.getProfitLoss(businessId, januaryDay))).toMatchObject({ revenue: 500_000, totalExpenses: 60_000 });
    const ledger = await reports.getGeneralLedger(businessId, januaryDay);
    expect(ledger.entries.map(row => row.type).sort()).toEqual(['CREDIT_REVERSAL', 'EXPENSE', 'INVOICE', 'PAYMENT', 'PAYMENT']);
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      netCashFlow: 540_000, monthlyBreakdown: [
        { month: '2025-12', inflow: 150_000, outflow: 50_000 },
        { month: '2026-01', inflow: 500_000, outflow: 60_000 },
      ],
    });
    expect((await reports.exportInvoicesCSV(businessId, { startDate: januaryDay.from, endDate: januaryDay.to })).csv)
      .toContain('"WIB-JAN","Pelanggan","2026-01-01"');
    const receipts = (startDate?: string, endDate?: string) => reports.getRevenueReport(businessId, { startDate, endDate });
    expect((await receipts(firstJanuary.toISOString(), firstJanuary.toISOString())).summary.total).toBe(400_000);
    expect((await receipts(undefined, '2025-12-31')).summary.total).toBe(150_000);
    expect((await receipts('2026-01-01')).summary.total).toBe(500_000);
    await expect(receipts('2026-01-02', '2026-01-01')).rejects.toThrow('Rentang');
  });

  it('includes applied and reversed credits on their recorded dates without moving cash', async () => {
    const invoice = await createInvoice('REVERSAL', 'sent', 500_000, 0);
    await db.creditNote.create({ data: {
      invoiceId: invoice.id, businessId, customerId, status: 'cancelled', appliedAmount: 145_000,
      total: 145_000, issueDate: new Date('2025-04-01'), creditNoteNumber: 'REVERSED-CN',
      appliedAt: new Date('2025-04-26'), cancelledAt: new Date('2025-05-01'),
    } });
    expect((await reports.getGeneralLedger(businessId, { from: '2025-04-01', to: '2025-04-30' })).entries)
      .toEqual([expect.objectContaining({ type: 'CREDIT_NOTE', credit: 145_000 })]);
    expect((await reports.getGeneralLedger(businessId, { from: '2025-05-01', to: '2025-05-31' })).entries)
      .toEqual([expect.objectContaining({ type: 'CREDIT_REVERSAL', debit: 145_000 })]);
    expect((await reports.getCashFlowStatement(businessId)).netCashFlow).toBe(0);
    expect((await receivables.getSummary(businessId)).totalOutstanding).toBe(500_000);
  });

  it('keeps legacy paid invoices in review until the owner reopens them and audits a retry only once', async () => {
    const legacy = await createInvoice('REVIEW', 'paid', 100_000, 30, 40_000);
    const owner = await db.business.findUniqueOrThrow({ where: { id: businessId }, select: { userId: true } });
    expect(await receivables.getSummary(businessId)).toMatchObject({
      totalOutstanding: 0, reconciliation: [{ id: legacy.id, totalPaid: 40_000, remaining: 60_000 }],
    });
    await expect(receivables.reopen(businessId, 'different-owner', legacy.id)).rejects.toThrow('tidak ditemukan');
    await expect(receivables.reopen('different-business', owner.userId, legacy.id)).rejects.toThrow('tidak ditemukan');
    await receivables.reopen(businessId, owner.userId, legacy.id);
    await receivables.reopen(businessId, owner.userId, legacy.id);
    expect(await receivables.getSummary(businessId)).toMatchObject({ totalOutstanding: 60_000, reconciliation: [] });
    expect((await reports.getBalanceSheet(businessId)).assets).toMatchObject({ cash: 40_000, receivables: 60_000 });
    expect(await db.payment.count({ where: { invoiceId: legacy.id } })).toBe(1);
    expect(await db.auditLog.findMany({ where: { resourceId: legacy.id, userId: owner.userId } }))
      .toEqual([expect.objectContaining({ action: 'STATUS_CHANGE' })]);
    const covered = await createInvoice('COVERED-REVIEW', 'paid', 100_000, 0, 100_000);
    await expect(receivables.reopen(businessId, owner.userId, covered.id)).rejects.toThrow('tertutup');
  });

  it('ranks each customer by open balance and scopes report data to the active business', async () => {
    const otherCustomer = await db.customer.create({ data: { businessId, name: 'Pembeli B' } });
    const otherBusiness = await db.business.create({ data: {
      name: 'Usaha Kedua', user: { create: { email: 'other-reports@example.test', passwordHash: 'fixture' } },
    } });
    const outsider = await db.customer.create({ data: { businessId: otherBusiness.id, name: 'Pembeli C' } });
    const oldest = await createInvoice('INSTALLMENT', 'partial', 500_000, 31, 475_000);
    await createInvoice('ADDITIONAL', 'sent', 50_000, 0);
    await createInvoice('UNPAID', 'sent', 100_000, -2, undefined, { businessId, customerId: otherCustomer.id });
    await createInvoice('OTHER', 'partial', 800_000, 1, 100_000, { businessId: otherBusiness.id, customerId: outsider.id });
    const summary = await receivables.getSummary(businessId);
    expect(summary).toMatchObject({
      totalOutstanding: 175_000, totalOverdue: 25_000, totalCurrent: 150_000, invoiceCount: 3, customerCount: 2,
      topDebtors: [
        { customerId: otherCustomer.id, remainingAmount: 100_000, invoiceCount: 1 },
        { customerId, remainingAmount: 75_000, invoiceCount: 2, oldestDueDate: oldest.dueDate },
      ],
    });
    const detail = (await receivables.getAging(businessId, 'IDR', true)).groups!;
    expect(detail.flatMap(group => group.invoices.map(row => row.invoiceNumber)).sort()).toEqual(['ADDITIONAL', 'INSTALLMENT', 'UNPAID']);
    const balance = await reports.getBalanceSheet(businessId);
    expect(balance.assets).toMatchObject({ cash: 475_000, receivables: 175_000 });
  });
});
