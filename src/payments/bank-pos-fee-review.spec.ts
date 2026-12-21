import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Prisma } from '@prisma/client';
import type { CurrentUserData } from '../auth/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { entryVersion } from './bank-match';
import { BankPosService } from './bank-pos.service';
import { BankPosFeeReviewController } from './bank-pos-fee-review.controller';

describe('QRIS fee review', () => {
  let dir: string, db: PrismaService, owner: CurrentUserData, review: BankPosFeeReviewController;
  let businessId: string, accountId: string, saleId: string;
  const date = new Date('2025-02-03T17:00:00Z'); // 4 February WIB
  const refund = (extra: Partial<Prisma.POSReturnUncheckedCreateInput> = {}) =>
    db.pOSReturn.create({ data: { businessId, transactionId: saleId, paymentMethod: 'qris', cashAccountId: accountId,
      currencyCode: 'IDR', currencyMinorUnit: 0, total: 20000, taxAmount: 0, costAmount: '0', items: '[]',
      createdAt: date, reason: 'Retur', ...extra } });

  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-fee-review-'));
    const datasourceUrl = 'file:' + join(dir, 'review.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    review = new BankPosFeeReviewController(db);
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
  }, 30000);

  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    const email = randomUUID() + '@example.test';
    const shop = await db.business.create({ data: { name: 'Kedai', user: { create: { email, passwordHash: 'test' } } } });
    businessId = shop.id;
    owner = { businessId, userId: shop.userId, email, role: 'owner' };
    const account = await db.openingBalance.create({ data: { businessId, account: 'Bank', accountKey: 'bank',
      kind: 'bank', date: new Date('2025-01-01'), amount: 0, currencyCode: 'IDR', currencyMinorUnit: 0 } });
    accountId = account.id;
    const session = await db.pOSSession.create({ data: { businessId, cashierId: owner.userId, cashierName: 'Kasir' } });
    const sale = await db.pOSTransaction.create({ data: { businessId, sessionId: session.id, createdAt: date,
      paymentMethod: 'qris', receiptNumber: 'RCP-' + randomUUID(), total: 100000, subtotal: 100000,
      currencyCode: 'IDR', currencyMinorUnit: 0 } });
    saleId = sale.id;
    const entry = await db.bankStatementEntry.create({ data: { businessId, account: 'Bank', accountKey: 'bank',
      amount: 79300, reference: 'SET-01', description: 'QRIS', date, currencyCode: 'IDR', currencyMinorUnit: 0 } });
    const bank = new BankPosService(db);
    const input = { transactionIds: [saleId], expectedVersion: entryVersion(entry), fee: 20700 };
    const { reviewVersion } = await bank.preview(owner, entry.id, input);
    await bank.match(owner, entry.id, { ...input, reviewVersion, requestId: randomUUID() });
  });

  it('flags a possible refund without changing a closed payout, then stops after a refund is linked', async () => {
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    const candidate = await refund({ createdAt: new Date('2025-01-03T17:00:00Z'), total: 2000000, currencyMinorUnit: 2 });
    const before = await db.expense.findMany({ where: { businessId } });
    expect(await review.list(owner)).toMatchObject({ meta: { total: 1 }, data: [{ reference: 'SET-01',
      date: '2025-02-04', accountId, fee: 20700, closed: true, refundCount: 1, refund: 20000, refundDate: '2025-01-04' }] });
    expect(await review.list(owner, '2')).toEqual({ meta: { total: 1 }, data: [] });
    expect(await db.expense.findMany({ where: { businessId } })).toEqual(before);
    const debit = await db.bankStatementEntry.create({ data: { businessId, account: 'Bank', accountKey: 'bank',
      amount: 20000, direction: 'outgoing', reference: 'REF', description: 'Retur', date, currencyCode: 'IDR', currencyMinorUnit: 0 } });
    await db.posRefundAllocation.create({ data: { returnId: candidate.id, kind: 'debit', entryId: debit.id } });
    expect(await review.list(owner)).toEqual({ meta: { total: 0 }, data: [] });
  });

  it('excludes wrong accounts, amounts, cancelled refunds, non-QRIS and days outside the WIB window', async () => {
    const other = await db.openingBalance.create({ data: { businessId, account: 'Bank 2', accountKey: 'bank2',
      kind: 'bank', date: new Date('2025-01-01'), amount: 0, currencyCode: 'IDR', currencyMinorUnit: 0 } });
    await refund({ cashAccountId: other.id });
    await refund({ total: 20701 });
    await refund({ cancelledAt: date });
    await refund({ paymentMethod: 'transfer' });
    await refund({ createdAt: new Date('2025-01-03T16:59:59Z') });
    await refund({ createdAt: new Date('2025-02-04T17:00:00Z') });
    expect(await review.list(owner)).toEqual({ meta: { total: 0 }, data: [] });
    await refund({ cashAccountId: null });
    expect(await review.list(owner)).toMatchObject({ meta: { total: 1 }, data: [{ closed: false, refundCount: 1 }] });
  });

  it('checks the remaining fee even after a different refund was deducted from the same deposit', async () => {
    const entry = await db.bankStatementEntry.findFirstOrThrow({ where: { businessId } });
    const first = await refund({ total: 10000 });
    await refund({ total: 10000 });
    await db.posRefundAllocation.create({ data: { returnId: first.id, kind: 'qris', entryId: entry.id } });
    await db.expense.updateMany({ where: { businessId }, data: { amount: 10700 } });
    expect(await review.list(owner)).toMatchObject({ meta: { total: 1 },
      data: [{ fee: 10700, refund: 10000, refundCount: 1 }] });
  });

  it('requires business ownership and a valid page', async () => {
    await expect(review.list({ ...owner, userId: randomUUID() })).rejects.toMatchObject({ status: 403 });
    await expect(review.list(owner, '0')).rejects.toMatchObject({ status: 400 });
  });
});
