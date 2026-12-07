import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ExpensesService } from './expenses.service';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from '../reports/reports.service';
import { ReceivablesService } from '../receivables/receivables.service';

describe('expense currency and reporting periods', () => {
  let directory: string, businessId: string, otherBusinessId: string;
  let db: PrismaService, expenses: ExpensesService, reports: ReportsService;
  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-expense-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'USD', name: 'Dolar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
    ] });
    const business = (email: string) => db.business.create({ data: {
      name: 'Biaya uji', defaultCurrency: { connect: { code: 'USD' } }, user: { create: { email, passwordHash: 'test' } },
    } });
    businessId = (await business('one@example.test')).id;
    otherBusinessId = (await business('two@example.test')).id;
    expenses = new ExpensesService(db);
    reports = new ReportsService(db, new ReceivablesService(db));
  }, 30000);
  beforeEach(async () => { await db.expense.deleteMany(); });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('reconciles IDR and USD independently, preserves legacy IDR creates, and includes a full WIB day', async () => {
    const input = { categoryType: 'material', description: 'Kertas', amount: 150000, date: '2026-01-01' };
    const old = await expenses.create(businessId, input);
    expect(old.currencyCode).toBe('IDR');
    await expenses.create(businessId, { ...input, currencyCode: 'usd', amount: 1250, date: '2025-12-31T17:00:00Z' });
    await expenses.create(businessId, { ...input, currencyCode: 'USD', categoryType: 'other', amount: 25, date: '2026-01-01T16:59:59.999Z' });
    await expenses.create(businessId, { ...input, currencyCode: 'USD', amount: 10000, date: '2026-01-01T17:00:00Z' });
    await expenses.create(otherBusinessId, { ...input, currencyCode: 'USD', amount: 20000 });
    const day = '2026-01-01';
    const summary = await expenses.getSummary(businessId, day, day);
    expect(summary).toMatchObject({ currencyCode: 'USD', currencyMinorUnit: 2, grandTotal: 1275, transactionCount: 2 });
    expect(summary.categories).toEqual(expect.arrayContaining([
      { category: 'material', total: 1250, count: 1 }, { category: 'other', total: 25, count: 1 },
    ]));
    expect(await reports.getProfitLoss(businessId, { from: day, to: day, currencyCode: 'USD' })).toMatchObject({ totalExpenses: 1275 });
    expect(await expenses.getSummary(businessId, day, day, 'IDR')).toMatchObject({ grandTotal: 150000, transactionCount: 1 });
    expect(await reports.getProfitLoss(businessId, { from: day, to: day, currencyCode: 'IDR' })).toMatchObject({ totalExpenses: 150000 });
    expect(await expenses.getSummary(businessId, day, day, 'USD', 'material')).toMatchObject({ grandTotal: 1250, transactionCount: 1 });
    const listed = await expenses.findAll(businessId, { currencyCode: 'USD', categoryType: 'material', from: day, to: day });
    expect(listed.data.map(e => e.amount)).toEqual([1250n]);
    expect((await expenses.findAll(businessId)).pagination.total).toBe(4);
    await expect(expenses.create(businessId, { ...input, currencyCode: 'ZZZ' })).rejects.toThrow('Mata uang');
    await expect(expenses.getSummary(businessId, day, '2025-12-31', 'USD')).rejects.toThrow('Rentang');
  });

  it('counts the entire selection and returns stable, distinct pages when dates tie', async () => {
    await db.expense.createMany({ data: Array.from({ length: 52 }, (_, index) => ({
      id: 'usd-' + String(index).padStart(2, '0'), businessId, categoryType: 'other', currencyCode: 'USD',
      amount: 100n, date: new Date('2026-01-01'), description: 'Biaya',
    })) });
    const first = await expenses.findAll(businessId, { currencyCode: 'USD' });
    const second = await expenses.findAll(businessId, { currencyCode: 'USD', page: 2 });
    expect(first.pagination).toMatchObject({ total: 52, totalPages: 2 });
    expect(first.data).toHaveLength(50);
    expect(second.data.map(row => row.id)).toEqual(['usd-01', 'usd-00']);
    expect(new Set([...first.data, ...second.data].map(row => row.id)).size).toBe(52);
    expect(await expenses.getSummary(businessId)).toMatchObject({ transactionCount: 52, grandTotal: 5200 });
    await expect(expenses.findAll(businessId, { page: -1 })).rejects.toThrow('Halaman');
  });
});
