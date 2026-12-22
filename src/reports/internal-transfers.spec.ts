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
import { cashAvailable } from '../pos/drawer-balance';
import { jakartaDateKey } from '../common/jakarta-calendar';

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
  async function statements(fee = 2500, incomingDate = end, outgoingDate = start) {
    const data = { businessId, currencyCode: 'IDR', currencyMinorUnit: 0, description: 'Transfer' };
    const outgoing = await db.bankStatementEntry.create({ data: { ...data, account: 'BCA', accountKey: 'bca',
      direction: 'outgoing', reference: 'DB-1', amount: 200000 + fee, date: outgoingDate } });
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

  const correctionPath = (id: string) => url + '/' + id + '/correction';
  const lookup = (key: string, id?: string) => (id ? correctionPath(id) : url) + '/requests/' + key;
  const reason = 'Salah mencatat transfer';
  const change = (revision = 0) => ({ action: 'correct', revision, sourceId, targetId, amount: 125000, fee: 3000 });
  const cancel = (revision = 0) => ({ action: 'cancel', revision });
  async function review(id: string, input: object) {
    const result = await call(correctionPath(id) + '/preview', input);
    expect(result.status).toBe(201);
    expect(result.data.reviewVersion).toEqual(expect.any(String));
    return { plan: result.data, body: { ...input, requestId: randomUUID(), reason, reviewVersion: result.data.reviewVersion } };
  }
  async function apply(id: string, body: object) {
    const response = await call(correctionPath(id), body);
    expect(response.status).toBe(201);
    expect(response.data.id).toBe(id);
  }
  async function reject(id: string, input: object, submit = false, token = owner) {
    const result = await call(correctionPath(id) + (submit ? '' : '/preview'), input, token);
    expect([400, 404, 409]).toContain(result.status);
  }
  async function checkReports(fee: number, principal: number) {
    const reports = async (path: string) => (await call('/reports/' + path + '?currencyCode=IDR&from=' + date + '&to=' + date)).data;
    expect(await reports('profit-loss')).toMatchObject({ revenue: 0, totalExpenses: fee, netProfit: -fee || 0 });
    expect((await reports('cash-flow')).netCashFlow).toBe(-fee || 0);
    const ledger = await reports('general-ledger');
    const rows = (type: string) => ledger.entries.filter((row: { type: string }) => row.type === type);
    expect(rows('EXPENSE')).toMatchObject(fee ? [{ debit: fee, credit: 0 }] : []);
    expect(rows('INTERNAL_TRANSFER')).toMatchObject(principal ? [{ debit: principal, credit: principal }] : []);
  }

  it('includes admin fees, rechecks available funds and serializes two cash withdrawals', async () => {
    const till = await account('Kas', 100000, 'cash');
    const input = { ...transfer(), sourceId: till, amount: 100000 };
    expect((await call(url, input)).status).toBe(409);
    expect((await call(url + '/preview', input)).status).toBe(409);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    const exact = { ...input, amount: 97500 };
    const checked = (await call(url + '/preview', exact)).data;
    expect(checked.cashChecks).toEqual([{ id: till, account: 'Kas', before: 100000, after: 0 }]);
    const body = { ...exact, sourceVersion: checked.sourceVersion };
    const other = { ...exact, requestId: randomUUID() };
    const results = await Promise.all([call(url, body), call(url, other)]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    const won = results[0].status === 201 ? body : other;
    expect((await call(url, won)).status).toBe(201);
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(1);
    expect(await db.expense.count({ where: { businessId } })).toBe(1);
  });

  it('prefers counted cash, rejects stale source reviews, and protects spent proceeds on revisions', async () => {
    const till = await account('Laci', 300000, 'cash');
    await db.pOSSession.create({ data: { businessId, cashierId: 'cashier', cashierName: 'A', currencyCode: 'IDR',
      currencyMinorUnit: 0, drawerAccountId: till, openingCash: 300000, closingCash: 100000,
      closedAt: new Date(Date.now() - 60000) } });
    const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    const input = { ...transfer(), date: today, sourceId: till, amount: 90000 };
    expect((await call(url, { ...input, amount: 100000 })).status).toBe(409);
    const checked = (await call(url + '/preview', input)).data;
    const credit = await post({ ...transfer(), date: today, targetId: till, amount: 1000, fee: 0 });
    expect((await call(url, { ...input, sourceVersion: checked.sourceVersion })).status).toBe(409);
    const undo = await review(credit, cancel());
    const sent = await post({ ...input, amount: 98500 });
    expect((await call(correctionPath(credit), undo.body)).status).toBe(409);
    expect((await call(correctionPath(credit) + '/preview', cancel())).status).toBe(409);
    const revise = { ...change(), amount: 98500, fee: 2501, sourceId: till };
    expect((await call(correctionPath(sent) + '/preview', revise)).status).toBe(409);
    const reduced = await review(sent, { ...revise, fee: 1500 });
    expect(reduced.plan.cashChecks).toMatchObject([{ before: 0, after: 1000 }]);
    await apply(sent, reduced.body);
    await apply(credit, (await review(credit, cancel())).body);
    expect((await call(url, { ...input, requestId: randomUUID(), amount: 1, fee: 0 })).status).toBe(409);
  });

  it('reconciles a counted drawer once across reports, handover, corrections and cancellation', async () => {
    const till = await account('Kas toko', 100000, 'cash');
    const path = '/reports/cash-counts/' + till;
    await db.pOSSession.create({ data: { businessId, cashierId: 'kasir', cashierName: 'A', currencyCode: 'IDR',
      currencyMinorUnit: 0, drawerAccountId: till, openingCash: 100000, closingCash: 98000,
      closedAt: new Date(Date.now() - 60000) } });
    const cash = async () => (await cashAvailable(db, businessId, { code: 'IDR', minorUnit: 0 }, till)).balance;
    const count = async (input: object) => {
      const p = (await call(path + '/preview', input)).data;
      const command = { ...input, requestId: randomUUID(), reason: 'Hitung ulang', reviewVersion: p.reviewVersion };
      const lookup = path + '/requests/' + command.requestId;
      expect((await call(lookup)).data.status).toBe('missing');
      const saved = await call(path, command);
      expect(saved.status).toBe(201);
      expect(await call(path, command)).toEqual(saved);
      expect((await call(path, { ...command, reason: 'Lain' })).status).toBe(409);
      expect((await call(lookup)).data.status).toBe('saved');
      return saved.data.id;
    };
    expect((await call(path)).data).toMatchObject({ book: 100000, expected: 98000, history: [] });
    const id = await count({ action: 'count', actual: 98000 });
    expect(await cash()).toBe(98000n);
    expect(await books()).toMatchObject({ cash: 1148000, difference: 0 });
    expect((await call('/reports/cash-flow')).data).toMatchObject({ netCashFlow: -2000 });
    expect((await call('/reports/balance-sheet')).data.assets.cash).toBe(1148000);
    expect((await call('/reports/profit-loss')).data).toMatchObject({ revenue: 0, totalExpenses: 0 });
    expect((await call('/reports/general-ledger')).data.entries).toContainEqual(expect.objectContaining({ type: 'CASH_ADJUSTMENT' }));
    const prev = jakartaDateKey(new Date(Date.now() - 86400000));
    expect((await call('/reports/balance-sheet?asOf=' + prev)).data.assets.cash).toBe(1150000);
    const corrected = await count({ action: 'correct', priorId: id, actual: 102000 });
    expect(await cash()).toBe(102000n);
    expect((await call(path)).data.book).toBe(102000);
    expect((await call(path + '/preview', { action: 'cancel', priorId: id })).status).toBe(409);
    await count({ action: 'cancel', priorId: corrected });
    expect(await cash()).toBe(98000n);
    const result = (await call(path)).data;
    expect(result.book).toBe(100000);
    expect(result.history.map((h: { delta: number }) => h.delta)).toEqual([-2000, 4000, -2000]);
    expect(result.canChange).toBe(false);
  });

  it('uses the last physical count even if earlier book entries change, and respects the WIB cut-off', async () => {
    const till = await account('Kas', 100000, 'cash');
    const path = '/reports/cash-counts/' + till;
    const input = { action: 'count', actual: 80000 };
    const plan = (await call(path + '/preview', input)).data;
    const confirm = { ...input, requestId: randomUUID(), reason: 'Opname', reviewVersion: plan.reviewVersion };
    const session = await db.pOSSession.create({ data: { businessId, drawerAccountId: till, cashierId: 'kasir',
      cashierName: 'A', currencyCode: 'IDR', currencyMinorUnit: 0, openingCash: 100000 } });
    expect((await call(path, confirm)).status).toBe(409);
    await db.pOSSession.delete({ where: { id: session.id } });
    expect((await call(path, confirm)).status).toBe(201);
    expect((await call('/reports/opening-balances', { id: till, account: 'Kas', kind: 'cash', currencyCode: 'IDR',
      date, amount: 200000, requestId: randomUUID(), expectedVersion: 1, reason: 'Koreksi awal' })).status).toBe(201);
    expect((await call(path)).data).toMatchObject({ book: 180000, expected: 80000, canChange: false });
    const withdrawal = { ...transfer(), sourceId: till, amount: 60000, fee: 0 };
    expect((await call(url, { ...withdrawal, amount: 80001 })).status).toBe(409);
    expect((await call(url + '/preview', withdrawal)).data.cashChecks).toMatchObject([{ before: 80000, after: 80000 }]);
    await post(withdrawal);
    expect((await call(path)).data).toMatchObject({ book: 120000, expected: 80000 });
    const today = { ...withdrawal, requestId: randomUUID(), date: jakartaDateKey(new Date()) };
    expect((await call(url, { ...today, amount: 80001 })).status).toBe(409);
    await post(today);
    expect((await call(path)).data).toMatchObject({ book: 60000, expected: 20000 });
  });

  it('requires owner review of a fresh open-period cash count, and never overwrites spent funds', async () => {
    const till = await account('Kas', 1000, 'cash');
    const path = '/reports/cash-counts/' + till;
    const input = { action: 'count', actual: 3000 };
    expect((await call(path, undefined, (await shop()).owner)).status).toBe(404);
    expect((await call('/reports/cash-counts/' + sourceId + '/preview', input)).status).toBe(400);
    const confirm = async () => ({ ...input, requestId: randomUUID(), reason: 'Terhitung',
      reviewVersion: (await call(path + '/preview', input)).data.reviewVersion });
    const old = await confirm();
    expect((await call(path, { ...old, reason: ' ' })).status).toBe(400);
    await post({ ...transfer(), targetId: till, amount: 200, fee: 0 });
    expect((await call(path, old)).status).toBe(409);
    const body = await confirm();
    const results = await Promise.all([call(path, body), call(path, { ...body, requestId: randomUUID() })]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    const saved = results.find(r => r.status === 201)!;
    expect((await call(path)).data.book).toBe(3000);
    await post({ ...transfer(), sourceId: till, amount: 2500, fee: 0 });
    expect((await call(path + '/preview', { action: 'cancel', priorId: saved.data.id })).status).toBe(409);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2999-01' } });
    expect((await call(path + '/preview', input)).status).toBe(409);
    expect((await call(path)).data.book).toBe(500);
  });

  it('resolves saved, missing and removed transfers per business without posting a transfer or fee', async () => {
    const input = transfer();
    const path = lookup(input.requestId.toUpperCase());
    const missing = { status: 200, data: { status: 'missing', transferId: null } };
    expect(await call(path)).toEqual(missing);
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(0);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    const id = await post(input);
    const saved = { status: 200, data: { status: 'saved', transferId: id } };
    const response = await fetch(origin + path, { headers: { Authorization: 'Bearer ' + owner } });
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await call(path)).toEqual(saved);
    expect(await call(path, undefined, (await shop()).owner)).toEqual(missing);
    expect((await call(path, undefined, '')).status).toBe(401);
    expect((await call(lookup('not-a-uuid'))).status).toBe(400);
    expect(await db.auditLog.count({ where: { businessId, resource: 'internal-transfer' } })).toBe(1);
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(1);
    expect(await db.expense.count({ where: { businessId } })).toBe(1);
    await db.internalTransfer.delete({ where: { id } });
    expect(await call(path)).toEqual({ status: 200, data: { status: 'deleted', transferId: null } });
  });

  it('recovers a legacy transfer by the original key even without its creation audit event', async () => {
    const input = transfer();
    const id = await post(input);
    await db.auditLog.deleteMany({ where: { businessId, resource: 'internal-transfer' } });
    expect((await call(lookup(input.requestId))).data).toEqual({ status: 'saved', transferId: id });
  });

  it('distinguishes correction and cancellation requests from the original transfer across revisions', async () => {
    const input = transfer();
    const id = await post(input);
    const correction = (await review(id, change())).body;
    const missing = { status: 'missing', transferId: null };
    expect((await call(lookup(correction.requestId, id))).data).toEqual(missing);
    expect((await call(lookup(input.requestId, id))).data).toEqual(missing);
    await apply(id, correction);
    const undo = (await review(id, cancel(1))).body;
    await apply(id, undo);
    for (const path of [lookup(input.requestId), lookup(correction.requestId, id), lookup(undo.requestId, id)]) {
      expect((await call(path)).data).toEqual({ status: 'saved', transferId: id });
    }
    expect((await call(lookup(undo.requestId, 'wrong-transfer'))).status).toBe(409);
    expect((await call(lookup(undo.requestId))).data).toEqual(missing);
    expect(await db.internalTransfer.findUnique({ where: { id } })).toMatchObject({ revision: 2, cancelledAt: expect.any(Date) });
    expect(await db.auditLog.count({ where: { businessId, resource: 'internal-transfer' } })).toBe(3);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
  });

  it('moves principal and fee to the revised accounts, then cancels both without losing either audit trail', async () => {
    const till = await account('Laci', 400000, 'cash');
    const initial = transfer();
    const id = await post(initial);
    const before = { sourceId, targetId, amount: 200000, fee: 2500 };
    const after = { sourceId: till, targetId: sourceId, amount: 125000, fee: 3000 };
    const input = { ...change(), ...after };
    expect((await preview()).history).toMatchObject([{ id, revision: 0, cancelled: false, cancelledAt: null, feeLinked: false, changes: [] }]);
    const first = await review(id, input);
    expect(first.plan).toMatchObject({ date, currencyCode: 'IDR', catalogMinorUnit: 0, currencyMinorUnit: 0,
      before, after, accounts: expect.arrayContaining([
        expect.objectContaining({ id: sourceId, account: 'BCA', before: 797500, after: 1125000 }),
        expect.objectContaining({ id: targetId, account: 'BRI', before: 250000, after: 50000 }),
        expect.objectContaining({ id: till, account: 'Laci', before: 400000, after: 272000 }),
      ]) });
    expect((await books()).cash).toBe(1447500);
    await apply(id, first.body);
    await apply(id, first.body);
    await reject(id, { ...first.body, reason: 'Alasan lain' }, true);
    await reject(id, { ...first.body, requestId: randomUUID() }, true);
    expect(await books()).toMatchObject({ cash: 1447000, difference: 0, accounts: [
      { id: sourceId, book: { balance: 1125000 } }, { id: targetId, book: { balance: 50000 } }, { id: till, book: { balance: 272000 } },
    ] });
    expect(await db.expense.findMany({ where: { businessId } })).toMatchObject([{ amount: 3000n, cashAccountId: till }]);
    await checkReports(3000, 125000);
    const undo = await review(id, cancel(1));
    expect(undo.plan).toMatchObject({ before: after, after: null, accounts: expect.arrayContaining([
      expect.objectContaining({ id: sourceId, before: 1125000, after: 1000000 }),
      expect.objectContaining({ id: till, before: 272000, after: 400000 }),
    ]) });
    await apply(id, undo.body);
    await apply(id, undo.body);
    await apply(id, first.body);
    expect(await post(initial)).toBe(id);
    await reject(id, cancel(2));
    await reject(id, change(2));
    const audit = { reason, actorName: expect.any(String), createdAt: expect.any(String) };
    const history = (await preview()).history;
    expect(history).toMatchObject([{ id, revision: 2, cancelled: true, cancelledAt: expect.any(String) }]);
    expect(history[0].changes).toHaveLength(2);
    expect(history[0].changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...audit, action: 'correct', before: expect.objectContaining(before), after: expect.objectContaining(after) }),
      expect.objectContaining({ ...audit, action: 'cancel', before: expect.objectContaining(after), after: null }),
    ]));
    expect(await books()).toMatchObject({ cash: 1450000, difference: 0, accounts: [
      { book: { balance: 1000000, entries: [] } }, { book: { balance: 50000, entries: [] } },
      { book: { balance: 400000, entries: [] } },
    ] });
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    await checkReports(0, 0);
  });

  it('adds, amends and removes only the fee, keeping a single principal and no orphan expenses', async () => {
    const id = await post({ ...transfer(), fee: 0 });
    for (const [revision, fee] of [1500, 2500, 0].entries()) {
      const input = { ...change(revision), amount: 200000, fee };
      const { body } = await review(id, input);
      await apply(id, body);
      await reject(id, { ...input, revision: revision + 1 });
      const updated = await db.internalTransfer.findUniqueOrThrow({ where: { id }, include: { feeExpense: true } });
      expect(updated).toMatchObject({ amount: 200000n, fee: BigInt(fee), revision: revision + 1,
        feeExpense: fee ? { amount: BigInt(fee), cashAccountId: sourceId } : null });
      expect(await db.expense.count({ where: { businessId } })).toBe(fee ? 1 : 0);
      expect(await books()).toMatchObject({ cash: 1050000 - fee, difference: 0,
        accounts: [{ book: { balance: 800000 - fee } }, { book: { balance: 250000 } }] });
    }
    await checkReports(0, 200000);
    const undo = await review(id, cancel(3));
    await apply(id, undo.body);
    const pair = await statements(0);
    expect((await preview()).suggestions).toMatchObject([{ ...pair, amount: 200000, fee: 0 }]);
    expect((await preview()).suggestions[0].existingId).toBeUndefined();
    await checkReports(0, 0);
  });

  it('keeps principal and fee in catalog units while previewing large balances at historical precision', async () => {
    const from = await account('USD One', 0, 'bank', 'USD');
    const to = await account('USD Two', 2000, 'bank', 'USD');
    const initial = 90071992547419990n;
    await db.openingBalance.update({ where: { id: from }, data: { amount: initial, currencyMinorUnit: 3 } });
    const id = await post({ ...transfer(), sourceId: from, targetId: to, amount: 2000, fee: 10 });
    const { plan, body } = await review(id, { ...change(), sourceId: from, targetId: to, amount: 1000, fee: 5 });
    expect(plan).toMatchObject({ currencyCode: 'USD', currencyMinorUnit: 3, catalogMinorUnit: 2,
      before: { amount: 2000, fee: 10 }, after: { amount: 1000, fee: 5 },
      accounts: expect.arrayContaining([
        expect.objectContaining({ id: from, before: String(initial - 20100n), after: String(initial - 10050n) }),
        expect.objectContaining({ id: to, before: 40000, after: 30000 }),
      ]) });
    await apply(id, body);
    expect((await call('/reports/opening-balances?currencyCode=USD')).data).toMatchObject({
      cash: String(initial + 20000n - 50n), difference: 0, currencyMinorUnit: 3,
      accounts: [{ book: { balance: String(initial - 10050n) } }, { book: { balance: 30000 } }],
    });
  });

  it('denies other owners, staff, cross-currency or late accounts and invalid or incomplete changes', async () => {
    const id = await post(transfer());
    const { body } = await review(id, change());
    const other = await shop();
    const foreign = await account('BRI', 0, 'bank', 'IDR', other.businessId);
    const usd = await account('USD1', 0, 'bank', 'USD');
    const usd2 = await account('USD2', 0, 'bank', 'USD');
    const late = await account('Baru');
    await db.openingBalance.update({ where: { id: late }, data: { date: new Date('2025-02-02') } });
    const path = correctionPath(id);
    expect((await call(path + '/preview', change(), '')).status).toBe(401);
    await reject(id, change(), false, other.owner);
    await reject(id, body, true, other.owner);
    const member = await db.businessMember.create({ data: { role: 'staff', acceptedAt: start, business: { connect: { id: businessId } },
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
    const token = jwt.sign({ sub: member.userId, businessId, membershipId: member.id, sessionVersion: 0, type: 'access' });
    expect((await call(path + '/preview', change(), token)).status).toBe(403);
    expect((await call(path, body, token)).status).toBe(403);
    for (const patch of [{ sourceId: foreign }, { targetId: foreign }, { targetId: usd }, { sourceId: usd, targetId: usd2 },
      { sourceId: late }, { targetId: sourceId }, { amount: 0 }, { amount: 1.5 }, { amount: '1' }, { fee: true }, { fee: -1 },
      { amount: Number.MAX_SAFE_INTEGER, fee: 1 }, { fee: undefined }, { sourceId: undefined }, { targetId: undefined },
      { amount: undefined }, { revision: -1 }, { revision: '0' }, { action: 'cancel' }, { date: '2025-02-02' }]) {
      await reject(id, { ...change(), ...patch });
    }
    for (const patch of [{ reason: '' }, { reason: true }, { reason: '  ' }, { reason: 'a'.repeat(501) },
      { requestId: 'bad' }, { reviewVersion: undefined }, { reviewVersion: '0'.repeat(64) }, { amount: 126000 }]) {
      await reject(id, { ...body, ...patch }, true);
    }
    expect((await preview()).history).toMatchObject([{ id, revision: 0, cancelled: false, changes: [] }]);
    expect((await books()).cash).toBe(1047500);
  });

  it('rechecks balances, revision and the WIB closing period while permitting the original retry', async () => {
    const id = await post(transfer());
    const stale = await review(id, change());
    await db.expense.create({ data: { businessId, amount: 500, cashAccountId: targetId,
      categoryType: 'other', date: end, description: 'Listrik' } });
    await reject(id, stale.body, true);
    const outdated = await review(id, cancel());
    const valid = await review(id, change());
    await apply(id, valid.body);
    await reject(id, outdated.body, true);
    await reject(id, cancel());
    const reverse = await review(id, cancel(1));
    const revise = await review(id, { ...change(1), fee: 0 });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    await reject(id, reverse.body, true);
    await reject(id, revise.body, true);
    await apply(id, valid.body);
    expect((await preview()).history).toMatchObject([{ id, revision: 1, cancelled: false, amount: 125000, fee: 3000 }]);
    expect(await books()).toMatchObject({ cash: 1046500, difference: 0 });
  });

  it.each(['principal', 'fee'])('rechecks a newly matched %s before confirming correction or cancellation', async component => {
    const id = await post(transfer());
    const amend = await review(id, change());
    const reverse = await review(id, cancel());
    if (component === 'principal') {
      const pair = await statements();
      expect(await post({ ...transfer(), ...pair, existingId: id })).toBe(id);
    } else {
      const pair = await statements(0);
      expect(await post({ ...transfer(), ...pair, existingId: id })).toBe(id);
      const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
      const { feeExpenseId } = await db.internalTransfer.findUniqueOrThrow({ where: { id } });
      const entry = await db.bankStatementEntry.create({ data: {
        businessId, currencyCode: 'IDR', currencyMinorUnit: 0, description: 'Biaya',
        account: 'BCA', accountKey: 'bca', direction: 'outgoing', reference: 'FEE', amount: 2500, date: start,
      }, include: withReceipt });
      await db.$transaction(tx => linkRecord(tx, entry, userId, {
        kind: 'expense', id: feeExpenseId!, expectedVersion: entryVersion(entry),
      }));
      const debit = await db.bankStatementEntry.findUniqueOrThrow({ where: { id: pair.outgoingId }, include: withReceipt });
      await db.$transaction(tx => linkRecord(tx, debit, userId, { reason: 'Lepas pokok', expectedVersion: entryVersion(debit) }));
    }
    await reject(id, amend.body, true);
    await reject(id, reverse.body, true);
    await reject(id, change());
    await reject(id, cancel());
    expect((await preview()).history).toMatchObject([{ id, revision: 0, paired: component === 'principal',
      feeLinked: component === 'fee', changes: [], cancelled: false }]);
    expect(await db.bankStatementEntry.count({ where: { businessId, recordId: { not: null } } })).toBe(component === 'fee' ? 1 : 2);
    expect(await books()).toMatchObject({ cash: 1047500, difference: 0 });
    await checkReports(2500, 200000);
  });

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
    expect((await call(lookup(body.requestId))).data).toEqual({ status: 'saved', transferId: id });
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
    expect((await call(lookup(link.requestId))).data).toEqual({ status: 'saved', transferId: existingId });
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

  it('never infers an excessive fee and limits both sides of a transfer to three WIB days', async () => {
    const pair = await statements(21000, new Date(end.getTime() + 1));
    expect((await preview()).suggestions).toEqual([]);
    await db.bankStatementEntry.update({ where: { id: pair.incomingId }, data: { date: end } });
    expect((await preview()).suggestions).toEqual([]);
    await db.bankStatementEntry.update({ where: { id: pair.outgoingId }, data: { amount: 200000 } });
    expect((await preview()).suggestions).toHaveLength(1);
    await db.bankStatementEntry.update({ where: { id: pair.incomingId }, data: { date: new Date('2025-02-04T16:59:59.999Z') } });
    expect((await preview()).suggestions).toMatchObject([{ ...pair, date, outgoingDate: date, incomingDate: '2025-02-04' }]);
    await db.bankStatementEntry.update({ where: { id: pair.incomingId }, data: { date: new Date('2025-02-04T17:00:00Z') } });
    expect((await preview()).suggestions).toEqual([]);
    expect([400, 409]).toContain((await call(url, { ...transfer(), ...pair, fee: 0 })).status);
  });

  const feb28 = new Date('2025-02-28T16:59:59.999Z');
  const mar01 = new Date('2025-02-28T17:00:00Z');
  const mar02 = new Date('2025-03-01T17:00:00Z');
  const closeFebruary = () => db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });

  it.each([
    [feb28, mar01, '2025-02-28', '2025-03-01'],
    [mar01, feb28, '2025-03-01', '2025-02-28'],
  ] as const)('books a new transfer once on the debit date (%s to %s) and preserves both bank dates', async (out, incoming, outgoingDate, incomingDate) => {
    const pair = await statements(2500, incoming, out);
    const dates = { date: outgoingDate, outgoingDate, incomingDate };
    const { suggestions } = await preview();
    expect(suggestions).toMatchObject([{ ...pair, ...dates, pairVersion: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    const body = { ...transfer(), ...pair, date: outgoingDate };
    expect((await call(url, body)).status).toBe(409);
    const confirmed = { ...body, pairVersion: suggestions[0].pairVersion };
    const id = await post(confirmed);
    expect(await post(confirmed)).toBe(id);
    expect((await call(url, { ...confirmed, pairVersion: '0'.repeat(64) })).status).toBe(409);
    expect(await preview()).toMatchObject({ suggestions: [], history: [{ id, paired: true, ...dates }] });
    expect(await db.expense.findMany({ where: { businessId } })).toMatchObject([{ date: new Date(outgoingDate), amount: 2500n }]);
    await verifyPaired(2500);
    await closeFebruary();
    expect(await post(confirmed)).toBe(id);
    await reject(id, cancel());
  });

  it.each([0, 2500])('preserves the earlier book date and only one fee when the debit includes %i', async fee => {
    const original = { ...transfer(), date: '2025-02-28' };
    const existingId = await post(original);
    const before = await db.expense.findMany({ where: { businessId } });
    const pair = await statements(fee, mar02, mar01);
    const dates = { date: original.date, outgoingDate: '2025-03-01', incomingDate: '2025-03-02' };
    const { suggestions } = await preview();
    expect(suggestions).toMatchObject([{ ...pair, ...dates, existingId, fee: 2500 }]);
    const body = { ...transfer(), ...pair, date: original.date, existingId, pairVersion: suggestions[0].pairVersion };
    expect((await call(url, { ...body, existingId: undefined, date: dates.outgoingDate, fee })).status).toBe(409);
    expect(await post(body)).toBe(existingId);
    expect(await post(body)).toBe(existingId);
    expect(await db.expense.findMany({ where: { businessId } })).toEqual(before);
    expect(await preview()).toMatchObject({ history: [{ ...dates, paired: true, id: existingId }] });
    if (!fee) {
      const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
      const charge = await db.bankStatementEntry.create({ data: {
        businessId, currencyCode: 'IDR', currencyMinorUnit: 0, description: 'Biaya',
        account: 'BCA', accountKey: 'bca', direction: 'outgoing', reference: 'FEE', amount: 2500, date: mar01,
      }, include: withReceipt });
      await db.$transaction(tx => linkRecord(tx, charge, userId, {
        kind: 'expense', id: before[0].id, expectedVersion: entryVersion(charge),
      }));
      expect((await preview()).history).toMatchObject([{ id: existingId, feeLinked: true }]);
    }
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(1);
    expect(await books()).toMatchObject({ cash: 1047500, difference: 0, accounts: [
      { book: { balance: 797500 }, statement: { balance: 797500, unmatched: 0 } },
      { book: { balance: 250000 }, statement: { balance: 250000, unmatched: 0 } },
    ] });
  });

  it('requires a fresh review if either statement changes and does not duplicate a later manual transfer', async () => {
    const pair = await statements(2500, mar01, feb28);
    const [first] = (await preview()).suggestions;
    expect(first).toBeDefined();
    const stale = { ...transfer(), ...pair, date: '2025-02-28', pairVersion: first.pairVersion };
    await db.bankStatementEntry.update({ where: { id: pair.incomingId }, data: { date: mar02 } });
    expect((await call(url, stale)).status).toBe(409);
    const [second] = (await preview()).suggestions;
    expect(second.pairVersion).not.toBe(first.pairVersion);
    const existingId = await post({ ...transfer(), date: '2025-03-01' });
    expect((await call(url, { ...stale, pairVersion: second.pairVersion })).status).toBe(409);
    const [third] = (await preview()).suggestions;
    expect(third).toMatchObject({ existingId, date: '2025-03-01' });
    const body = { ...stale, existingId, date: third.date, pairVersion: third.pairVersion };
    await db.bankStatementEntry.update({ where: { id: pair.outgoingId }, data: { matchVersion: { increment: 1 } } });
    expect((await call(url, body)).status).toBe(409);
    expect(await post({ ...body, pairVersion: (await preview()).suggestions[0].pairVersion })).toBe(existingId);
    await verifyPaired(2500);
  });

  it.each(['book', 'debit', 'credit'])('blocks both matching and a duplicate posting when the %s month closes', async locked => {
    const existingId = locked === 'book' ? await post({ ...transfer(), date: '2025-02-28' }) : undefined;
    const pair = await statements(2500, locked === 'credit' ? feb28 : mar02, locked === 'debit' ? feb28 : mar01);
    const [choice] = (await preview()).suggestions;
    expect(choice).toBeDefined();
    await closeFebruary();
    expect((await preview()).suggestions).toEqual([]);
    expect((await call(url, { ...transfer(), ...pair, existingId, date: choice.date, pairVersion: choice.pairVersion })).status).toBe(409);
    expect((await call(url, { ...transfer(), ...pair, date: choice.outgoingDate })).status).toBe(409);
    expect(await db.internalTransfer.count({ where: { businessId } })).toBe(existingId ? 1 : 0);
    expect(await db.bankStatementEntry.count({ where: { businessId, recordId: null } })).toBe(2);
  });

  it('does not book before either account opens or reuse a nearby transfer with a conflicting charge', async () => {
    await db.openingBalance.update({ where: { id: targetId }, data: { date: mar01 } });
    const pair = await statements(5000, mar01, feb28);
    expect((await preview()).suggestions).toEqual([]);
    await db.bankStatementEntry.update({ where: { id: pair.outgoingId }, data: { date: mar01 } });
    expect((await preview()).suggestions).toHaveLength(1);
    await post({ ...transfer(), date: '2025-03-02' });
    expect((await preview()).suggestions).toEqual([]);
    expect((await call(url, { ...transfer(), ...pair, date: '2025-03-01', fee: 5000 })).status).toBe(409);
    expect(await db.expense.count({ where: { businessId } })).toBe(1);
  });

  it('matches two later same-day statements to the earlier manual posting and locks the link with that posting', async () => {
    const existingId = await post({ ...transfer(), date: '2025-02-28' });
    const pair = await statements(2500, mar01, mar01);
    const { suggestions } = await preview();
    expect(suggestions).toMatchObject([{ ...pair, existingId, date: '2025-02-28',
      outgoingDate: '2025-03-01', incomingDate: '2025-03-01' }]);
    expect((await call(url, { ...transfer(), ...pair, date: '2025-03-01' })).status).toBe(409);
    const body = { ...transfer(), ...pair, date: '2025-02-28', existingId };
    expect((await call(url, body)).status).toBe(409);
    expect(await post({ ...body, pairVersion: suggestions[0].pairVersion })).toBe(existingId);
    await closeFebruary();
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const debit = await db.bankStatementEntry.findUniqueOrThrow({ where: { id: pair.outgoingId }, include: withReceipt });
    await expect(db.$transaction(tx => linkRecord(tx, debit, userId, {
      reason: 'Cek mutasi', expectedVersion: entryVersion(debit),
    }))).rejects.toMatchObject({ status: 409 });
    expect(await db.bankStatementEntry.count({ where: { businessId, recordId: existingId } })).toBe(2);
    await verifyPaired(2500);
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
      expect((await call(lookup(body.requestId), undefined, token)).status).toBe(403);
      expect((await call(lookup(body.requestId, 'example'), undefined, token)).status).toBe(403);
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
