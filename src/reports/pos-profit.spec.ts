import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { PosService } from '../pos/pos.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { ReportsService } from './reports.service';

describe('POS receipts in financial reports', () => {
  let directory: string, db: PrismaService, reports: ReportsService, pos: PosService;
  let businessId: string, sessionId: string;
  const shop = () => db.business.create({ data: {
    name: 'Kedai', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } },
  } });
  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-pos-reports-'));
    const datasourceUrl = 'file:' + join(directory, 'reports.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    reports = new ReportsService(db, new ReceivablesService(db));
    pos = new PosService(db);
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  beforeEach(async () => {
    const owner = await shop();
    businessId = owner.id;
    sessionId = (await pos.openSession(businessId, { cashierId: owner.userId, cashierName: 'Pemilik' })).id;
  });

  it('counts the sale once after a retry, excludes change and keeps frozen cost after repricing', async () => {
    const product = await db.product.create({ data: { businessId, name: 'Kopi', trackStock: true, currentStock: 4,
      unitCost: 30000, unitCostCurrencyCode: 'IDR', stockValue: '120000' } });
    const input = { requestId: randomUUID(), paymentMethod: 'cash', cashReceived: 150000,
      items: [{ productId: product.id, productName: product.name, unitPrice: 50000, qty: 2 }] };
    const sold = await pos.createTransaction(businessId, sessionId, input);
    expect(await pos.createTransaction(businessId, sessionId, input)).toEqual(sold);
    await db.product.update({ where: { id: product.id }, data: { unitCost: 5000 } });
    expect(await reports.getDashboard(businessId)).toMatchObject({ invoices: { total: 0 }, posCount: 1,
      revenue: { total: 100000, thisMonth: 100000, posTotal: 100000, posThisMonth: 100000, outstanding: 0 } });
    expect((await reports.getChartData(businessId, 1)).monthlyRevenue).toMatchObject([
      { revenue: 100000, invoiceCount: 0, paidCount: 0 },
    ]);
    expect(await reports.getRevenueReport(businessId)).toMatchObject({
      summary: { total: 100000, posTotal: 100000, posCount: 1, count: 0 }, invoices: [],
      posSales: [{ id: sold.id, receiptNumber: sold.receiptNumber, paymentMethod: 'cash', total: 100000 }],
    });
    expect(await reports.getGeneralLedger(businessId)).toMatchObject({ entries: [
      { type: 'POS_SALE', credit: 100000, debit: 0, reference: sold.receiptNumber },
    ], summary: { balance: 100000, transactionCount: 1 } });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({ netCashFlow: 100000,
      operatingActivities: { inflows: { total: 100000, byMethod: { cash: 100000 }, transactionCount: 1 } } });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ revenue: 100000, posRevenue: 100000, posCount: 1,
      costOfGoodsSold: 60000, posCostOfGoodsSold: 60000, grossProfit: 40000, grossMarginPercent: 40,
      netProfit: 40000, netMarginPercent: 40, invoiceCount: 0, missingCostCount: 0, missingPosCount: 0 });
    expect(await reports.exportInvoicesCSV(businessId)).toMatchObject({ count: 0 });
  });

  it('scopes WIB midnight, tax, precision and session ownership without guessing legacy currency', async () => {
    const other = await shop();
    const boundary = new Date('2025-12-31T17:00:00.000Z');
    const day = { from: '2026-01-01', to: '2026-01-01' };
    const sale = { businessId, sessionId, paymentMethod: 'debit_card' as const, createdAt: boundary,
      currencyCode: 'USD', currencyMinorUnit: 3, subtotal: 12000, taxAmount: 1200, total: 13200 };
    await db.pOSTransaction.createMany({ data: [
      { ...sale, receiptNumber: 'OLD', currencyCode: null, currencyMinorUnit: null },
      { ...sale, receiptNumber: 'OTHER', businessId: other.id },
      { ...sale, receiptNumber: 'YESTERDAY', createdAt: new Date(boundary.getTime() - 1) },
      { ...sale, receiptNumber: 'IDR', currencyCode: 'IDR', currencyMinorUnit: 0 },
    ] });
    await db.pOSTransaction.create({ data: { ...sale, receiptNumber: 'TODAY', currencyMinorUnit: 2, items: { create: [
      { productName: 'Kopi', qty: 2, unitPrice: 6000, amount: 12000, costAmount: '7001' },
    ] } } });
    const options = { ...day, currencyCode: 'USD' };
    expect(await reports.getProfitLoss(businessId, options)).toMatchObject({ currencyMinorUnit: 3,
      revenue: 120000, posTaxCollected: 12000, taxCollected: 12000, posCostOfGoodsSold: 70010,
      grossProfit: 49990, posCount: 1, legacyPosCount: 1 });
    expect(await reports.getCashFlowStatement(businessId, options)).toMatchObject({
      netCashFlow: 132000, monthlyBreakdown: [{ month: '2026-01', inflow: 132000 }],
      operatingActivities: { inflows: { byMethod: { debit_card: 132000 } } },
    });
    expect((await reports.getGeneralLedger(businessId, options)).entries).toMatchObject([{ reference: 'TODAY', credit: 132000 }]);
    expect(await reports.getRevenueReport(businessId, { currencyCode: 'USD', startDate: day.from, endDate: day.to }))
      .toMatchObject({ summary: { total: 132000 }, posSales: [{ receiptNumber: 'TODAY' }] });
    expect(await reports.getDashboard(businessId, 'USD')).toMatchObject({ posCount: 2, legacyPosCount: 1, revenue: { total: 145200 } });
    expect((await reports.getDashboard(other.id, 'USD')).revenue.total).toBe(0);
  });

  it('expenses free goods once and separates unknown line costs from known zero and invoice costs', async () => {
    const item = { productName: 'Hadiah', qty: 1, unitPrice: 100, amount: 100 };
    await db.pOSTransaction.create({ data: { businessId, sessionId, receiptNumber: 'FREE',
      currencyCode: 'IDR', currencyMinorUnit: 0, subtotal: 400, discount: 400, total: 0,
      items: { create: ['67', '0', null, null].map(costAmount => ({ ...item, costAmount })) },
    } });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      posCount: 1, posRevenue: 0, freeGoodsCost: 67, posCostOfGoodsSold: 67, costOfGoodsSold: 67, grossProfit: -67,
      netProfit: -67, missingCostCount: 2, missingInvoiceCount: 0, missingPosCount: 1,
    });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({ netCashFlow: 0,
      operatingActivities: { inflows: { transactionCount: 0, byMethod: {} } } });
  });

  it('combines a taxed sale and an installment while keeping receivables and cost warnings distinct', async () => {
    const customer = await db.customer.create({ data: { businessId, name: 'Pelanggan' } });
    const date = new Date();
    await db.invoice.create({ data: {
      businessId, customerId: customer.id, invoiceNumber: 'INV-1', publicId: randomUUID(), status: 'partial',
      currencyCode: 'IDR', currencyMinorUnit: 0, issueDate: date, dueDate: date, total: 90000,
      items: { create: { description: 'Jasa', unitPrice: 90000, total: 90000 } },
      payments: { create: { amount: 30000, date, currencyCode: 'IDR', method: 'cash' } },
    } });
    await pos.createTransaction(businessId, sessionId, { requestId: randomUUID(), paymentMethod: 'cash',
      taxPercent: 10, discount: 5000, items: [{ productName: 'Kue', unitPrice: 15000 }] });
    expect(await reports.getDashboard(businessId)).toMatchObject({ invoices: { total: 1, partial: 1 },
      revenue: { total: 41000, posTotal: 11000, outstanding: 60000 } });
    expect(await reports.getRevenueReport(businessId)).toMatchObject({ invoices: [{ total: 30000 }],
      summary: { total: 41000, count: 1, posCount: 1, posTotal: 11000 } });
    expect(await reports.getCashFlowStatement(businessId)).toMatchObject({
      operatingActivities: { inflows: { byMethod: { cash: 41000 }, transactionCount: 2 } } });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ revenue: 40000, taxCollected: 1000,
      posRevenue: 10000, invoiceCount: 1, missingCostCount: 2, missingInvoiceCount: 1, missingPosCount: 1 });
    expect(await reports.exportInvoicesCSV(businessId)).toMatchObject({ count: 1 });
  });
});
