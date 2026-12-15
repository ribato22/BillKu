import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsModule } from './reports.module';
import { entryVersion, withReceipt } from '../payments/bank-match';
import { findRecords, linkRecord } from '../payments/bank-records';

describe('internal cash transfers over HTTP', () => {
  const jwt = new JwtService({ secret: getJwtSecret() });
  const url = '/reports/internal-transfers';
  const date = '2025-02-01';
  const start = new Date('2025-01-31T17:00:00Z');
  const end = new Date('2025-02-01T16:59:59.999Z');
  let app: INestApplication, db: PrismaService, directory: string, origin: string;
  let businessId: string, owner: string, sourceId: string, targetId: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-transfers-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const module = await Test.createTestingModule({ imports: [PrismaModule, ReportsModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true,
      transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function shop() {
    const business = await db.business.create({ data: {
      name: 'Usaha', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    return { businessId: business.id, owner: jwt.sign({
      sub: business.userId, businessId: business.id, sessionVersion: 0, type: 'access',
    }) };
  }
  async function account(account: string, amount = 0, kind = 'bank', currencyCode = 'IDR', tenant = businessId) {
    const row = await db.openingBalance.create({ data: {
      businessId: tenant, account, accountKey: account.toLowerCase(), date: new Date(date), amount,
      kind, currencyCode, currencyMinorUnit: currencyCode === 'IDR' ? 0 : 2,
    } });
    return row.id;
  }
  beforeEach(async () => {
    ({ businessId, owner } = await shop());
    sourceId = await account('BCA', 1000000);
    targetId = await account('BRI', 50000);
  });

  async function call(path: string, body?: object, token = owner) {
    const response = await fetch(origin + path, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } });
    return { status: response.status, data: (await response.json()).data };
  }
  const preview = async () => (await call(url + '?currencyCode=IDR')).data;
  const books = async () => (await call('/reports/opening-balances?currencyCode=IDR')).data;
  const transfer = () => ({ sourceId, targetId, date, amount: 200000, fee: 2500, requestId: randomUUID() });
  async function post(body: object) {
    const response = await call(url, body);
    expect(response.status).toBe(201);
    expect(response.data.id).toEqual(expect.any(String));
    return response.data.id as string;
  }
  async function statements(fee = 2500, incomingDate = end) {
    const data = { businessId, currencyCode: 'IDR', currencyMinorUnit: 0, description: 'Transfer' };
    const outgoing = await db.bankStatementEntry.create({ data: { ...data, account: 'BCA', accountKey: 'bca',
      direction: 'outgoing', reference: 'DB-1', amount: 200000 + fee, date: start } });
    const incoming = await db.bankStatementEntry.create({ data: { ...data, account: 'BRI', accountKey: 'bri',
      direction: 'incoming', reference: 'CR-1', amount: 200000, date: incomingDate } });
    return { outgoingId: outgoing.id, incomingId: incoming.id };
  }
  async function verifyPaired(fee: number) {
    const rows = await books();
    expect(rows).toMatchObject({ cash: 1050000 - fee, difference: 0, unassigned: { balance: 0, entries: [] } });
    for (const [id, balance] of [[sourceId, 800000 - fee], [targetId, 250000]]) {
      expect(rows.accounts.find((row: { id: string }) => row.id === id)).toMatchObject({
        book: { balance }, statement: { balance, count: 1, unmatched: 0 },
      });
    }
    expect((await call('/reports/balance-sheet?currencyCode=IDR')).data.assets.cash).toBe(1050000 - fee);
    expect((await call('/reports/profit-loss?currencyCode=IDR')).data).toMatchObject({
      revenue: 0, totalExpenses: fee, netProfit: -fee || 0,
    });
    expect((await call('/reports/cash-flow?currencyCode=IDR')).data.netCashFlow).toBe(-fee || 0);
    expect((await call('/reports/monthly-close?month=2025-02')).data.unmatchedCount).toBe(0);
    expect(await db.payment.count()).toBe(0);
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(1);
    expect(await db.expense.count({ where: { businessId } })).toBe(fee ? 1 : 0);
  }

  it('moves money from bank to cash once, permits exact replays and locks new transfers after closing', async () => {
    const till = await account('Laci', 0, 'cash');
    const body = { ...transfer(), targetId: till, fee: 0 };
    const id = await post(body);
    expect((await preview()).history).toMatchObject([{ id, sourceId, targetId: till, amount: 200000, fee: 0, date, paired: false }]);
    expect(await books()).toMatchObject({ cash: 1050000, difference: 0, unassigned: { balance: 0 },
      accounts: expect.arrayContaining([
        expect.objectContaining({ id: sourceId, book: expect.objectContaining({ balance: 800000 }) }),
        expect.objectContaining({ id: till, book: expect.objectContaining({ balance: 200000 }) }),
      ]) });
    expect((await call(url, { ...body, fee: 500 })).status).toBe(409);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    expect(await post(body)).toBe(id);
    expect((await call(url, transfer())).status).toBe(409);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(1);
  });

  it.each([0, 2500])('confirms a WIB statement pair with fee %i exactly once without customer income or receipts', async fee => {
    const pair = await statements(fee);
    const body = { ...transfer(), ...pair, fee };
    expect((await preview()).suggestions).toMatchObject([{ ...pair, sourceId, targetId, amount: 200000, fee, date,
      outgoingReference: 'DB-1', incomingReference: 'CR-1' }]);
    expect((await books()).cash).toBe(1050000);
    expect((await call('/reports/monthly-close?month=2025-02')).data.unmatchedCount).toBe(2);
    const [id, replay] = await Promise.all([post(body), post(body)]);
    expect(replay).toBe(id);
    expect((await call(url, { ...body, requestId: randomUUID() })).status).toBe(409);
    expect(await preview()).toMatchObject({ suggestions: [], history: [{ id, paired: true }] });
    await verifyPaired(fee);
  });

  it('links an earlier manual posting and its existing fee without duplicating either', async () => {
    const pair = await statements();
    expect((await preview()).suggestions).toMatchObject([{ ...pair }]);
    const manual = transfer();
    const existingId = await post(manual);
    const before = await db.expense.findMany({ where: { businessId } });
    expect(before).toMatchObject([{ amount: 2500n, cashAccountId: sourceId }]);
    expect((await preview()).suggestions).toMatchObject([{ ...pair, existingId }]);
    // A previous preview did not yet know about the manual posting.
    expect((await call(url, { ...transfer(), ...pair })).status).toBe(409);
    const link = { ...transfer(), ...pair, existingId };
    expect(await post(link)).toBe(existingId);
    expect(await post(link)).toBe(existingId);
    expect(await post(manual)).toBe(existingId);
    expect(await db.expense.findMany({ where: { businessId } })).toEqual(before);
    await verifyPaired(2500);
  });

  it('never books a second principal when fees were paid separately or differ from the imported charge', async () => {
    const manual = transfer();
    const existingId = await post(manual);
    const pair = await statements(5000);
    expect((await preview()).suggestions).toEqual([]);
    await db.bankStatementEntry.update({ where: { id: pair.outgoingId }, data: { amount: 200000 } });
    expect((await preview()).suggestions).toMatchObject([{ ...pair, existingId, fee: 2500 }]);
    expect(await post({ ...transfer(), ...pair, existingId })).toBe(existingId);
    expect((await books()).cash).toBe(1047500);
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(1);
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const charge = await db.bankStatementEntry.create({ data: {
      businessId, currencyCode: 'IDR', currencyMinorUnit: 0, description: 'Biaya',
      account: 'BCA', accountKey: 'bca', direction: 'outgoing', reference: 'FEE', amount: 2500, date: start,
    }, include: withReceipt });
    const [fee] = await findRecords(db, charge);
    expect(fee).toMatchObject({ kind: 'expense', amount: 2500 });
    await db.$transaction(tx => linkRecord(tx, charge, userId, { kind: 'expense', id: fee.id, expectedVersion: entryVersion(charge) }));
    expect((await books()).accounts.find((a: { id: string }) => a.id === sourceId)).toMatchObject({
      book: { balance: 797500 }, statement: { balance: 797500, unmatched: 0 },
    });
    const debit = await db.bankStatementEntry.findUniqueOrThrow({ where: { id: pair.outgoingId }, include: withReceipt });
    await db.$transaction(tx => linkRecord(tx, debit, userId, { reason: 'Salah pasangan', expectedVersion: entryVersion(debit) }));
    expect(await db.bankStatementEntry.count({ where: { businessId, recordId: null } })).toBe(2);
    expect((await books()).cash).toBe(1047500);
    expect((await preview()).suggestions).toMatchObject([{ existingId }]);
    await db.bankStatementEntry.update({ where: { id: debit.id }, data: { amount: 202500 } });
    expect((await preview()).suggestions).toEqual([]);
  });

  it('rejects mismatched amounts and stale statement links without committing a partial transfer or fee', async () => {
    const pair = await statements();
    const body = { ...transfer(), ...pair };
    expect((await preview()).suggestions).toHaveLength(1);
    for (const patch of [{ fee: 0 }, { amount: 200001 }, { sourceId: targetId, targetId: sourceId }, { incomingId: undefined }]) {
      expect([400, 409]).toContain((await call(url, { ...body, ...patch })).status);
    }
    await db.bankStatementEntry.update({ where: { id: pair.incomingId },
      data: { recordKind: 'supplierRefund', recordId: 'already-matched', matchVersion: { increment: 1 } } });
    expect((await preview()).suggestions).toHaveLength(0);
    expect((await call(url, body)).status).toBe(409);
    expect(await db.bankStatementEntry.findUnique({ where: { id: pair.outgoingId } })).toMatchObject({ recordId: null });
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(0);
  });

  it('does not suggest a pair across WIB days or infer an excessive fee', async () => {
    const pair = await statements(21000, new Date(end.getTime() + 1));
    expect((await preview()).suggestions).toEqual([]);
    await db.bankStatementEntry.update({ where: { id: pair.incomingId }, data: { date: end } });
    expect((await preview()).suggestions).toEqual([]);
    await db.bankStatementEntry.update({ where: { id: pair.outgoingId }, data: { amount: 200000 } });
    expect((await preview()).suggestions).toHaveLength(1);
    await db.bankStatementEntry.update({ where: { id: pair.incomingId }, data: { date: new Date(end.getTime() + 1) } });
    expect((await preview()).suggestions).toEqual([]);
    expect([400, 409]).toContain((await call(url, { ...transfer(), ...pair, fee: 0 })).status);
  });

  it('enforces owner, business, currency and effective date before creating any posting', async () => {
    const body = transfer();
    const other = await shop();
    const foreignId = await account('BRI', 0, 'bank', 'IDR', other.businessId);
    const usd = await account('USD', 0, 'bank', 'USD');
    expect((await call(url, body, '')).status).toBe(401);
    expect((await call(url, body, other.owner)).status).toBe(404);
    expect((await call(url, { ...body, targetId: foreignId })).status).toBe(404);
    for (const role of ['admin', 'staff'] as const) {
      const member = await db.businessMember.create({ data: { role, acceptedAt: start, business: { connect: { id: businessId } },
        user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
      const token = jwt.sign({ sub: member.userId, businessId, membershipId: member.id, sessionVersion: 0, type: 'access' });
      expect((await call(url + '?currencyCode=IDR', undefined, token)).status).toBe(403);
      expect((await call(url, body, token)).status).toBe(403);
    }
    for (const patch of [{ amount: 0 }, { amount: 1.25 }, { amount: '10' }, { fee: -1 }, { fee: true },
      { targetId: sourceId }, { targetId: usd }, { date: '2025-01-31' }, { date: '2025-02-29' }, { date: '2099-01-01' }]) {
      expect((await call(url, { ...body, ...patch })).status).toBe(400);
    }
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(0);
    expect((await books()).cash).toBe(1050000);
  });
});
