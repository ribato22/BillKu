import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { ExpensesModule } from './expenses.module';
import { ExpensesService } from './expenses.service';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from '../reports/reports.service';
import { ReceivablesService } from '../receivables/receivables.service';

describe('expense currency and reporting periods', () => {
  let directory: string, businessId: string, otherBusinessId: string, userId: string;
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
    const first = await business('one@example.test');
    businessId = first.id;
    userId = first.userId;
    otherBusinessId = (await business('two@example.test')).id;
    expenses = new ExpensesService(db);
    reports = new ReportsService(db, new ReceivablesService(db));
  }, 30000);
  beforeEach(async () => { await db.expense.deleteMany(); });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('checks missing, saved and deleted expense requests without writing or revealing another business', async () => {
    const module = await Test.createTestingModule({ imports: [PrismaModule, ExpensesModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    const app = module.createNestApplication();
    try {
      await app.listen(0, '127.0.0.1');
      const url = (await app.getUrl()) + '/expenses/requests/';
      const jwt = new JwtService({ secret: getJwtSecret() });
      const headers = { Authorization: 'Bearer ' + jwt.sign({ sub: userId, businessId, sessionVersion: 0, type: 'access' }) };
      const key = randomUUID();
      const inspect = async () => {
        const response = await fetch(url + key.toUpperCase(), { headers });
        expect(response.status).toBe(200);
        expect(response.headers.get('Cache-Control')).toContain('no-store');
        return response.json();
      };
      const input = { categoryType: 'other', description: 'Kurir', amount: 150000, date: '2026-06-01', idempotencyKey: key };
      await expenses.create(otherBusinessId, input);
      expect(await inspect()).toEqual({ data: { status: 'missing', expenseId: null } });
      expect(await db.expenseCreateRequest.count({ where: { businessId, idempotencyKey: key } })).toBe(0);
      expect((await fetch(url + key)).status).toBe(401);
      expect((await fetch(url + 'invalid', { headers })).status).toBe(400);

      const saved = await expenses.create(businessId, input, userId);
      await expenses.update(businessId, saved.id, { amount: 125000 });
      expect(await inspect()).toEqual({ data: { status: 'saved', expenseId: saved.id } });
      expect(await db.expense.count({ where: { businessId } })).toBe(1);
      await expenses.remove(businessId, saved.id);
      expect(await inspect()).toEqual({ data: { status: 'deleted', expenseId: null } });
      expect(await db.expense.count({ where: { businessId } })).toBe(0);
      expect(await db.auditLog.count({ where: { resourceId: saved.id } })).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('serializes cash expenses and checks only the increase when editing an expense', async () => {
    const till = await db.openingBalance.create({ data: {
      businessId, currencyCode: 'IDR', currencyMinorUnit: 0, account: 'Kas', accountKey: 'kas',
      kind: 'cash', date: new Date('2025-01-01'), amount: 80000,
    } });
    const input = { categoryType: 'material', description: 'Kemasan', amount: 100000, date: '2025-01-02',
      currencyCode: 'IDR', cashAccountId: till.id, idempotencyKey: randomUUID() };
    await expect(expenses.create(businessId, input)).rejects.toMatchObject({ status: 409 });
    const future = new Date(Date.now() + 2 * 86400000).toISOString();
    await expect(expenses.create(businessId, { ...input, date: future, amount: 50000 })).rejects.toMatchObject({ status: 400 });
    expect(await expenses.findRequest(businessId, input.idempotencyKey)).toMatchObject({ status: 'missing' });
    const results = await Promise.allSettled([0, 1].map(() => expenses.create(businessId,
      { ...input, amount: 60000, idempotencyKey: randomUUID() })));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const saved = await db.expense.findFirstOrThrow({ where: { cashAccountId: till.id } });
    await expect(expenses.update(businessId, saved.id, { date: future, amount: 80001 })).rejects.toMatchObject({ status: 400 });
    await expect(expenses.update(businessId, saved.id, { amount: 80001 })).rejects.toMatchObject({ status: 409 });
    await expenses.update(businessId, saved.id, { amount: 80000 });
    await expenses.update(businessId, saved.id, { amount: 50000 });
    await expenses.create(businessId, { ...input, amount: 30000 });
    expect((await expenses.create(businessId, { ...input, amount: 30000 })).amount).toBe(30000n);
    await db.expense.deleteMany({ where: { cashAccountId: till.id } });
    await db.openingBalance.delete({ where: { id: till.id } });
  });

  it('assigns, retains or clears the expense account and rejects a mismatch even after a retry', async () => {
    const account = await db.openingBalance.create({ data: {
      businessId, currencyCode: 'USD', currencyMinorUnit: 2, account: 'Tunai', accountKey: 'tunai',
      kind: 'cash', date: new Date('2026-04-01'), amount: 1000,
    } });
    const data = { categoryType: 'material', description: 'Kemasan', amount: 1000, date: '2026-03-31T17:00:00Z',
      currencyCode: 'USD', cashAccountId: account.id, idempotencyKey: randomUUID() };
    const early = '2026-03-31T16:59:59.999Z';
    await expect(expenses.create(otherBusinessId, data)).rejects.toMatchObject({ status: 400 });
    await expect(expenses.create(businessId, { ...data, currencyCode: 'IDR' })).rejects.toMatchObject({ status: 400 });
    await expect(expenses.create(businessId, { ...data, date: early })).rejects.toMatchObject({ status: 400 });
    const saved = await expenses.create(businessId, data, userId);
    expect(saved.cashAccountId).toBe(account.id);
    expect(await expenses.create(businessId, data)).toEqual(saved);
    await expect(expenses.create(businessId, { ...data, cashAccountId: undefined })).rejects.toMatchObject({ status: 409 });
    await expect(expenses.update(businessId, saved.id, { date: early })).rejects.toMatchObject({ status: 400 });
    await expect(expenses.update(businessId, saved.id, { cashAccountId: 'missing' })).rejects.toMatchObject({ status: 400 });
    expect((await expenses.update(businessId, saved.id, { amount: 990 })).cashAccountId).toBe(account.id);
    await expect(expenses.update(businessId, saved.id, { cashAccountId: null })).rejects.toMatchObject({ status: 409 });
    expect((await expenses.create(businessId, data)).cashAccountId).toBe(account.id);
    expect((await expenses.update(businessId, saved.id, { cashAccountId: account.id })).cashAccountId).toBe(account.id);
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

  it.each([['IDR', 150000], ['USD', 1250]] as const)('records a %s expense and its audit once across concurrent and later retries', async (currencyCode, amount) => {
    const input = { categoryType: 'operational', description: 'Kurir', amount, currencyCode, date: '2026-06-15', idempotencyKey: randomUUID() };
    const first = await Promise.all([expenses.create(businessId, input, userId), expenses.create(businessId, input, userId)]);
    expect(first[0].id).toBe(first[1].id);
    expect(await db.auditLog.count({ where: { businessId, resourceId: first[0].id, action: 'create' } })).toBe(1);
    expect(await expenses.getSummary(businessId, undefined, undefined, currencyCode)).toMatchObject({ grandTotal: amount, transactionCount: 1 });
    expect(await reports.getProfitLoss(businessId, { currencyCode })).toMatchObject({ totalExpenses: amount });
    expect(await reports.getCashFlowStatement(businessId, { currencyCode })).toMatchObject({ netCashFlow: -amount });

    const updated = await expenses.update(businessId, first[0].id, { description: 'Dikoreksi' });
    expect(await expenses.create(businessId, input, userId)).toMatchObject({ id: updated.id, description: 'Dikoreksi' });
    await expect(expenses.create(businessId, { ...input, amount: amount + 1 })).rejects.toMatchObject({ status: 409 });
    const other = await expenses.create(otherBusinessId, input);
    expect(other.id).not.toBe(first[0].id);
    const separate = await expenses.create(businessId, { ...input, idempotencyKey: randomUUID() }, userId);
    expect(separate.id).not.toBe(first[0].id);
    expect(await db.expense.count({ where: { businessId } })).toBe(2);
    await expenses.remove(businessId, first[0].id);
    await expect(expenses.create(businessId, input, userId)).rejects.toThrow('sudah dihapus');
    expect(await db.expense.count({ where: { businessId } })).toBe(1);
  });

  it('only permits editing a transfer fee through its source transfer', async () => {
    const date = '2026-05-01';
    const account = (name: string) => db.openingBalance.create({ data: {
      businessId, currencyCode: 'IDR', currencyMinorUnit: 0, account: name, accountKey: name,
      kind: 'bank', date: new Date(date), amount: 1000000,
    } });
    const source = await account('bank 1');
    const target = await account('bank 2');
    const expense = await expenses.create(businessId, { categoryType: 'other', description: 'Biaya transfer',
      date, amount: 2500, cashAccountId: source.id });
    await db.internalTransfer.create({ data: {
      businessId, requestId: randomUUID(), payloadHash: 'test', actorId: userId, sourceId: source.id, targetId: target.id,
      currencyCode: 'IDR', amount: 30000, fee: 2500, feeExpenseId: expense.id, date: new Date(date),
    } });
    await expect(expenses.update(businessId, expense.id, { amount: 2600 })).rejects.toMatchObject({ status: 409 });
    await expect(expenses.remove(businessId, expense.id)).rejects.toMatchObject({ status: 409 });
    expect(await expenses.findOne(businessId, expense.id)).toEqual(expense);
  });

  it('rolls back the expense and its request key together if its audit cannot be saved', async () => {
    const idempotencyKey = randomUUID();
    const data = { categoryType: 'other', description: 'Uji audit', date: '2026-06-15', amount: 10000, idempotencyKey };
    await expect(expenses.create(businessId, data, 'missing-user')).rejects.toThrow();
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    expect(await db.expenseCreateRequest.count({ where: { businessId, idempotencyKey } })).toBe(0);
    const saved = await expenses.create(businessId, data, userId);
    expect(await db.auditLog.count({ where: { resourceId: saved.id } })).toBe(1);
  });

  it('checks the original and new expense month in WIB and allows exact replays through a closure', async () => {
    const input = { description: 'Pengiriman', categoryType: 'operational', currencyCode: 'USD',
      date: '2026-01-31T16:59:59.999Z', amount: 1500, idempotencyKey: randomUUID() };
    const saved = await expenses.create(businessId, input, userId);
    const next = '2026-01-31T17:00:00Z';
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-01' } });
    try {
      expect(await expenses.create(businessId, input, userId)).toEqual(saved);
      const blocked = { ...input, idempotencyKey: randomUUID() };
      await expect(expenses.create(businessId, blocked, userId)).rejects.toMatchObject({ status: 409 });
      await expect(expenses.create(businessId, { ...input, date: '2025-12-01', currencyCode: 'IDR',
        idempotencyKey: undefined })).rejects.toMatchObject({ status: 409 });
      await expect(expenses.update(businessId, saved.id, { date: next })).rejects.toMatchObject({ status: 409 });
      await expect(expenses.update(businessId, saved.id, { amount: 10 })).rejects.toMatchObject({ status: 409 });
      await expect(expenses.remove(businessId, saved.id)).rejects.toMatchObject({ status: 409 });
      await expect(expenses.remove(otherBusinessId, saved.id)).rejects.toMatchObject({ status: 404 });
      expect(await db.expenseCreateRequest.count({ where: { businessId, idempotencyKey: blocked.idempotencyKey } })).toBe(0);
      expect(await db.auditLog.count({ where: { resourceId: saved.id } })).toBe(1);
      const open = await expenses.create(businessId, { ...blocked, date: next });
      await expect(expenses.update(businessId, open.id, { date: input.date })).rejects.toMatchObject({ status: 409 });
      await expenses.update(businessId, open.id, { amount: 10 });
      await expenses.remove(businessId, open.id);
      expect(await expenses.findOne(businessId, saved.id)).toEqual(saved);
      expect((await expenses.create(otherBusinessId, input)).businessId).toBe(otherBusinessId);
    } finally {
      await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
    }
    await expenses.remove(businessId, saved.id);
  });
});
