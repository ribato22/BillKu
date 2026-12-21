import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Prisma } from '@prisma/client';
import type { CurrentUserData } from '../auth/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { bankHistory } from './bank-history';
import { entryVersion, withReceipt, type EntryWithReceipt } from './bank-match';
import { exactPosSources } from './bank-pos';
import { BankPosService } from './bank-pos.service';

describe('Bank deposits from register sales', () => {
  let dir: string, db: PrismaService, bank: BankPosService;
  let user: CurrentUserData, businessId: string, sessionId: string, accountId: string;
  const date = new Date('2025-02-03T17:00:00Z'); // 4 February WIB
  const first = new Date('2025-01-31T17:00:00Z');
  const shop = async () => {
    const email = randomUUID() + '@example.test';
    const row = await db.business.create({ data: { name: 'Kedai', user: { create: { email, passwordHash: 'test' } } } });
    return { businessId: row.id, userId: row.userId, email, role: 'owner' as const };
  };
  const account = (accountKey: string, opening = new Date('2024-12-01')) => db.openingBalance.create({
    data: { businessId, account: accountKey, accountKey, kind: 'bank', date: opening,
      amount: 0, currencyCode: 'IDR', currencyMinorUnit: 0 },
  });
  const deposit = (amount = 100000, extra: Partial<Prisma.BankStatementEntryUncheckedCreateInput> = {}) =>
    db.bankStatementEntry.create({ data: { businessId, reference: randomUUID(), description: 'Setoran', account: 'Bank',
      accountKey: 'bank', date, amount, currencyCode: 'IDR', currencyMinorUnit: 0, ...extra }, include: withReceipt });
  const sale = (total = 100000, extra: Partial<Prisma.POSTransactionUncheckedCreateInput> = {}) =>
    db.pOSTransaction.create({ data: { businessId, sessionId, createdAt: date, currencyCode: 'IDR', currencyMinorUnit: 0,
      paymentMethod: 'qris', receiptNumber: 'RCP-' + randomUUID(), total, subtotal: total, ...extra } });
  const choice = (entry: EntryWithReceipt, transactionIds: string[], fee = 0) => ({
    expectedVersion: entryVersion(entry), transactionIds, fee,
  });
  const confirmation = async (row: EntryWithReceipt, transactionIds: string[], fee = 0) => {
    const input = choice(row, transactionIds, fee);
    const { reviewVersion } = await bank.preview(user, row.id, input);
    return { ...input, reviewVersion, requestId: randomUUID() };
  };
  const expenses = () => db.expense.findMany({ where: { businessId } });
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-bank-pos-'));
    const datasourceUrl = 'file:' + join(dir, 'bank.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    bank = new BankPosService(db);
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    user = await shop();
    businessId = user.businessId;
    accountId = (await account('bank')).id;
    sessionId = (await db.pOSSession.create({ data: { businessId, cashierId: user.userId, cashierName: 'Pemilik' } })).id;
  });

  it('settles 100 QRIS receipts across a weekend, checks exact fees and releases every receipt on unlink', async () => {
    const row = await deposit(4965000);
    const createdAt = new Date('2025-01-03T17:00:00.000Z'); // 4 Jan WIB, 31 days before deposit
    const records = Array.from({ length: 100 }, (_, i) => ({
      id: randomUUID(), businessId, sessionId, createdAt, receiptNumber: 'RCP-20250104-' + String(i).padStart(4, '0'),
      paymentMethod: 'qris' as const, total: 50000, subtotal: 50000, currencyCode: 'IDR', currencyMinorUnit: 0,
    }));
    await db.pOSTransaction.createMany({ data: records });
    const ids = records.map(record => record.id);
    const excluded = [
      await sale(50000, { createdAt: new Date(createdAt.getTime() - 1) }),
      await sale(50000, { createdAt, paymentMethod: 'transfer' }),
      await sale(50000, { createdAt, voidedAt: date }),
      await sale(50000, { createdAt: new Date('2025-02-04T17:00:00Z') }),
    ];
    const selection = { ...choice(row, ids, 35000), qrisBatch: true };
    const range = { from: '2025-01-04', to: '2025-02-04' };
    expect(await bank.candidates(user, row.id, '', 1, 500, range)).toMatchObject({ total: 100, totalPages: 1 });
    expect(await bank.candidates(user, row.id, '0001', 1, 500, range)).toMatchObject({ total: 1 });
    for (const bad of [{ ...range, from: '2025-01-03' }, { ...range, to: '2025-02-05' }, { ...range, to: '' }]) {
      await expect(bank.candidates(user, row.id, '', 1, 500, bad)).rejects.toMatchObject({ status: 400 });
    }
    await expect(bank.preview(user, row.id, { ...selection, transactionIds: Array.from({ length: 501 }, () => randomUUID()) }))
      .rejects.toMatchObject({ status: 400 });
    const preview = await bank.preview(user, row.id, selection);
    expect(preview).toMatchObject({ gross: 5000000, fee: 35000, net: 4965000 });
    for (const bad of excluded) {
      await expect(bank.preview(user, row.id, { ...selection, transactionIds: [...ids.slice(1), bad.id] }))
        .rejects.toMatchObject({ status: 409 });
    }
    await expect(bank.preview(user, row.id, { ...selection, fee: 35001 })).rejects.toMatchObject({ status: 400 });
    const input = { ...selection, reviewVersion: preview.reviewVersion, requestId: randomUUID() };
    const linked = await bank.match(user, row.id, input);
    expect(await bank.match(user, row.id, input)).toEqual(linked);
    expect(await expenses()).toMatchObject([{ amount: 35000n }]);
    const detail = await bank.detail(user, row.id);
    expect(detail.receipts).toHaveLength(100);
    await bank.unlink(user, row.id, { expectedVersion: linked.version, reviewVersion: detail.reviewVersion,
      reason: 'Kelompok salah', requestId: randomUUID() });
    expect(await db.posBankAllocation.count({ where: { entryId: row.id } })).toBe(0);
    expect(await expenses()).toEqual([]);
  });

  it('links a net payout once and unlinks only its own fee with a private audit trail', async () => {
    const row = await deposit(149000);
    const one = await sale(100000, { createdAt: first });
    const two = await sale(50000, { paymentMethod: 'debit_card', cashAccountId: accountId });
    const ids = [one.id, two.id];
    const body = await confirmation(row, ids, 1000);
    expect(await expenses()).toHaveLength(0);
    const [saved, replay] = await Promise.all([bank.match(user, row.id, body), bank.match(user, row.id, body)]);
    expect(replay).toEqual(saved);
    expect(saved).toMatchObject({ status: 'matched', recordKind: 'pos', recordId: row.id, invoiceId: null });
    expect(await expenses()).toMatchObject([{ amount: 1000n, categoryType: 'operational', date, cashAccountId: accountId }]);
    expect((await bank.candidates(user, (await deposit()).id)).total).toBe(0);
    expect(await db.payment.count()).toBe(0);
    expect(await db.posBankAllocation.count({ where: { entryId: row.id } })).toBe(2);
    const info = await bank.detail(user, row.id);
    expect(info).toMatchObject({ gross: 150000, net: 149000, fee: 1000, closed: false });
    const unlink = { requestId: randomUUID(), expectedVersion: saved.version, reason: 'Salah setoran', reviewVersion: info.reviewVersion };
    await expect(bank.unlink(user, row.id, { ...unlink, reason: ' ' })).rejects.toMatchObject({ status: 400 });
    await expect(bank.unlink(user, row.id, { ...unlink, reviewVersion: body.reviewVersion })).rejects.toMatchObject({ status: 409 });
    const removed = await bank.unlink(user, row.id, unlink);
    expect(removed).toMatchObject({ status: 'unmatched', recordId: null });
    expect(await bank.unlink(user, row.id, unlink)).toEqual(removed);
    await expect(bank.match(user, row.id, body)).rejects.toMatchObject({ status: 409 });
    expect(await expenses()).toHaveLength(0);
    expect(await db.posBankAllocation.count({ where: { entryId: row.id } })).toBe(0);
    expect(await db.pOSTransaction.findMany({ where: { businessId } })).toEqual(expect.arrayContaining([one, two]));
    const audit = await db.$transaction(tx => bankHistory(tx, businessId, row.id, 0, 10));
    expect(audit.total).toBe(2);
    expect(audit.data[0]).toMatchObject({ reason: 'Salah setoran' });
  });

  it('restricts exact warnings and candidates to eligible receipts and converts minor units exactly', async () => {
    const row = await deposit();
    const one = await sale(10000000, { paymentMethod: 'transfer', createdAt: first, currencyMinorUnit: 2 });
    await sale(10000001, { currencyMinorUnit: 2 });
    await sale(100000, { currencyCode: 'USD' });
    await sale(100000, { currencyMinorUnit: null });
    await sale(100000, { paymentMethod: 'cash' });
    await sale(100000, { cashAccountId: (await account('other')).id });
    await sale(100000, { createdAt: new Date(first.getTime() - 1) });
    await sale(100000, { createdAt: new Date('2025-02-07T17:00:00Z') });
    await sale(0);
    const other = await shop();
    await sale(100000, { businessId: other.businessId });
    expect(await bank.candidates(user, row.id)).toMatchObject({ total: 1, receipts: [{ id: one.id, amount: 100000,
      currencyMinorUnit: 0, dayDistance: 3, date: '2025-02-01' }] });
    expect(await exactPosSources(db, row)).toMatchObject([{ id: one.id, distance: 3 }]);
    await expect(bank.candidates(other, row.id)).rejects.toMatchObject({ status: 404 });
    await expect(bank.candidates({ ...other, businessId }, row.id)).rejects.toMatchObject({ status: 403 });
    const match = await confirmation(row, [one.id]);
    const also = await deposit();
    const competing = await confirmation(also, [one.id]);
    await bank.match(user, row.id, match);
    expect(await exactPosSources(db, also)).toHaveLength(0);
    await expect(bank.match(user, also.id, competing)).rejects.toMatchObject({ status: 409 });
    expect(await expenses()).toHaveLength(0);
  });

  it('rejects stale selections, unregistered or late-opening accounts and closed periods on sale or deposit dates', async () => {
    const row = await deposit();
    const item = await sale(100000, { createdAt: first });
    const ids = [item.id];
    for (const bad of [await deposit(100000, { direction: 'outgoing' }), await deposit(100000, { accountKey: 'missing' })]) {
      expect((await bank.candidates(user, bad.id)).total).toBe(0);
      await expect(confirmation(bad, ids)).rejects.toMatchObject({ status: 409 });
    }
    const paid = await confirmation(row, ids);
    await db.openingBalance.update({ where: { id: accountId }, data: { date } });
    await expect(bank.match(user, row.id, paid)).rejects.toMatchObject({ status: 409 });
    await db.openingBalance.update({ where: { id: accountId }, data: { date: first } });
    const locked = await deposit(100000, { date: new Date('2025-01-31T00:00:00Z') });
    const old = await sale(100000, { createdAt: new Date('2025-01-31T00:00:00Z') });
    await db.openingBalance.update({ where: { id: accountId }, data: { date: new Date(0) } });
    const action = await confirmation(row, ids);
    const saved = await bank.match(user, row.id, action);
    const view = await bank.detail(user, row.id);
    const other = await deposit(100000, { date: first });
    const future = await sale(100000, { createdAt: first });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-01' } });
    await expect(confirmation(other, [old.id])).rejects.toMatchObject({ status: 409 });
    await expect(confirmation(locked, [future.id])).rejects.toMatchObject({ status: 409 });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    expect(await bank.match(user, row.id, action)).toEqual(saved);
    expect((await bank.detail(user, row.id)).closed).toBe(true);
    await expect(bank.unlink(user, row.id, { expectedVersion: saved.version, requestId: randomUUID(),
      reviewVersion: view.reviewVersion, reason: 'Cek' })).rejects.toMatchObject({ status: 409 });
  });

  it('requires distinct receipts and exact explicit fees even when precision changed', async () => {
    const row = await deposit(9900000, { currencyMinorUnit: 2 });
    const receipt = await sale();
    for (const ids of [[], [receipt.id, receipt.id], Array.from({ length: 21 }, () => randomUUID())]) {
      await expect(confirmation(row, ids, 100000)).rejects.toMatchObject({ status: 400 });
    }
    for (const fee of [0, -1, 10000, 100001, 0.2]) {
      await expect(confirmation(row, [receipt.id], fee)).rejects.toMatchObject({ status: 400 });
    }
    const fractional = await deposit(9900001, { currencyMinorUnit: 2 });
    await expect(confirmation(fractional, [receipt.id], 99999)).rejects.toMatchObject({ status: 400 });
    await bank.match(user, row.id, await confirmation(row, [receipt.id], 100000));
    expect(await expenses()).toMatchObject([{ amount: 1000n }]);
  });
});
