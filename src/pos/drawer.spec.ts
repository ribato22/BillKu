import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { ExpensesService } from '../expenses/expenses.service';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsModule } from '../reports/reports.module';
import { assertCashAccount } from '../payments/cash-account';
import { PosModule } from './pos.module';

describe('cash drawer and linked books over HTTP', () => {
  const jwt = new JwtService({ secret: getJwtSecret() });
  let db: PrismaService, app: INestApplication, directory: string, origin: string;
  let shopId: string, owner: string, drawer: string, safe: string, bank: string, sessionId: string, url: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-drawer-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const module = await Test.createTestingModule({ imports: [PrismaModule, PosModule, ReportsModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function shop() {
    const row = await db.business.create({ data: {
      name: 'Toko', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    return { shopId: row.id, owner: jwt.sign({ sub: row.userId, businessId: row.id, sessionVersion: 0, type: 'access' }) };
  }
  async function account(account: string, amount: number, kind = 'cash', currencyCode = 'IDR',
    businessId = shopId, date = '2024-01-01') {
    const row = await db.openingBalance.create({ data: { account, accountKey: account.toLowerCase(), amount,
      businessId, kind, currencyCode, currencyMinorUnit: currencyCode === 'IDR' ? 0 : 2, date: new Date(date) } });
    return row.id;
  }
  async function call(path: string, body?: object, token = owner) {
    const response = await fetch(origin + path, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } });
    return { status: response.status, data: (await response.json()).data };
  }
  const current = async () => (await call('/pos/sessions/active')).data;
  const close = (expectedVersion: string, closingCash = 10000, expectedTotalTx = 0) =>
    call('/pos/sessions/' + sessionId + '/close', { expectedVersion, closingCash, expectedTotalTx });
  const move = async (kind: string, amount: number, counterAccountId?: string) => ({
    requestId: randomUUID(), expectedVersion: (await current()).shiftVersion, kind, amount, counterAccountId,
    reason: 'Keterangan ' + kind,
  });
  beforeEach(async () => {
    ({ shopId, owner } = await shop());
    drawer = await account('Laci', 10000);
    safe = await account('Brankas', 80000);
    bank = await account('Bank', 0, 'bank');
    const result = await call('/pos/sessions/open', { openingCash: 10000, drawerAccountId: drawer, cashierName: 'Rina' });
    expect(result.status).toBe(201);
    sessionId = result.data.id;
    url = '/pos/sessions/' + sessionId + '/drawer';
  });

  it('posts only transfers and operational costs, reconciles the drawer and never books opening float as revenue', async () => {
    const start = await current();
    expect(start).toMatchObject({ expectedCash: 10000, drawerAccountId: drawer });
    const incoming = await call(url, await move('in', 40000, safe));
    expect(incoming).toMatchObject({ status: 201, data: { kind: 'in', amount: 40000, counterName: 'Brankas',
      sessionId, actorName: expect.any(String), transferId: expect.any(String), expenseId: null } });
    const outgoing = await call(url, await move('out', 5000, safe));
    const deposit = await call(url, await move('deposit', 20000, bank));
    const expense = await call(url, await move('expense', 2000));
    expect(expense).toMatchObject({ status: 201, data: { kind: 'expense', transferId: null, expenseId: expect.any(String) } });
    expect((await call(url)).data).toEqual([incoming.data, outgoing.data, deposit.data, expense.data]);
    expect(await current()).toMatchObject({ expectedCash: 23000, totalSales: 0, totalTx: 0,
      cashIn: 40000, cashOut: 5000, cashDeposit: 20000, cashExpense: 2000 });
    expect((await close(start.shiftVersion)).status).toBe(409);
    const closed = await close((await current()).shiftVersion, 22500);
    expect(closed.data).toMatchObject({ expectedCash: 23000, difference: -500 });
    expect((await call('/pos/sessions')).data[0]).toMatchObject({ expectedCash: 23000, difference: -500 });
    const books = (await call('/reports/opening-balances?currencyCode=IDR')).data;
    expect(books).toMatchObject({ cash: 88000, difference: 0, unassigned: { entries: [] } });
    for (const [id, balance] of [[drawer, 23000], [safe, 45000], [bank, 20000]]) {
      expect(books.accounts.find((row: { id: string }) => row.id === id)).toMatchObject({ book: { balance } });
    }
    expect((await call('/reports/profit-loss?currencyCode=IDR')).data).toMatchObject({
      revenue: 0, totalExpenses: 2000, netProfit: -2000,
    });
    expect(await db.auditLog.count({ where: { businessId: shopId, resource: 'pos-drawer' } })).toBe(4);
    const expenses = new ExpensesService(db);
    expect((await expenses.findAll(shopId)).data).toMatchObject([{ id: expense.data.expenseId, drawerLinked: true }]);
    expect((await call('/reports/internal-transfers?currencyCode=IDR')).data.history).toMatchObject([
      { drawerLinked: true }, { drawerLinked: true }, { drawerLinked: true },
    ]);
    await expect(expenses.update(shopId, expense.data.expenseId, { amount: 999 })).rejects.toThrow();
    await expect(expenses.remove(shopId, expense.data.expenseId)).rejects.toThrow();
    expect((await call('/reports/cash-accounts/correction/preview', {
      kind: 'expense', id: expense.data.expenseId, sourceId: drawer, cashAccountId: safe,
    })).status).toBe(409);
    const correction = '/reports/internal-transfers/' + deposit.data.transferId + '/correction/preview';
    expect([400, 409]).toContain((await call(correction, { action: 'cancel', revision: 0 })).status);
  });

  it('handles a lost response after shift and period close, and blocks concurrent or changed submissions', async () => {
    const body = await move('expense', 1000);
    const [first, retry] = await Promise.all([call(url, body), call(url, body)]);
    expect(first.status).toBe(201);
    expect(retry).toEqual(first);
    expect((await call(url, { ...body, amount: 2000 })).status).toBe(409);
    expect((await call(url, { ...body, requestId: randomUUID() })).status).toBe(409);
    const next = await move('in', 1000, safe);
    await db.business.update({ where: { id: shopId }, data: { closedThrough: '2999-01' } });
    expect((await call(url, next)).status).toBe(409);
    expect(await call(url, body)).toEqual(first);
    await db.business.update({ where: { id: shopId }, data: { closedThrough: null } });
    expect((await close(next.expectedVersion, 9000)).status).toBe(201);
    expect(await call(url, body)).toEqual(first);
    expect((await call(url, next)).status).toBe(409);
    expect(await db.expense.count({ where: { businessId: shopId } })).toBe(1);
    expect(await db.internalTransfer.count({ where: { businessId: shopId } })).toBe(0);
    expect((await call(url)).data).toEqual([first.data]);
  });

  it('keeps balances private and rejects foreign, future, incompatible or invalid account choices', async () => {
    const other = await shop();
    const foreign = await account('Laci lain', 500, 'cash', 'IDR', other.shopId);
    const future = await account('Nanti', 500, 'cash', 'IDR', shopId, '2999-01-01');
    const usd = await account('Dolarnya', 500, 'cash', 'USD');
    const accounts = (await call('/pos/drawer-accounts')).data;
    expect(accounts).toHaveLength(3);
    expect(accounts).toContainEqual({ id: drawer, account: 'Laci', kind: 'cash', currencyCode: 'IDR', date: '2024-01-01' });
    expect((await call('/pos/drawer-accounts?currencyCode=USD')).data).toEqual([
      { id: usd, account: 'Dolarnya', kind: 'cash', currencyCode: 'USD', date: '2024-01-01' },
    ]);
    const valid = await move('out', 1000, safe);
    expect((await call(url, undefined, '')).status).toBe(401);
    expect((await call(url, undefined, other.owner)).status).toBe(404);
    expect((await call(url, valid, other.owner)).status).toBe(404);
    for (const patch of [
      ...[foreign, future, drawer, usd, bank, null].map(counterAccountId => ({ counterAccountId })),
      { kind: 'deposit' }, { kind: 'expense' }, { kind: 'unknown' }, { reason: '  ' }, { requestId: 'bad' },
      { expectedVersion: null }, ...[0, -1, 1.25, '20', 10001, Number.MAX_SAFE_INTEGER + 1].map(amount => ({ amount })),
    ]) expect([400, 409]).toContain((await call(url, { ...valid, ...patch })).status);
    expect((await call(url)).data).toEqual([]);
    expect((await current()).expectedCash).toBe(10000);
  });

  it('prevents a separate invoice or supplier posting to the live drawer until count is complete', async () => {
    const check = () => db.$transaction(tx => assertCashAccount(tx, shopId, 'IDR', new Date(), drawer));
    await expect(check()).rejects.toMatchObject({ status: 409 });
    expect((await close((await current()).shiftVersion)).status).toBe(201);
    await expect(check()).resolves.toMatchObject({ id: drawer });
  });

  it('never takes from or sends money to another open drawer through one-sided transfers', async () => {
    const second = await db.pOSSession.create({ data: {
      businessId: shopId, cashierId: 'second', cashierName: 'Kasir dua', drawerAccountId: safe, openingCash: 80000,
      currencyCode: 'IDR', currencyMinorUnit: 0,
    } });
    for (const kind of ['in', 'out']) expect((await call(url, await move(kind, 500, safe))).status).toBe(409);
    expect(await db.internalTransfer.count({ where: { businessId: shopId } })).toBe(0);
    await db.pOSSession.update({ where: { id: second.id }, data: { closedAt: new Date() } });
    expect((await call(url, await move('in', 500, safe))).status).toBe(201);
  });

  it('only lets a supervisor move their own drawer and hides drawers already in use by other cashiers', async () => {
    const member = await db.businessMember.create({ data: {
      business: { connect: { id: shopId } }, role: 'supervisor', acceptedAt: new Date(),
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    const token = jwt.sign({ sub: member.userId, businessId: shopId, membershipId: member.id, sessionVersion: 0, type: 'access' });
    const accounts = await call('/pos/drawer-accounts', undefined, token);
    expect(accounts.data).toHaveLength(2);
    expect(accounts.data).not.toContainEqual(expect.objectContaining({ id: drawer }));
    expect((await call(url, undefined, token)).status).toBe(404);
    expect((await call(url, await move('in', 500, bank), token)).status).toBe(404);
    const own = (await call('/pos/sessions/open', { drawerAccountId: safe, openingCash: 80000 }, token)).data;
    const path = '/pos/sessions/' + own.id + '/drawer';
    const body = { ...await move('expense', 500), expectedVersion: own.shiftVersion };
    const result = await call(path, body, token);
    expect(result.status).toBe(201);
    expect((await call(path)).data).toEqual([result.data]);
    expect((await call(path, body)).status).toBe(404);
    await db.businessMember.update({ where: { id: member.id }, data: { role: 'cashier' } });
    expect((await call(path, body, token)).status).toBe(403);
    expect((await call(path, undefined, token)).data).toEqual([result.data]);
  });

  it('rejects manual transfers and expenses against an active drawer until the shift closes', async () => {
    const date = jakartaDateKey(new Date());
    const transfer = { requestId: randomUUID(), sourceId: safe, targetId: drawer, amount: 2000, fee: 0, date };
    const expense = { cashAccountId: drawer, categoryType: 'operational', description: 'Listrik', amount: 3000, date };
    const expenses = new ExpensesService(db);
    expect((await call('/reports/internal-transfers', transfer)).status).toBe(409);
    await expect(expenses.create(shopId, expense)).rejects.toThrow(/laci/);
    const fromSafe = await expenses.create(shopId, { ...expense, cashAccountId: safe });
    const change = { kind: 'expense', id: fromSafe.id, sourceId: safe, cashAccountId: drawer };
    expect((await call('/reports/cash-accounts/correction/preview', change)).status).toBe(409);
    expect((await close((await current()).shiftVersion)).status).toBe(201);
    expect((await call('/reports/internal-transfers', transfer)).status).toBe(201);
    expect((await expenses.create(shopId, expense)).cashAccountId).toBe(drawer);
  });

  it('prevents postings to an unlinked drawer or when the currency precision has changed', async () => {
    const incoming = await move('in', 1000, bank);
    await db.pOSSession.update({ where: { id: sessionId }, data: { currencyMinorUnit: 2 } });
    expect((await call(url, incoming)).status).toBe(409);
    await db.pOSSession.update({ where: { id: sessionId }, data: { currencyMinorUnit: 0 } });
    expect((await close(incoming.expectedVersion)).status).toBe(201);
    const legacy = await call('/pos/sessions/open', { openingCash: 10000 });
    expect(legacy.status).toBe(201);
    const path = '/pos/sessions/' + legacy.data.id + '/drawer';
    expect((await call(path, await move('in', 1000, bank))).status).toBe(409);
    expect(await db.internalTransfer.count({ where: { businessId: shopId } })).toBe(0);
  });

  it('includes only cash sales net of change and active cash refunds when limiting payouts', async () => {
    const sale = await call('/pos/sessions/' + sessionId + '/transactions', {
      requestId: randomUUID(), cashReceived: 20000, items: [{ productName: 'Teh', qty: 2, unitPrice: 6000 }],
    });
    expect(sale.data).toMatchObject({ total: 12000, changeAmount: 8000, cashAccountId: drawer });
    const refund = await db.pOSReturn.create({ data: { transactionId: sale.data.id, sessionId, businessId: shopId,
      currencyCode: 'IDR', currencyMinorUnit: 0, total: 6000, taxAmount: 0, costAmount: '0',
      paymentMethod: 'cash', cashAccountId: drawer, items: '[]', reason: 'Rusak' } });
    const qris = await call('/pos/sessions/' + sessionId + '/transactions', {
      requestId: randomUUID(), paymentMethod: 'qris', cashAccountId: bank, items: [{ productName: 'Es', unitPrice: 5000 }],
    });
    expect(qris.data).toMatchObject({ total: 5000, cashAccountId: bank });
    for (const [kind, id] of [['pos', sale.data.id], ['posRefund', refund.id]]) {
      expect((await call('/reports/cash-accounts/correction/preview', {
        kind, id, sourceId: drawer, cashAccountId: safe,
      })).status).toBe(409);
    }
    expect((await call(url, await move('deposit', 16001, bank))).status).toBe(409);
    expect((await call(url, await move('deposit', 16000, bank))).status).toBe(201);
    expect(await current()).toMatchObject({ expectedCash: 0, cashSales: 12000, refundCash: 6000, totalTx: 2 });
  });
});
