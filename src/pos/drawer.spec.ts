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
import { DrawerService } from './drawer.service';
import type { DrawerChange } from './drawer-change';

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
    call('/pos/sessions/' + sessionId + '/close', { expectedVersion, closingCash, expectedTotalTx, closingReason: 'Hitung fisik' });
  const move = async (kind: string, amount: number, counterAccountId?: string) => ({
    requestId: randomUUID(), expectedVersion: (await current()).shiftVersion, kind, amount, counterAccountId,
    reason: 'Keterangan ' + kind,
  });
  const change = async (path: string, body: DrawerChange) => {
    const preview = await call(path + '/preview', body);
    expect(preview.status).toBe(201);
    return { ...body, reason: 'Salah input', requestId: randomUUID(), reviewVersion: preview.data.reviewVersion };
  };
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

  it('checks the source count, independent spending, stale review and exact retry inside the posting', async () => {
    await db.pOSSession.create({ data: { businessId: shopId, cashierId: 'second', cashierName: 'Dua',
      drawerAccountId: safe, currencyCode: 'IDR', currencyMinorUnit: 0, openingCash: 80000,
      closingCash: 10000, closedAt: new Date(Date.now() - 60000) } });
    const body = await move('in', 6000, safe);
    expect((await call(url, { ...body, amount: 15000 })).status).toBe(409);
    const review = (await call(url + '/preview', body)).data;
    expect(review).toMatchObject({ sourceVersion: expect.any(String),
      counterBalances: [{ id: safe, account: 'Brankas', before: 10000, after: 4000 }] });
    await db.expense.create({ data: { businessId: shopId, cashAccountId: safe, date: new Date(),
      currencyCode: 'IDR', amount: 4000, description: 'Bensin', categoryType: 'operational' } });
    expect((await call(url, { ...body, sourceVersion: review.sourceVersion })).status).toBe(409);
    expect((await call(url)).data).toEqual([]);
    const latest = (await call(url + '/preview', body)).data;
    const command = { ...body, sourceVersion: latest.sourceVersion };
    const saved = await call(url, command);
    expect(saved.status).toBe(201);
    expect(await call(url, command)).toEqual(saved);
    expect((await call(url, await move('in', 1, safe))).status).toBe(409);
    const path = url + '/' + saved.data.id + '/change/preview';
    const edit = { action: 'correct', revision: 0, description: 'Baru', counterAccountId: safe, amount: 6001 };
    expect((await call(path, edit)).status).toBe(409);
    expect((await call(path, { ...edit, amount: 5900 })).data.counterBalances[0]).toMatchObject({ before: 0, after: 100 });
    expect((await call(path, { ...edit, counterAccountId: await account('Kecil', 500) })).status).toBe(409);
  });

  it('shares the same invoice payment balance for a transfer and the following handover', async () => {
    await db.pOSSession.create({ data: { businessId: shopId, cashierId: 'other', cashierName: 'Pagi',
      drawerAccountId: safe, currencyCode: 'IDR', currencyMinorUnit: 0, openingCash: 80000,
      closingCash: 10000, closedAt: new Date(Date.now() - 60000) } });
    const before = await move('in', 10000, safe);
    const review = (await call(url + '/preview', before)).data;
    const date = new Date();
    const buyer = await db.customer.create({ data: { businessId: shopId, name: 'Pembeli' } });
    const invoice = await db.invoice.create({ data: { businessId: shopId, publicId: randomUUID(), invoiceNumber: 'INV-01',
      customerId: buyer.id, issueDate: date, dueDate: date,
      status: 'paid', currencyCode: 'IDR', currencyMinorUnit: 0, total: 7000 } });
    await db.payment.create({ data: { invoiceId: invoice.id, method: 'cash', cashAccountId: safe, date,
      currencyCode: 'IDR', amount: 7000 } });
    expect((await call(url, { ...before, sourceVersion: review.sourceVersion })).status).toBe(409);
    const handover = async () => (await call('/pos/sessions/handover?drawerAccountId=' + safe)).data;
    expect((await handover()).expectedOpeningCash).toBe(17000);
    const incoming = await move('in', 17000, safe);
    expect((await call(url, incoming)).status).toBe(201);
    expect((await handover()).expectedOpeningCash).toBe(0);
    expect((await call(url, await move('in', 1, safe))).status).toBe(409);
  });

  it('prevents two active shifts from spending the same cash and counts the transfer fee once', async () => {
    const member = await db.businessMember.create({ data: {
      business: { connect: { id: shopId } }, role: 'supervisor', acceptedAt: new Date(),
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    const token = jwt.sign({ sub: member.userId, businessId: shopId, membershipId: member.id, sessionVersion: 0, type: 'access' });
    const shift = (await call('/pos/sessions/open', { drawerAccountId: await account('Laci B', 0), openingCash: 0 }, token)).data;
    const otherUrl = '/pos/sessions/' + shift.id + '/drawer';
    const fee = await db.expense.create({ data: { businessId: shopId, date: new Date(), amount: 200,
      categoryType: 'operational', description: 'Biaya', currencyCode: 'IDR', cashAccountId: safe } });
    await db.internalTransfer.create({ data: { businessId: shopId, requestId: randomUUID(), payloadHash: 'test',
      actorId: 'owner', sourceId: safe, targetId: bank, amount: 10000, fee: 200, feeExpenseId: fee.id,
      currencyCode: 'IDR', date: new Date() } });
    const body = await move('in', 69800, safe);
    const other = { ...body, expectedVersion: shift.shiftVersion, requestId: randomUUID() };
    const first = (await call(url + '/preview', body)).data;
    const second = (await call(otherUrl + '/preview', other, token)).data;
    expect(first.counterBalances[0]).toMatchObject({ before: 69800, after: 0 });
    expect(second).toEqual({ sourceVersion: expect.any(String) });
    const attempts = await Promise.all([call(url, { ...body, sourceVersion: first.sourceVersion }),
      call(otherUrl, { ...other, sourceVersion: second.sourceVersion }, token)]);
    expect(attempts.map(a => a.status).sort()).toEqual([201, 409]);
    expect(await db.pOSDrawerMovement.count({ where: { businessId: shopId } })).toBe(1);
    const books = (await call('/reports/opening-balances?currencyCode=IDR')).data;
    expect(books.accounts.find((a: { id: string }) => a.id === safe).book.balance).toBe(0);
  });

  it('uses ledger funds before the first count and protects spent proceeds from a cancellation', async () => {
    const cash = await account('Kas kecil', 0);
    expect((await call(url, await move('in', 1, cash))).status).toBe(409);
    const row = (await call(url, await move('out', 3000, cash))).data;
    const path = url + '/' + row.id + '/change';
    const cancel = await change(path, { action: 'cancel', revision: 0 });
    await db.expense.create({ data: { businessId: shopId, cashAccountId: cash, date: new Date(),
      currencyCode: 'IDR', amount: 1, description: 'Biaya', categoryType: 'operational' } });
    expect((await call(path, cancel)).status).toBe(409);
    expect((await call(path + '/preview', { action: 'cancel', revision: 0 })).status).toBe(409);
    expect((await call(url, await move('in', 2999, cash))).status).toBe(201);
    expect((await call(url, await move('in', 1, cash))).status).toBe(409);
  });

  it('reconciles a bank deposit between shifts once and preserves both counts and the verified breakdown', async () => {
    await db.pOSSession.update({ where: { id: sessionId }, data: { openingCash: 500000 } });
    expect((await close((await current()).shiftVersion, 500000)).status).toBe(201);
    const transfer = await db.internalTransfer.create({ data: {
      requestId: randomUUID(), businessId: shopId, payloadHash: 'test', actorId: 'owner',
      sourceId: drawer, targetId: bank, amount: 400000, date: new Date(), currencyCode: 'IDR',
    } });
    const query = '/pos/sessions/handover?drawerAccountId=' + drawer;
    const preview = (await call(query)).data;
    expect(preview).toMatchObject({ closingCash: 500000, expectedOpeningCash: 100000, handoverVersion: expect.any(String),
      handoverEntries: [{ kind: 'out', amount: 400000, date: jakartaDateKey(transfer.date) }] });
    const open = { openingCash: 100000, drawerAccountId: drawer, previousSessionId: sessionId };
    expect((await call('/pos/sessions/open', open)).status).toBe(409);
    const confirmed = { ...open, handoverVersion: preview.handoverVersion };
    expect((await call('/pos/sessions/open', { ...confirmed, openingCash: 90000 })).status).toBe(400);
    const next = (await call('/pos/sessions/open', confirmed)).data;
    expect(next).toMatchObject({ previousCash: 500000, expectedOpeningCash: 100000, openingDifference: 0,
      openingCash: 100000, expectedCash: 100000, handoverEntries: preview.handoverEntries });
    expect((await call('/pos/sessions/' + next.id + '/close', { closingCash: 100000 })).data.needsReview).toBe(false);
    expect((await call(query)).data).toEqual({ id: next.id, closingCash: 100000, closedAt: expect.any(String) });
    expect(await db.internalTransfer.count({ where: { businessId: shopId } })).toBe(1);
    await db.internalTransfer.update({ where: { id: transfer.id }, data: { cancelledAt: new Date() } });
    expect((await call('/pos/sessions')).data[0]).toMatchObject({ openingDifference: 0, handoverEntries: preview.handoverEntries });
  });

  it('invalidates changed or cancelled intershift entries, includes fees once, and ignores old or future expenses', async () => {
    await call(url, await move('expense', 1000));
    expect((await close((await current()).shiftVersion, 9000)).status).toBe(201);
    const query = '/pos/sessions/handover?drawerAccountId=' + drawer;
    const start = (handoverVersion: string) => call('/pos/sessions/open', {
      openingCash: 8300, drawerAccountId: drawer, previousSessionId: sessionId, handoverVersion, openingReason: 'Periksa uang koin',
    });
    const makeExpense = (amount: number, date = new Date()) => db.expense.create({ data: { businessId: shopId, date,
      categoryType: 'operational', description: 'Private expense', currencyCode: 'IDR', amount, cashAccountId: drawer } });
    await makeExpense(99999, new Date('2024-05-01'));
    await makeExpense(99999, new Date('2099-05-01'));
    const transfer = await db.internalTransfer.create({ data: {
      requestId: randomUUID(), businessId: shopId, payloadHash: 'test', actorId: 'owner',
      sourceId: drawer, targetId: bank, amount: 2000, date: new Date(), currencyCode: 'IDR',
      fee: 200, feeExpenseId: (await makeExpense(200)).id,
    } });
    const first = (await call(query)).data;
    expect(first.expectedOpeningCash).toBe(6800);
    await db.internalTransfer.update({ where: { id: transfer.id }, data: { revision: { increment: 1 }, amount: 2500 } });
    expect((await start(first.handoverVersion)).status).toBe(409);
    const changed = (await call(query)).data;
    await db.internalTransfer.update({ where: { id: transfer.id }, data: { cancelledAt: new Date(), feeExpenseId: null } });
    await db.expense.delete({ where: { id: transfer.feeExpenseId! } });
    expect((await start(changed.handoverVersion)).status).toBe(409);
    await db.internalTransfer.create({ data: {
      requestId: randomUUID(), businessId: shopId, payloadHash: 'test', actorId: 'owner',
      sourceId: safe, targetId: drawer, amount: 500, date: new Date(), currencyCode: 'IDR',
    } });
    await makeExpense(1100);
    const last = (await call(query)).data;
    expect(JSON.stringify(last)).not.toContain('Private expense');
    expect((await start(last.handoverVersion)).data).toMatchObject({ openingDifference: -100, expectedOpeningCash: 8400 });
  });

  it('counts the other drawer’s incoming and outgoing legs once, including corrections and cancellations', async () => {
    expect((await close((await current()).shiftVersion)).status).toBe(201);
    const other = (await call('/pos/sessions/open', { drawerAccountId: safe, openingCash: 80000 })).data;
    const moves = '/pos/sessions/' + other.id + '/drawer';
    const preview = async (id = drawer) => (await call('/pos/sessions/handover?drawerAccountId=' + id)).data;
    const deposit = await move('out', 5000, drawer);
    const sent = await call(moves, deposit);
    expect(sent.status).toBe(201);
    expect((await call(moves, deposit)).data.id).toBe(sent.data.id);
    const first = await preview();
    expect(first).toMatchObject({ closingCash: 10000, expectedOpeningCash: 15000,
      handoverEntries: [{ kind: 'in', amount: 5000, interDrawer: true }] });
    expect(JSON.stringify(first)).not.toMatch(/Keterangan|Brankas/);
    const sentPath = moves + '/' + sent.data.id + '/change';
    expect((await call(sentPath, await change(sentPath, {
      action: 'correct', revision: 0, amount: 4000, counterAccountId: drawer, description: 'Rincian pribadi',
    }))).status).toBe(201);
    const corrected = await preview();
    expect(corrected.expectedOpeningCash).toBe(14000);
    const received = await call(moves, await move('in', 3000, drawer));
    expect(received.status).toBe(201);
    const both = await preview();
    expect(both.expectedOpeningCash).toBe(11000);
    expect(both.handoverEntries).toHaveLength(2);
    expect(both.handoverEntries).toContainEqual(expect.objectContaining({ kind: 'out', amount: 3000, interDrawer: true }));
    const receivedPath = moves + '/' + received.data.id + '/change';
    expect((await call(receivedPath, await change(receivedPath, { action: 'cancel', revision: 0 }))).status).toBe(201);
    expect(await current()).toMatchObject({ expectedCash: 76000 });
    expect((await call('/pos/sessions/' + other.id + '/close', { closingCash: 76000 })).status).toBe(201);
    expect(await preview(safe)).toEqual({ id: other.id, closingCash: 76000, closedAt: expect.any(String) });
    const start = (handoverVersion: string) => call('/pos/sessions/open', {
      drawerAccountId: drawer, openingCash: 14000, previousSessionId: sessionId, handoverVersion,
    });
    for (const outdated of [first, both]) expect((await start(outdated.handoverVersion)).status).toBe(409);
    const final = await preview();
    expect(final).toEqual(corrected);
    const next = (await start(final.handoverVersion)).data;
    expect(next).toMatchObject({ expectedCash: 14000, openingDifference: 0, cashIn: 0, cashOut: 0,
      handoverEntries: [{ kind: 'in', amount: 4000, interDrawer: true }] });
    expect(JSON.stringify(next)).not.toContain('Rincian pribadi');
    expect(await db.internalTransfer.count({ where: { businessId: shopId, cancelledAt: null } })).toBe(1);
  });

  it('requires the preceding count from this drawer and reasons for both handover and closing gaps', async () => {
    const open = '/pos/sessions/open';
    const prior = (await current()).shiftVersion;
    const closePath = '/pos/sessions/' + sessionId + '/close';
    expect((await call(closePath, { expectedVersion: prior })).status).toBe(400);
    expect((await call(closePath, { closingCash: 9500, closingReason: '    ' })).status).toBe(400);
    const closed = await call(closePath, { closingCash: 9500, expectedVersion: prior, expectedTotalTx: 0, closingReason: 'Salah kembalian' });
    expect(closed.data).toMatchObject({ difference: -500, needsReview: true, closingReason: 'Salah kembalian' });
    const previous = (await call('/pos/sessions/handover?drawerAccountId=' + drawer)).data;
    expect(previous).toEqual({ id: sessionId, closingCash: 9500, closedAt: expect.any(String) });
    expect((await call('/pos/sessions/handover?drawerAccountId=' + safe)).data).toBeNull();
    const input = { openingCash: 9300, drawerAccountId: drawer };
    expect((await call(open, input)).status).toBe(409);
    expect((await call(open, { ...input, previousSessionId: sessionId })).status).toBe(400);
    const next = (await call(open, { ...input, previousSessionId: sessionId, openingReason: 'Hitung ulang' })).data;
    expect(next).toMatchObject({ openingDifference: -200, previousCash: 9500, openingReason: 'Hitung ulang', expectedCash: 9300 });
    const count = { closingCash: 9300, expectedTotalTx: 0, expectedVersion: next.shiftVersion };
    expect((await call('/pos/sessions/' + next.id + '/close', count)).data).toMatchObject({ difference: 0, needsReview: true });
    expect((await call(open, { ...input, previousSessionId: sessionId, openingReason: 'Basi' })).status).toBe(409);
    expect((await call(open, { ...input, previousSessionId: next.id })).data).toMatchObject({ openingDifference: 0 });
    expect(await db.internalTransfer.count({ where: { businessId: shopId } })).toBe(0);
    expect(await db.expense.count({ where: { businessId: shopId } })).toBe(0);
  });

  it('binds owner review to the counted session and invalidates it on a subsequent drawer correction', async () => {
    const staff = await db.businessMember.create({ data: {
      business: { connect: { id: shopId } }, role: 'supervisor', acceptedAt: new Date(),
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    const token = jwt.sign({ sub: staff.userId, businessId: shopId, membershipId: staff.id, sessionVersion: 0, type: 'access' });
    const row = (await call(url, await move('expense', 1500))).data;
    const path = url + '/' + row.id + '/change';
    const review = '/pos/sessions/' + sessionId + '/review';
    const recorded = { closingCash: 8400, closingReason: 'Koin jatuh', expectedVersion: (await current()).shiftVersion, expectedTotalTx: 0 };
    const note = { reason: 'Selisih diperiksa pemilik', requestId: randomUUID(), expectedVersion: recorded.expectedVersion };
    expect((await call(review, note)).status).toBe(409);
    const closed = await call('/pos/sessions/' + sessionId + '/close', recorded);
    expect(closed.data).toMatchObject({ difference: -100, needsReview: true });
    expect((await call(review, note, token)).status).toBe(403);
    expect((await call(review, note, (await shop()).owner)).status).toBe(404);
    expect((await call(review, { ...note, reason: ' ' })).status).toBe(400);
    const reviewed = (await call(review, note)).data;
    expect(reviewed).toMatchObject({ review: { reason: note.reason, actorName: expect.any(String) }, needsReview: false });
    expect((await call(review, note)).data.review).toEqual(reviewed.review);
    expect((await call(review, { ...note, reason: 'Ganti' })).status).toBe(409);
    expect((await call(review, { ...note, requestId: randomUUID() })).status).toBe(409);
    const edit = await change(path, { action: 'correct', amount: 1000, revision: 0, description: 'Biaya' });
    expect((await call(path, edit)).status).toBe(201);
    const updated = (await call('/pos/sessions')).data[0];
    expect(updated).toMatchObject({ openingCash: 10000, closingCash: 8400, difference: -600, review: null, needsReview: true });
    expect((await call(review, { ...note, requestId: randomUUID() })).status).toBe(409);
    expect((await call(review, note)).data.needsReview).toBe(true);
    expect((await call(review, { ...note, expectedVersion: updated.shiftVersion, requestId: randomUUID() })).data.needsReview).toBe(false);
    expect(await db.auditLog.count({ where: { businessId: shopId, resource: 'pos-shift-review' } })).toBe(2);
    expect(await db.expense.count({ where: { businessId: shopId } })).toBe(1);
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

  it('corrects and cancels one drawer expense without changing the counted cash or duplicating its original request', async () => {
    const input = await move('expense', 9000);
    const initial = await call(url, input);
    const { id, expenseId } = initial.data;
    const path = url + '/' + id + '/change';
    const body: DrawerChange = { action: 'correct', revision: 0, amount: 900, description: 'Parkir' };
    const draft = await change(path, body);
    expect((await call(path, { ...draft, reason: ' ' })).status).toBe(400);
    expect((await close((await current()).shiftVersion, 9100)).status).toBe(201);
    expect((await call(path, draft)).status).toBe(409);
    const edit = await change(path, body);
    const [first, retry] = await Promise.all([call(path, edit), call(path, edit)]);
    expect(first).toMatchObject({ status: 201, data: {
      before: { amount: 9000 }, after: { amount: 900, description: 'Parkir' },
      expectedBefore: 1000, expectedAfter: 9100, differenceBefore: 8100, differenceAfter: 0,
    } });
    expect(retry).toEqual(first);
    expect((await call(path, { ...edit, amount: 100 })).status).toBe(409);
    expect((await call(path, { ...edit, requestId: randomUUID() })).status).toBe(409);
    expect((await call('/pos/sessions')).data[0]).toMatchObject({ cashExpense: 900, closingCash: 9100, difference: 0 });
    expect(await db.expense.findMany({ where: { businessId: shopId } })).toMatchObject([
      { id: expenseId, description: 'Parkir', amount: 900n, cashAccountId: drawer },
    ]);
    const profit = async () => (await call('/reports/profit-loss?currencyCode=IDR')).data;
    expect(await profit()).toMatchObject({ totalExpenses: 900, netProfit: -900 });
    const cancel = await change(path, { action: 'cancel', revision: 1 });
    const cancelled = await call(path, cancel);
    expect(cancelled).toMatchObject({ status: 201, data: { after: null, expectedAfter: 10000, differenceAfter: -900 } });
    expect((await call('/pos/sessions')).data[0]).toMatchObject({ cashExpense: 0, closingCash: 9100, difference: -900 });
    expect(await db.expense.count({ where: { businessId: shopId } })).toBe(0);
    expect(await profit()).toMatchObject({ totalExpenses: 0, netProfit: 0 });
    expect((await call(url)).data).toMatchObject([{
      id, revision: 2, cancelledAt: expect.any(String), original: { amount: 9000, description: input.reason },
      history: [{ action: 'cancel', requestId: cancel.requestId, reason: cancel.reason, actorName: expect.any(String) },
        { action: 'correct', requestId: edit.requestId, before: { amount: 9000 }, after: { amount: 900 } }],
    }]);
    expect((await call(path + '/preview', { action: 'cancel', revision: 2 })).status).toBe(409);
    await db.business.update({ where: { id: shopId }, data: { closedThrough: '2999-01' } });
    expect(await call(url, input)).toEqual(initial);
    expect(await call(path, edit)).toEqual(first);
    expect(await call(path, cancel)).toEqual(cancelled);
  });

  it('corrects both transfer legs in place, rejects stale drawer totals and preserves linked bank records', async () => {
    const target = await account('Bank 2', 0, 'bank');
    const initial = (await call(url, await move('deposit', 3000, bank))).data;
    const path = url + '/' + initial.id + '/change';
    const body: DrawerChange = { action: 'correct', revision: 0, amount: 2500, description: 'Setoran kedua', counterAccountId: target };
    const stale = await change(path, body);
    expect((await call(url, await move('out', 1000, safe))).status).toBe(201);
    expect((await call(path, stale)).status).toBe(409);
    const before = await current();
    const edit = await change(path, body);
    const match = await db.bankStatementEntry.create({ data: {
      businessId: shopId, currencyCode: 'IDR', currencyMinorUnit: 0, amount: 3000, account: 'Bank', accountKey: 'bank',
      reference: 'BANK-1', description: 'Setoran', date: new Date(), recordKind: 'internalIn', recordId: initial.transferId,
    } });
    expect((await call(path, edit)).status).toBe(409);
    expect((await call(path + '/preview', { action: 'cancel', revision: 0 })).status).toBe(409);
    await db.bankStatementEntry.update({ where: { id: match.id }, data: { recordId: null, recordKind: null } });
    expect((await call(path, await change(path, body))).data).toMatchObject({ before: { counterAccountId: bank },
      after: { counterAccountId: target, counterName: 'Bank 2' }, expectedBefore: 6000, expectedAfter: 6500 });
    expect((await close(before.shiftVersion)).status).toBe(409);
    const transfer = () => db.internalTransfer.findUniqueOrThrow({ where: { id: initial.transferId } });
    expect(await transfer()).toMatchObject({ sourceId: drawer, targetId: target, amount: 2500n, revision: 1 });
    const balances = async () => (await call('/reports/opening-balances?currencyCode=IDR')).data;
    const changed = await balances();
    expect(changed).toMatchObject({ cash: 90000, difference: 0 });
    for (const [key, balance] of [[drawer, 6500], [bank, 0], [target, 2500], [safe, 81000]]) {
      expect(changed.accounts.find((a: { id: string }) => a.id === key).book.balance).toBe(balance);
    }
    const cancel = await change(path, { action: 'cancel', revision: 1 });
    expect((await call(path, cancel)).status).toBe(201);
    expect(await transfer()).toMatchObject({ cancelledAt: expect.any(Date), revision: 2 });
    expect(await current()).toMatchObject({ cashDeposit: 0, cashOut: 1000, expectedCash: 9000 });
    expect((await balances()).accounts.find((a: { id: string }) => a.id === target).book.balance).toBe(0);
  });

  it('protects a reviewed shift from same-amount edits and disallows conflicting and cross-business changes', async () => {
    const incoming = (await call(url, await move('in', 5000, safe))).data;
    const path = url + '/' + incoming.id + '/change';
    const other = await shop();
    const foreign = await account('Brankas lain', 1000, 'cash', 'IDR', other.shopId);
    const body: DrawerChange = { action: 'correct', revision: 0, amount: 5000, description: 'Dana pagi', counterAccountId: safe };
    expect((await call(path + '/preview', body, other.owner)).status).toBe(404);
    for (const patch of [{ counterAccountId: foreign }, { counterAccountId: drawer }, { description: '' },
      { amount: 0 }, { amount: 0.5 }, { action: 'cancel' }, { action: 'bad' }, { revision: '0' }, { kind: 'expense' }]) {
      expect((await call(path + '/preview', { ...body, ...patch })).status).toBe(400);
    }
    const first = await current();
    expect((await call(path, await change(path, body))).status).toBe(201);
    expect((await close(first.shiftVersion)).status).toBe(409);
    expect((await call(url, await move('expense', 12500))).status).toBe(201);
    expect((await call(path + '/preview', { action: 'cancel', revision: 1 })).status).toBe(409);
    expect((await call(path + '/preview', { ...body, amount: 1000, revision: 1 })).status).toBe(409);
    const draft = await change(path, { ...body, amount: 4000, revision: 1 });
    await db.business.update({ where: { id: shopId }, data: { closedThrough: '2999-01' } });
    expect((await call(path, draft)).status).toBe(409);
    expect(await current()).toMatchObject({ cashIn: 5000, expectedCash: 2500 });
  });

  it('lets only the owner correct a supervisor posting and keeps the private audit history out of staff responses', async () => {
    const member = await db.businessMember.create({ data: {
      business: { connect: { id: shopId } }, role: 'supervisor', acceptedAt: new Date(),
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    const token = jwt.sign({ sub: member.userId, businessId: shopId, membershipId: member.id, sessionVersion: 0, type: 'access' });
    const shift = (await call('/pos/sessions/open', { drawerAccountId: safe, openingCash: 80000 }, token)).data;
    const list = '/pos/sessions/' + shift.id + '/drawer';
    const item = (await call(list, { ...await move('deposit', 1000, bank), expectedVersion: shift.shiftVersion }, token)).data;
    const path = list + '/' + item.id + '/change';
    const action: DrawerChange = { action: 'cancel', revision: 0 };
    expect((await call(path + '/preview', action, token)).status).toBe(403);
    const cancel = await change(path, action);
    expect((await call(path, cancel, token)).status).toBe(403);
    expect((await call(path, cancel)).status).toBe(201);
    const staff = (await call(list, undefined, token)).data[0];
    expect(staff).toMatchObject({ revision: 1, cancelledAt: expect.any(String) });
    expect(staff).not.toHaveProperty('history');
    expect(JSON.stringify(staff)).not.toContain(cancel.reason);
    expect((await call(path, cancel, token)).status).toBe(403);
  });

  it('does not silently amend a different active drawer or an expense that changed outside POS', async () => {
    const initial = (await call(url, await move('expense', 7000))).data;
    const path = url + '/' + initial.id + '/change';
    expect((await close((await current()).shiftVersion, 3000)).status).toBe(201);
    const draft = await change(path, { action: 'cancel', revision: 0 });
    const next = await db.pOSSession.create({ data: { businessId: shopId, cashierId: 'second', cashierName: 'Dua',
      drawerAccountId: drawer, currencyCode: 'IDR', currencyMinorUnit: 0, openingCash: 3000 } });
    expect((await call(path, draft)).status).toBe(409);
    await db.pOSSession.update({ where: { id: next.id }, data: { closingCash: 3000, closedAt: new Date() } });
    await db.expense.update({ where: { id: initial.expenseId }, data: { amount: 5000 } });
    expect((await call(path, draft)).status).toBe(409);
    expect((await call(url)).data).toEqual([initial]);
    expect(await db.expense.findUnique({ where: { id: initial.expenseId } })).toMatchObject({ amount: 5000n });
  });

  it('rolls back the drawer and transfer when the audit history cannot be saved, then retries exactly once', async () => {
    const { id, transferId } = (await call(url, await move('out', 1000, safe))).data;
    const path = url + '/' + id + '/change';
    const edit = await change(path, { action: 'correct', revision: 0, amount: 3000, counterAccountId: safe, description: 'Arsip' });
    const service = app.get(DrawerService);
    const user = { businessId: shopId, userId: jwt.verify(owner).sub, email: 'test@example.test' };
    await db.$executeRawUnsafe("CREATE TRIGGER fail_register_change BEFORE INSERT ON audit_logs WHEN NEW.resource='pos-drawer' AND NEW.action='correct' BEGIN SELECT RAISE(ABORT, 'test'); END");
    try {
      await expect(service.change(user, sessionId, id, edit)).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_register_change');
    }
    expect(await db.internalTransfer.findUnique({ where: { id: transferId } })).toMatchObject({ amount: 1000n, revision: 0 });
    expect(await current()).toMatchObject({ cashOut: 1000, expectedCash: 9000 });
    expect((await call(path, edit)).status).toBe(201);
    expect(await current()).toMatchObject({ cashOut: 3000, expectedCash: 7000 });
    expect(await db.auditLog.count({ where: { businessId: shopId, resource: 'internal-transfer', action: 'correct' } })).toBe(1);
  });
});
