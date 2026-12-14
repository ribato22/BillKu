import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CurrentUserData } from '../auth/decorators';
import { balanceProofNumber } from '../payments/customer-balance-proof';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { MonthlyCloseService } from './monthly-close.service';
import { ReportsService } from './reports.service';

describe('customer credit across accounting reports', () => {
  let directory: string, db: PrismaService, reports: ReportsService;
  let businessId: string, customerId: string, actor: CurrentUserData;
  const january = { from: '2025-01-01', to: '2025-01-31' };
  const february = { from: '2025-02-01', to: '2025-02-28' };
  const received = new Date('2025-01-31T16:59:59.999Z');
  const used = new Date('2025-01-31T17:00:00Z');
  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-credit-reports-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    reports = new ReportsService(db, new ReceivablesService(db));
  }, 30000);
  beforeEach(async () => {
    const email = randomUUID() + '@example.test';
    const business = await db.business.create({ data: { name: 'Sample', user: { create: { email, passwordHash: 'test' } } } });
    businessId = business.id;
    customerId = (await db.customer.create({ data: { businessId, name: 'Customer' } })).id;
    actor = { businessId, userId: business.userId, email };
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function invoice(invoiceNumber: string, total: number, paid: number, currencyCode = 'IDR', currencyMinorUnit = 0, taxAmount = 0) {
    return db.invoice.create({ data: {
      businessId, customerId, invoiceNumber, publicId: randomUUID(), total, taxAmount, currencyCode, currencyMinorUnit,
      status: 'paid', issueDate: received, dueDate: received, subtotal: total - taxAmount,
      payments: { create: { currencyCode, amount: paid, method: 'other', date: invoiceNumber === 'SOURCE' ? received : used } },
    }, include: { payments: true } });
  }
  function use(sourceInvoiceId: string, amount: number, targetPaymentId?: string, currencyCode = 'IDR') {
    return db.customerBalanceUse.create({ data: {
      sourceInvoiceId, targetPaymentId, businessId, requestId: randomUUID(), payloadHash: 'fixture',
      kind: targetPaymentId ? 'apply' : 'refund', method: targetPaymentId ? null : 'transfer', currencyCode, amount,
      date: used, reason: 'Sample', actorName: actor.email,
    } });
  }

  it('takes one real excess payment through monthly cash, profit, liability and the receipt snapshot', async () => {
    const row = await db.invoice.create({ data: { businessId, customerId, invoiceNumber: 'MANUAL', publicId: randomUUID(), currencyMinorUnit: 0,
      status: 'sent', issueDate: received, dueDate: received, subtotal: 1000000, total: 1000000, currencyCode: 'IDR' } });
    const service = new PaymentsService(db);
    const receipt = await service.create(businessId, row.id, { date: received.toISOString(), amount: 1400000, method: 'transfer',
      saveExcess: true, expectedRemaining: 1000000, idempotencyKey: randomUUID() }, actor.userId);
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: 1400000 }, liabilities: { customerBalances: 400000 }, equity: 1000000,
    });
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({ revenue: 1000000 });
    expect(await reports.getCashFlowStatement(businessId, january)).toMatchObject({ netCashFlow: 1400000 });
    await use(row.id, 200000);
    expect(await service.findPublicReceipt(receipt.receiptPublicId)).toMatchObject({ excessAmount: 400000 });
    expect(await service.getSummary(businessId, row.id)).toMatchObject({ overpaid: 200000 });
  });

  it('books excess as a liability, recognizes a later application without cash and records only an actual refund as an outflow', async () => {
    const source = await invoice('SOURCE', 1000000, 1400000, 'IDR', 0, 100000);
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: 1400000 }, liabilities: { taxCollected: 100000, customerBalances: 400000, total: 500000 }, equity: 900000,
    });
    const target = await invoice('TARGET', 250000, 250000, 'IDR', 0, 25000);
    const applied = await use(source.id, 250000, target.payments[0].id);
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: 1400000 }, liabilities: { taxCollected: 125000, customerBalances: 150000 }, equity: 1125000,
    });
    const refund = await use(source.id, 150000);
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: 1250000 }, liabilities: { customerBalances: 0, total: 125000 }, equity: 1125000, customerRefunds: 150000,
    });
    expect(await reports.getCashFlowStatement(businessId, january)).toMatchObject({ netCashFlow: 1400000 });
    expect(await reports.getCashFlowStatement(businessId, february)).toMatchObject({
      netCashFlow: -150000, operatingActivities: {
        inflows: { total: 0, transactionCount: 0 }, outflows: { total: 150000, customerRefunds: 150000, transactionCount: 1 },
      },
    });
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({ revenue: 900000, taxCollected: 100000 });
    expect(await reports.getProfitLoss(businessId, february)).toMatchObject({ revenue: 225000, taxCollected: 25000 });
    expect(await reports.getRevenueReport(businessId, { startDate: february.from, endDate: february.to })).toMatchObject({
      invoices: [{ invoiceNumber: 'SOURCE', total: -150000, customerRefunds: 150000, paidAt: used }], summary: { count: 1, total: -150000 },
    });
    const now = jest.spyOn(Date, 'now').mockReturnValue(used.getTime());
    try {
      expect((await reports.getDashboard(businessId)).revenue).toMatchObject({ total: 1250000, thisMonth: -150000 });
      expect((await reports.getChartData(businessId, 2)).monthlyRevenue).toMatchObject([{ revenue: 1400000 }, { revenue: -150000 }]);
    } finally { now.mockRestore(); }

    const ledger = await reports.getGeneralLedger(businessId, february);
    expect(ledger.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'CUSTOMER_BALANCE_REFUND', reference: balanceProofNumber(refund.id), debit: 150000 }),
      expect.objectContaining({ type: 'CUSTOMER_BALANCE_APPLIED', reference: balanceProofNumber(applied.id), debit: 250000, credit: 250000 }),
    ]));
    expect(ledger.summary).toMatchObject({ transactionCount: 2, balance: -150000 });
    expect((await reports.getGeneralLedger(businessId)).summary.balance).toBe(0);
    const close = new MonthlyCloseService(db, reports);
    const month = '2025-02';
    const preview = await close.preview(actor, month);
    const archived = await close.save(actor, { month, action: 'close', requestId: randomUUID(), acknowledgeWarnings: true,
      expectedVersion: preview.version });
    expect((await close.archive(actor, archived.id)).reports[0]).toMatchObject({
      ledger: { entries: ledger.entries, summary: ledger.summary }, cashFlow: { netCashFlow: -150000 }, profitLoss: { revenue: 225000 },
    });
  });

  it('scales a historical payment, refund and application in the original invoice precision before summing', async () => {
    const source = await invoice('SOURCE', 10, 18, 'USD', 0);
    const target = await invoice('TARGET', 300, 300, 'USD', 2);
    await use(source.id, 3, target.payments[0].id, 'USD');
    await use(source.id, 2, undefined, 'USD');
    expect(await reports.getBalanceSheet(businessId, 'USD')).toMatchObject({
      assets: { cash: 1600 }, customerRefunds: 200, liabilities: { customerBalances: 300 }, equity: 1300,
    });
    expect((await reports.getProfitLoss(businessId, { currencyCode: 'USD' })).revenue).toBe(1300);
    expect((await reports.getRevenueReport(businessId, { currencyCode: 'USD' })).summary.total).toBe(1600);
    expect((await reports.getCashFlowStatement(businessId, { ...february, currencyCode: 'USD' })).netCashFlow).toBe(-200);
    expect((await reports.getGeneralLedger(businessId, { ...february, currencyCode: 'USD' })).summary.balance).toBe(-200);
    expect(await reports.getBalanceSheet(businessId, 'IDR')).toMatchObject({
      assets: { cash: 0 }, liabilities: { customerBalances: 0 }, equity: 0,
    });
  });

  it('keeps the portion covered by an applied credit out of taxable receipts and profit when a late payment creates an excess', async () => {
    const source = await invoice('SOURCE', 1000, 1000, 'IDR', 0, 100);
    await db.creditNote.create({ data: {
      invoiceId: source.id, businessId, customerId, issueDate: received, appliedAt: received, creditNoteNumber: 'CREDIT',
      currencyCode: 'IDR', total: 300, appliedAmount: 300, status: 'applied',
    } });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: 1000 }, liabilities: { customerBalances: 300, taxCollected: 70 }, equity: 630,
    });
    expect(await reports.getProfitLoss(businessId, january)).toMatchObject({ revenue: 630, taxCollected: 70 });
  });
});
