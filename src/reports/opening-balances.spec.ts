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

describe('cash and bank opening balances over HTTP', () => {
  const jwt = new JwtService({ secret: getJwtSecret() });
  const path = '/reports/opening-balances';
  const date = '2025-02-01';
  const midnight = new Date('2025-01-31T17:00:00Z');
  let app: INestApplication, db: PrismaService, directory: string, origin: string;
  let businessId: string, owner: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-opening-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
      { code: 'KWD', name: 'Dinar', symbol: 'KD', minorUnit: 3, symbolPosition: 'prefix' },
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
      name: 'Demo', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    return { businessId: business.id, owner: jwt.sign({
      sub: business.userId, businessId: business.id, sessionVersion: 0, type: 'access',
    }) };
  }
  beforeEach(async () => { ({ businessId, owner } = await shop()); });

  async function call(url: string, body?: object, token = owner) {
    const response = await fetch(origin + url, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } });
    return { status: response.status, data: (await response.json()).data };
  }
  const opening = () => ({
    requestId: randomUUID(), kind: 'bank', account: 'Bank Utama', currencyCode: 'IDR', date, amount: 10000000,
  });
  const report = async (currency = 'IDR') => (await call(path + '?currencyCode=' + currency)).data;
  const sheet = async (currency = 'IDR') => (await call('/reports/balance-sheet?currencyCode=' + currency)).data;
  async function save(body: object) {
    const result = await call(path, body);
    expect(result.status).toBe(201);
    expect(result.data.id).toEqual(expect.any(String));
    return result.data.id as string;
  }

  it('keeps book cash distinct from statement movements, includes midnight WIB and excludes other accounts and currencies', async () => {
    const bank = await save(opening());
    await save({ ...opening(), kind: 'cash', account: 'Laci', amount: 1000000 });
    await save({ ...opening(), currencyCode: 'USD', amount: 1234 });
    const customer = await db.customer.create({ data: { name: 'Dian', businessId } });
    const invoice = await db.invoice.create({ data: { businessId, customerId: customer.id, invoiceNumber: 'IN-1',
      publicId: randomUUID(), issueDate: midnight, dueDate: midnight, status: 'paid', currencyCode: 'IDR',
      currencyMinorUnit: 0, subtotal: 250000, total: 250000, payments: { create: {
        date: midnight, amount: 250000, method: 'transfer', currencyCode: 'IDR',
      } } }, include: { payments: true } });
    const expense = await db.expense.create({ data: {
      businessId, categoryType: 'other', date: midnight, description: 'Sewa', amount: 2000000,
    } });
    const movement = { businessId, account: 'BANK UTAMA', accountKey: 'bank utama', date: midnight,
      currencyCode: 'IDR', currencyMinorUnit: 0, description: 'Mutasi', amount: 50000 };
    await db.bankStatementEntry.createMany({ data: [
      { ...movement, reference: 'A', amount: 250000, invoiceId: invoice.id, paymentId: invoice.payments[0].id },
      { ...movement, reference: 'B', amount: 2000000, direction: 'outgoing', recordKind: 'expense', recordId: expense.id },
      { ...movement, reference: 'C' },
      { ...movement, reference: 'D', date: new Date(midnight.getTime() - 1) },
      { ...movement, reference: 'E', date: new Date('2099-01-01') },
      { ...movement, reference: 'F', accountKey: 'lain', account: 'Lain' },
      { ...movement, reference: 'G', currencyCode: 'USD', currencyMinorUnit: 2, amount: 33 },
      { ...movement, reference: 'H', businessId: (await shop()).businessId },
    ] });
    const current = await report();
    expect(current).toMatchObject({ cash: 9250000, currencyCode: 'IDR', currencyMinorUnit: 0, catalogMinorUnit: 0 });
    expect(current.accounts).toHaveLength(2);
    expect(current).toMatchObject({ difference: 0, unassigned: { balance: 0, entries: [] } });
    expect(current.accounts.find((a: { id: string }) => a.id === bank).book).toMatchObject({
      balance: 8250000, entries: expect.arrayContaining([expect.objectContaining({ amount: -2000000 }), expect.objectContaining({ amount: 250000 })]),
    });
    expect(current.accounts).toContainEqual(expect.objectContaining({ id: bank, kind: 'bank', date, amount: 10000000,
      statement: expect.objectContaining({ balance: 8300000, count: 3, unmatched: 1 }) }));
    expect(await sheet()).toMatchObject({ assets: { cash: 9250000 } });
    expect(await report('USD')).toMatchObject({ cash: 1234, accounts: [{ statement: { balance: 1267, count: 1, unmatched: 1 } }] });
    expect((await call('/reports/profit-loss')).data).toMatchObject({ revenue: 250000, totalExpenses: 2000000, netProfit: -1750000 });
    expect((await call('/reports/cash-flow')).data).toMatchObject({ netCashFlow: -1750000 });
  });

  it('assigns unallocated transactions once without moving cash outside the period or business', async () => {
    const id = await save(opening());
    const before = await db.expense.create({ data: { businessId, categoryType: 'other', date: midnight,
      description: 'Listrik', amount: 75000, currencyCode: 'IDR' } });
    expect(await report()).toMatchObject({ cash: 9925000, difference: 0, unassigned: { balance: -75000,
      entries: [{ id: before.id, assignable: true }] } });
    const url = '/reports/cash-accounts/assign';
    const payload = { kind: 'expense', id: before.id, requestId: randomUUID(), cashAccountId: id };
    expect((await call(url, payload, (await shop()).owner)).status).toBe(404);
    expect((await call(url, payload)).status).toBe(201);
    expect((await call(url, payload)).status).toBe(201);
    expect((await call(url, { ...payload, requestId: randomUUID() })).status).toBe(409);
    expect((await call('/reports/cash-accounts?currencyCode=IDR')).data).toEqual([
      { kind: 'bank', currencyCode: 'IDR', date, account: 'Bank Utama', id },
    ]);
    expect(await report()).toMatchObject({ cash: 9925000, difference: 0, unassigned: { balance: 0 },
      accounts: [{ book: { balance: 9925000, entries: [{ balance: 9925000, amount: -75000 }] } }] });
    expect((await call(path, { ...opening(), id, expectedVersion: 1, account: 'Rekening lain', reason: 'Ganti bank' })).status).toBe(409);
  });

  it('assigns supplier payouts, corrections and refunds including pre-ledger purchases without duplicating cash', async () => {
    const bank = await save({ ...opening(), amount: 1000 });
    const order = await db.purchaseOrder.create({ data: { businessId, vendorName: 'Satu', orderNumber: 'PO-1', orderDate: midnight } });
    const legacy = await db.purchaseOrder.create({ data: { businessId, vendorName: 'Dua', orderNumber: 'PO-2',
      orderDate: midnight, paidAmount: 60 } });
    const supplier = (amount: number, kind: string, correctsPaymentId?: string) => db.supplierPayment.create({ data: {
      purchaseOrderId: order.id, requestId: randomUUID(), date: midnight, actorId: 'a', actorName: 'Owner', amount, kind, correctsPaymentId,
    } });
    const original = await supplier(500, 'installment');
    const corrected = await supplier(-50, 'installment_correction', original.id);
    const refund = await supplier(-100, 'supplier_refund');
    const assignments = [['supplierPayment', original.id], ['supplierRefund', refund.id], ['legacyPurchase', legacy.id]];
    expect(await report()).toMatchObject({ cash: 590, difference: 0, unassigned: { balance: -410 } });
    const url = '/reports/cash-accounts/assign';
    expect((await call(url, { kind: 'supplierPayment', id: corrected.id, cashAccountId: bank, requestId: randomUUID() })).status).toBe(409);
    for (const [kind, id] of assignments) {
      const data = { kind, id, cashAccountId: bank, requestId: randomUUID() };
      expect((await call(url, data)).status).toBe(201);
      expect((await call(url, data)).status).toBe(201);
    }
    expect(await report()).toMatchObject({ cash: 590, difference: 0, unassigned: { balance: 0, entries: [] },
      accounts: [{ book: { balance: 590 } }] });
  });

  it('unwinds the latest refund portion first across two accounts, even after partial reversal', async () => {
    const bank = await save({ ...opening(), amount: 1000 });
    const till = await save({ ...opening(), account: 'Laci', kind: 'cash', amount: 500 });
    const buyer = await db.customer.create({ data: { businessId, name: 'Budi' } });
    const doc = await db.invoice.create({ data: { businessId, customerId: buyer.id, invoiceNumber: 'INV-R', publicId: randomUUID(),
      issueDate: midnight, dueDate: midnight, status: 'paid', currencyCode: 'IDR', total: 300, currencyMinorUnit: 0, payments: {
        create: { date: midnight, amount: 300, method: 'cash', currencyCode: 'IDR', cashAccountId: till },
      } } });
    const refund = (amount: number, cashAccountId?: string) => db.salesReturn.create({ data: { businessId, cashAccountId,
      invoiceId: doc.id, returnNumber: randomUUID(), requestId: randomUUID(), publicId: randomUUID(), actorId: 'owner', reason: 'retur',
      createdAt: midnight, payloadHash: 'h', currencyCode: 'IDR', total: amount, refundAmount: amount, creditAmount: 0, remainingAfter: 0,
    } });
    const initial = await refund(100);
    const assignment = { id: initial.id, kind: 'saleRefund', requestId: randomUUID(), cashAccountId: till };
    expect((await call('/reports/cash-accounts/assign', assignment)).status).toBe(201);
    const revise = (id: string, replacementId?: string) => db.salesReturn.update({ where: { id }, data: { reversedAt: midnight, replacementId } });
    const increase = await refund(150, bank);
    await revise(initial.id, increase.id);
    expect(await report()).toMatchObject({ difference: 0, accounts: [{ book: { balance: 950 } }, { book: { balance: 700 } }] });
    const decrease = await refund(80);
    await revise(increase.id, decrease.id);
    expect(await report()).toMatchObject({ difference: 0, accounts: [{ book: { balance: 1000 } }, { book: { balance: 720 } }] });
    await revise(decrease.id);
    expect(await report()).toMatchObject({ cash: 1800, difference: 0, accounts: [{ book: { balance: 1000 } }, { book: { balance: 800 } }] });
  });

  it('rejects a cash opening cut below money already spent, but keeps a subsequent physical count authoritative', async () => {
    const original = { ...opening(), kind: 'cash', account: 'Kas', amount: 100000 };
    const id = await save(original);
    await db.expense.create({ data: { businessId, cashAccountId: id, categoryType: 'other',
      description: 'Sewa', amount: 80000, date: midnight, createdAt: midnight } });
    const correction = { ...original, id, requestId: randomUUID(), amount: 0, expectedVersion: 1, reason: 'Koreksi saldo' };
    expect((await call(path, correction)).status).toBe(409);
    expect((await report()).accounts[0]).toMatchObject({ amount: 100000, version: 1, book: { balance: 20000 } });
    await save({ ...correction, requestId: randomUUID(), amount: 80000 });
    const counts = '/reports/cash-counts/' + id;
    const count = { action: 'count', actual: 0 };
    const preview = await call(counts + '/preview', count);
    expect(preview.data).toMatchObject({ expected: 0 });
    expect((await call(counts, { ...count, requestId: randomUUID(), reviewVersion: preview.data.reviewVersion,
      reason: 'Kas sudah dihitung' })).status).toBe(201);
    await save({ ...correction, requestId: randomUUID(), expectedVersion: 2 });
    expect((await call(counts)).data).toMatchObject({ book: -80000, expected: 0 });
  });

  it('replays exact writes once, rejects stale versions and records a reason and actor for a correction', async () => {
    const body = opening();
    const [id, retry] = await Promise.all([save(body), save(body)]);
    expect(id).toBe(retry);
    expect((await call(path, { ...body, amount: 1 })).status).toBe(409);
    const account = (await report()).accounts[0];
    const edit = { ...opening(), id, expectedVersion: account.version, reason: 'Koreksi rekening koran',
      date: '2025-02-02', amount: 6000000 };
    expect((await call(path, { ...edit, reason: '  ' })).status).toBe(400);
    expect((await call(path, { ...edit, reason: true })).status).toBe(400);
    expect(await save(edit)).toBe(id);
    expect(await save(edit)).toBe(id);
    expect((await call(path, { ...edit, requestId: randomUUID(), amount: 7000000 })).status).toBe(409);
    expect(await save(body)).toBe(id);
    const result = await report();
    expect(result).toMatchObject({ cash: 6000000, accounts: [{ id, version: account.version + 1, amount: 6000000, date: edit.date }] });
    expect(result.accounts[0].history).toMatchObject([
      { amount: edit.amount, date: edit.date, reason: edit.reason, actorName: expect.any(String), createdAt: expect.any(String) },
      { amount: body.amount, date: body.date, version: account.version },
    ]);
    expect((await sheet()).assets.cash).toBe(6000000);
    expect((await call('/reports/general-ledger?to=' + body.date)).data.entries).toEqual([]);
    expect((await call('/reports/general-ledger?from=' + edit.date + '&to=' + edit.date)).data).toMatchObject({
      entries: [{ type: 'OPENING_BALANCE', reference: body.account, credit: edit.amount, debit: 0 }],
      summary: { totalCredit: edit.amount, transactionCount: 1 },
    });
  });

  it('locks both the original and proposed WIB month but permits exact delivery retries', async () => {
    const body = opening();
    const id = await save(body);
    const edit = { ...opening(), id, expectedVersion: (await report()).accounts[0].version, reason: 'Pindah tanggal' };
    const close = (closedThrough: string) => db.business.update({ where: { id: businessId }, data: { closedThrough } });
    await close('2025-01');
    expect((await call(path, { ...edit, date: '2025-01-31' })).status).toBe(409);
    await close('2025-02');
    expect((await call(path, { ...edit, date: '2025-03-01' })).status).toBe(409);
    expect((await call(path, { ...opening(), account: 'Lain' })).status).toBe(409);
    expect(await save(body)).toBe(id);
    expect(await report()).toMatchObject({ cash: body.amount, accounts: [{ date, version: edit.expectedVersion }] });
  });

  it('preserves original precision for edits and converts new accounts using current catalog digits', async () => {
    const body = { ...opening(), currencyCode: 'KWD', amount: 12345 };
    const id = await save(body);
    const before = (await report('KWD')).accounts[0];
    await db.currency.update({ where: { code: 'KWD' }, data: { minorUnit: 2 } });
    await save({ ...body, id, requestId: randomUUID(), amount: 12346, expectedVersion: before.version, reason: 'Pembulatan' });
    await save({ ...opening(), currencyCode: 'KWD', account: 'Lain', amount: 201 });
    await db.bankStatementEntry.create({ data: {
      businessId, account: body.account, accountKey: 'bank utama', date: midnight,
      currencyCode: 'KWD', currencyMinorUnit: 2, reference: 'KW1', description: 'Mutasi', amount: 7,
    } });
    const current = await report('KWD');
    expect(current).toMatchObject({ catalogMinorUnit: 2, currencyMinorUnit: 3, cash: 14356 });
    expect(current.accounts).toContainEqual(expect.objectContaining({
      id, amount: 12346, currencyMinorUnit: 3, statement: expect.objectContaining({ balance: 12416 }),
    }));
    expect(await sheet('KWD')).toMatchObject({ currencyMinorUnit: 3, assets: { cash: 14356 } });
  });

  it('rejects implicit money coercion, unknown currencies, invalid dates and normalized account duplicates', async () => {
    for (const fields of [
      { amount: true }, { amount: '1' }, { amount: [1] }, { amount: -1 }, { amount: 0.25 }, { amount: Number.MAX_SAFE_INTEGER + 1 },
      { currencyCode: 'ZZZ' }, { requestId: 'invalid' }, { date: '2025-02-29' }, { date: '2099-01-01' },
      { date: '2025-02-01T12:00:00Z' }, { account: ' ' }, { account: false }, { kind: 'card' },
    ]) expect((await call(path, { ...opening(), ...fields })).status).toBe(400);
    expect((await report()).accounts).toHaveLength(0);
    await save({ ...opening(), amount: 0 });
    expect((await call(path, { ...opening(), account: '  ＢＡＮＫ   utama  ' })).status).toBe(409);
    await save({ ...opening(), kind: 'cash', amount: 100 });
    expect((await report()).cash).toBe(100);
  });

  it('keeps combined book and statement amounts exact beyond the safe JSON integer limit', async () => {
    const amount = Number.MAX_SAFE_INTEGER;
    await save({ ...opening(), amount });
    await save({ ...opening(), kind: 'cash', amount: 2 });
    await db.bankStatementEntry.create({ data: {
      businessId, account: 'Bank Utama', accountKey: 'bank utama', date: midnight,
      currencyCode: 'IDR', currencyMinorUnit: 0, reference: '1', description: 'Mutasi', amount: 4,
    } });
    const current = await report();
    expect(current.cash).toBe('9007199254740993');
    expect(current.accounts).toContainEqual(expect.objectContaining({
      kind: 'bank', statement: expect.objectContaining({ balance: '9007199254740995' }),
    }));
    expect((await sheet()).assets.cash).toBe(current.cash);
  });

  it('restricts account reads and writes to their own business owner', async () => {
    const id = await save(opening());
    const other = await shop();
    const read = path + '?currencyCode=IDR';
    const edit = { ...opening(), id, expectedVersion: (await report()).accounts[0].version, reason: 'Koreksi', amount: 123 };
    expect((await call(read, undefined, '')).status).toBe(401);
    expect((await call(path, opening(), '')).status).toBe(401);
    expect((await call(read, undefined, other.owner)).data.accounts).toEqual([]);
    expect((await call(path, edit, other.owner)).status).toBe(404);
    for (const role of ['staff', 'admin'] as const) {
      const member = await db.businessMember.create({ data: { role, acceptedAt: midnight, business: { connect: { id: businessId } },
        user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
      const token = jwt.sign({ sub: member.userId, businessId, membershipId: member.id, sessionVersion: 0, type: 'access' });
      expect((await call(read, undefined, token)).status).toBe(403);
      expect((await call(path, edit, token)).status).toBe(403);
    }
    expect((await report()).cash).toBe(10000000);
  });
});
