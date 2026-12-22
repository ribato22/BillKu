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
import { linkRecord } from './bank-records';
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

  const refund = (transactionId: string, total: number, extra: Partial<Prisma.POSReturnUncheckedCreateInput> = {}) =>
    db.pOSReturn.create({ data: { businessId, transactionId, total, taxAmount: 0, costAmount: '0',
      currencyCode: 'IDR', currencyMinorUnit: 0, paymentMethod: 'qris', items: '[]', reason: 'Retur', createdAt: date, ...extra } });
  const range = { from: '2025-01-04', to: '2025-02-04' };

  it('checks a lost link and unlink without posting a fee or resurrecting a superseded settlement', async () => {
    const ticket = await sale();
    const row = await deposit(99300);
    const body = await confirmation(row, [ticket.id], 700);
    const status = () => bank.status(user, row.id, body);
    expect(await status()).toEqual({ status: 'missing' });
    expect(await expenses()).toHaveLength(0);
    const other = await shop();
    expect(await bank.status(other, row.id, body)).toEqual({ status: 'deleted' });
    await expect(bank.status({ ...other, businessId }, row.id, body)).rejects.toMatchObject({ status: 403 });
    const saved = await bank.match(user, row.id, body);
    expect(await status()).toEqual({ status: 'saved' });
    for (const patch of [{ fee: 699 }, { transactionIds: [randomUUID()] }, { requestId: randomUUID() }]) {
      expect(await bank.status(user, row.id, { ...body, ...patch })).toEqual({ status: 'changed' });
    }
    expect(await bank.match(user, row.id, body)).toEqual(saved);
    const info = await bank.detail(user, row.id);
    const unlink = { expectedVersion: saved.version, reason: 'Keliru', reviewVersion: info.reviewVersion, requestId: randomUUID() };
    expect(await bank.status(user, row.id, unlink)).toEqual({ status: 'missing' });
    expect(await expenses()).toHaveLength(1);
    await bank.unlink(user, row.id, unlink);
    expect(await bank.status(user, row.id, unlink)).toEqual({ status: 'saved' });
    expect(await bank.status(user, row.id, { ...unlink, reason: 'Berbeda' })).toEqual({ status: 'changed' });
    expect(await status()).toEqual({ status: 'changed' });
    expect(await expenses()).toHaveLength(0);
    expect(await db.auditLog.count({ where: { businessId, resourceId: row.id } })).toBe(2);
  });

  it('blocks retries for a changed preview or closed month and still confirms an earlier saved request', async () => {
    const ticket = await sale();
    const row = await deposit();
    const competing = await deposit();
    const body = await confirmation(row, [ticket.id]);
    const other = await confirmation(competing, [ticket.id]);
    const third = await deposit();
    const untouched = await confirmation(third, [(await sale()).id]);
    await bank.match(user, row.id, body);
    expect(await bank.status(user, competing.id, other)).toEqual({ status: 'changed' });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    expect(await bank.status(user, row.id, body)).toEqual({ status: 'saved' });
    expect(await bank.status(user, third.id, untouched)).toEqual({ status: 'changed' });
    await db.bankStatementEntry.delete({ where: { id: third.id } });
    expect(await bank.status(user, third.id, untouched)).toEqual({ status: 'deleted' });
  });

  it('scopes the owner queue, keeps currency precision across pages and excludes released or claimed items', async () => {
    const one = await sale(90000, { cashAccountId: accountId });
    const two = await sale(1000001, { currencyMinorUnit: 2 });
    await sale(500, { currencyCode: 'USD', currencyMinorUnit: 2 });
    await refund(one.id, 10000);
    await refund(two.id, 1, { cancelledAt: date });
    await sale(10000, { paymentMethod: 'transfer' });
    await sale(5000, { voidedAt: date });
    await sale(200, { currencyCode: null });
    const other = await shop();
    await sale(10, { businessId: other.businessId });
    await expect(bank.pending({ ...other, businessId })).rejects.toMatchObject({ status: 403 });
    await expect(bank.pending(user, 0)).rejects.toMatchObject({ status: 400 });
    const page = await bank.pending(user, 2, 1);
    expect(page.total).toBe(4);
    expect(page.rows).toHaveLength(1);
    expect(page.totals).toEqual(expect.arrayContaining([
      { currencyCode: 'IDR', currencyMinorUnit: 2, gross: 10000001, refunded: 1000000, net: 9000001 },
      { currencyCode: 'USD', currencyMinorUnit: 2, gross: 500, refunded: 0, net: 500 },
    ]));
    const row = await deposit(90000);
    await bank.match(user, row.id, await confirmation(row, [one.id]));
    expect((await bank.pending(user)).total).toBe(3);
  });

  it('never uses an unarchived closed receipt or refund even when bulk QRIS is requested', async () => {
    const old = new Date('2025-01-31T16:59:59.999Z');
    const ticket = await sale(100000, { createdAt: old });
    const returned = await refund(ticket.id, 20000, { createdAt: old });
    const row = await deposit(79300);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-01' } });
    expect(await bank.candidates(user, row.id, '', 1, 20, range)).toMatchObject({ total: 0, refundTotal: 0 });
    await expect(bank.preview(user, row.id, { ...choice(row, [ticket.id], 700), qrisBatch: true,
      reviewedRefunds: true, refundIds: [returned.id] })).rejects.toMatchObject({ status: 409 });
  });

  it('requires a QRIS review even in regular mode when a refund appears before saving', async () => {
    const row = await deposit(79300);
    const ticket = await sale();
    const input = choice(row, [ticket.id], 20700);
    const saved = await confirmation(row, input.transactionIds, input.fee);
    await refund(ticket.id, 20000);
    await expect(bank.match(user, row.id, saved)).rejects.toMatchObject({ status: 400 });
    await expect(bank.preview(user, row.id, input)).rejects.toMatchObject({ status: 400 });
    await expect(bank.preview(user, row.id, { ...input, reviewedRefunds: true })).rejects.toMatchObject({ status: 400 });
    expect(await bank.candidates(user, row.id, 'hidden')).toMatchObject({ hasEligibleRefunds: true });
    expect(await expenses()).toHaveLength(0);
    expect(await db.posBankMatch.count({ where: { entryId: row.id } })).toBe(0);
  });

  it('requires explicit review for mixed tenders and rechecks the available refunds on save', async () => {
    const ticket = await sale(80000);
    const other = await sale(20000, { paymentMethod: 'transfer' });
    const row = await deposit(99300);
    await refund(ticket.id, 10000);
    const input = choice(row, [ticket.id, other.id], 700);
    await expect(bank.preview(user, row.id, input)).rejects.toMatchObject({ status: 400 });
    const checked = { ...input, reviewedRefunds: true };
    const preview = await bank.preview(user, row.id, checked);
    await refund(ticket.id, 9000);
    await expect(bank.match(user, row.id, { ...checked, reviewVersion: preview.reviewVersion, requestId: randomUUID() }))
      .rejects.toMatchObject({ status: 409 });
    expect((await bank.preview(user, row.id, checked)).fee).toBe(700);
    const nonQris = await deposit(19500);
    expect((await bank.preview(user, nonQris.id, choice(nonQris, [other.id], 500))).fee).toBe(500);
  });

  it('takes two QRIS refunds out of the net settlement, keeping one real fee and releasing the original refunds on unlink', async () => {
    const row = await deposit(79300);
    const receipt = await sale();
    const one = await refund(receipt.id, 12000, { createdAt: first });
    const two = await refund(receipt.id, 8000);
    const ids = [one.id, two.id];
    const input = { ...choice(row, [receipt.id], 700), qrisBatch: true, refundIds: ids, reviewedRefunds: true };
    expect(await bank.candidates(user, row.id, '', 1, 1, range)).toMatchObject({
      refundTotal: 2, total: 1, totalPages: 2, refunds: [expect.any(Object)], hasEligibleRefunds: true });
    expect(await bank.candidates(user, row.id, 'invalid', 1, 20, range)).toMatchObject({
      refundTotal: 0, hasEligibleRefunds: true });
    await expect(bank.preview(user, row.id, { ...input, fee: 20700, refundIds: [], reviewedRefunds: false }))
      .rejects.toMatchObject({ status: 400 });
    await expect(bank.preview(user, row.id, { ...input, refundIds: [one.id, one.id] })).rejects.toMatchObject({ status: 400 });
    await expect(bank.preview(user, row.id, { ...input, qrisBatch: false })).rejects.toMatchObject({ status: 400 });
    const preview = await bank.preview(user, row.id, input);
    expect(preview).toMatchObject({ gross: 100000, fee: 700, refunded: 20000, net: 79300 });
    const saved = { ...input, reviewVersion: preview.reviewVersion, requestId: randomUUID() };
    const linked = await bank.match(user, row.id, saved);
    expect(await bank.match(user, row.id, saved)).toEqual(linked);
    await expect(bank.match(user, row.id, { ...saved, refundIds: [one.id] })).rejects.toMatchObject({ status: 409 });
    expect(await expenses()).toMatchObject([{ amount: 700n }]);
    const detail = await bank.detail(user, row.id);
    expect(detail).toMatchObject({ refunded: 20000, fee: 700, net: 79300, closed: false });
    const other = await deposit(79300);
    const next = await sale();
    await expect(bank.preview(user, other.id, { ...input, expectedVersion: entryVersion(other), transactionIds: [next.id] }))
      .rejects.toMatchObject({ status: 409 });
    const unlink = { expectedVersion: linked.version, reviewVersion: detail.reviewVersion, reason: 'Salah batch', requestId: randomUUID() };
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    await expect(bank.unlink(user, row.id, unlink)).rejects.toMatchObject({ status: 409 });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
    const released = await bank.unlink(user, row.id, unlink);
    expect(await bank.unlink(user, row.id, unlink)).toEqual(released);
    expect(await expenses()).toEqual([]);
    expect(await db.posRefundAllocation.count({ where: { entryId: row.id } })).toBe(0);
    expect(await db.pOSReturn.count({ where: { businessId, cancelledAt: null } })).toBe(2);
  });

  it('rechecks refund eligibility and bank reservations after preview without posting a partial fee', async () => {
    const row = await deposit(79300);
    const receipt = await sale();
    const another = await sale();
    const good = await refund(another.id, 20000);
    const disallowed = [
      await refund(receipt.id, 20000, { paymentMethod: 'transfer' }),
      await refund(receipt.id, 20000, { paymentMethod: 'cash' }),
      await refund(receipt.id, 20000, { cashAccountId: (await account('other')).id }),
      await refund(receipt.id, 20000, { createdAt: new Date('2025-01-03T16:59:59Z') }),
      await refund(receipt.id, 20000, { createdAt: new Date('2025-02-04T17:00:00Z') }),
      await refund(receipt.id, 20000, { cancelledAt: date }),
      await refund(receipt.id, 20000, { currencyCode: 'USD' }),
      await refund(receipt.id, 20000, { businessId: (await shop()).businessId }),
    ];
    const input = { ...choice(row, [receipt.id], 700), qrisBatch: true, refundIds: [good.id], reviewedRefunds: true };
    for (const bad of disallowed) {
      await expect(bank.preview(user, row.id, { ...input, refundIds: [bad.id] })).rejects.toMatchObject({ status: 409 });
    }
    const preview = await bank.preview(user, row.id, input);
    const debit = await deposit(20000, { direction: 'outgoing' });
    await db.posRefundAllocation.create({ data: { entryId: debit.id, returnId: good.id, kind: 'debit' } });
    await expect(bank.match(user, row.id, { ...input, reviewVersion: preview.reviewVersion, requestId: randomUUID() }))
      .rejects.toMatchObject({ status: 409 });
    expect(await expenses()).toEqual([]);
    expect(await db.posBankAllocation.count({ where: { entryId: row.id } })).toBe(0);
    expect((await db.bankStatementEntry.findUniqueOrThrow({ where: { id: row.id } })).matchVersion).toBe(0);
  });

  it('allows only one claim when a QRIS deposit and a debit compete for the same refund', async () => {
    const receipt = await sale();
    const returned = await refund(receipt.id, 20000);
    const incoming = await deposit(79300);
    const debit = await deposit(20000, { direction: 'outgoing' });
    const input = { ...choice(incoming, [receipt.id], 700), qrisBatch: true, refundIds: [returned.id], reviewedRefunds: true };
    const { reviewVersion } = await bank.preview(user, incoming.id, input);
    const results = await Promise.allSettled([
      bank.match(user, incoming.id, { ...input, reviewVersion, requestId: randomUUID() }),
      db.$transaction(tx => linkRecord(tx, debit, user.userId,
        { kind: 'posRefund', id: returned.id, expectedVersion: entryVersion(debit) })),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const claimed = await db.posRefundAllocation.findUniqueOrThrow({ where: { returnId: returned.id } });
    const qris = claimed.kind === 'qris';
    expect(claimed.entryId).toBe(qris ? incoming.id : debit.id);
    expect(await db.bankStatementEntry.count({ where: { businessId, recordId: { not: null } } })).toBe(1);
    expect(await expenses()).toHaveLength(qris ? 1 : 0);
    expect(await db.posBankAllocation.count({ where: { transactionId: receipt.id } })).toBe(qris ? 1 : 0);
    expect((await db.pOSReturn.findUniqueOrThrow({ where: { id: returned.id } })).total).toBe(20000n);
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
