import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CurrentUserData } from '../auth/decorators';
import { PosService } from '../pos/pos.service';
import { ExpensesService } from '../expenses/expenses.service';
import { entryVersion, withReceipt } from '../payments/bank-match';
import { linkRecord, matchingRecords } from '../payments/bank-records';
import { bankHistory } from '../payments/bank-history';
import { depositSources } from '../payments/bank-source';
import { PrismaService } from '../prisma/prisma.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { MonthlyCloseService } from './monthly-close.service';
import { OpeningBalancesService } from './opening-balances.service';
import { ReportsService } from './reports.service';

describe('POS in cash books, historical balances and month-end', () => {
  let directory: string, db: PrismaService, reports: ReportsService, books: OpeningBalancesService, close: MonthlyCloseService;
  let user: CurrentUserData, sessionId: string, pos: PosService;
  const last = new Date('2025-01-31T16:59:59.999Z'), next = new Date('2025-01-31T17:00:00Z');
  const month = '2025-01';

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-pos-books-'));
    const datasourceUrl = 'file:' + join(directory, 'fixture.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    pos = new PosService(db);
    reports = new ReportsService(db, new ReceivablesService(db));
    books = new OpeningBalancesService(db, reports);
    close = new MonthlyCloseService(db, reports);
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function shop() {
    const email = randomUUID() + '@example.test';
    const business = await db.business.create({ data: { name: 'Toko', user: { create: { email, passwordHash: 'test' } } } });
    const session = await pos.openSession(business.id, { cashierId: business.userId, cashierName: 'Owner', openingCash: 35000 });
    return { user: { businessId: business.id, userId: business.userId, email }, sessionId: session.id };
  }
  beforeEach(async () => { ({ user, sessionId } = await shop()); });

  const opening = (account: string, date = '2025-01-01') => books.save(user, {
    requestId: randomUUID(), account, date, kind: 'cash', currencyCode: 'IDR', amount: 1000,
  });
  const sale = (fields: {
    sessionId?: string; businessId?: string; currencyCode?: string | null; currencyMinorUnit?: number | null;
    cashAccountId?: string; total?: number; taxAmount?: number; createdAt?: Date;
  } = {}) => {
    const total = fields.total ?? 110, subtotal = total - (fields.taxAmount ?? 10);
    return db.pOSTransaction.create({ data: {
      businessId: user.businessId, sessionId, receiptNumber: 'RCP-' + randomUUID(), createdAt: last,
      total, subtotal, taxAmount: 10, cashReceived: 200, changeAmount: 200 - total,
      items: { create: { productName: 'Teh', qty: 1, unitPrice: subtotal, amount: subtotal, costAmount: '40' } },
      currencyCode: 'IDR', currencyMinorUnit: 0, ...fields,
    } });
  };

  it('warns about an unlinked noncash sale, then attributes it and locks the linked sale and fee across WIB month end', async () => {
    const { businessId } = user;
    const account = await books.save(user, { requestId: randomUUID(), account: 'Bank Rona', date: '2025-01-01',
      kind: 'bank', currencyCode: 'IDR', amount: 0 });
    const { accountKey } = await db.openingBalance.findUniqueOrThrow({ where: { id: account.id } });
    const row = (reference: string, amount: number, direction = 'incoming') => db.bankStatementEntry.create({ data: {
      businessId, account: 'Bank Rona', accountKey, date: next, direction, amount, reference, description: 'Testing',
      currencyCode: 'IDR', currencyMinorUnit: 0,
    }, include: withReceipt });
    const first = await sale();
    const statement = await row('EQUAL', 110);
    expect(await depositSources(db, statement)).toBeUndefined();
    await db.pOSTransaction.update({ where: { id: first.id }, data: { paymentMethod: 'qris' } });
    expect(await depositSources(db, statement)).toMatchObject({ records: [{ kind: 'pos', label: expect.stringContaining(first.receiptNumber) }] });
    const second = await sale({ cashAccountId: account.id, createdAt: next, total: 70 });
    await db.pOSTransaction.update({ where: { id: second.id }, data: { paymentMethod: 'debit_card' } });
    const fee = await db.expense.create({ data: { businessId, amount: 5, description: 'Biaya', currencyCode: 'IDR',
      categoryType: 'operational', date: next, cashAccountId: account.id } });
    const payout = await row('COMBINED', 175);
    const match = await db.bankStatementEntry.update({ where: { id: payout.id }, data: {
      recordId: payout.id, recordKind: 'pos', posMatch: { create: { feeExpenseId: fee.id,
        allocations: { create: [{ transactionId: first.id }, { transactionId: second.id }] } } },
    }, include: withReceipt });
    expect(await depositSources(db, statement)).toBeUndefined();
    expect(await books.list(user)).toMatchObject({ cash: 175, difference: 0,
      accounts: [{ book: { balance: 175, entries: expect.arrayContaining(
        [first.id, second.id, fee.id].map(id => expect.objectContaining({ id, linked: true, correctable: false, assignable: false }))) } }] });
    await expect(db.$transaction(tx => linkRecord(tx, match, user.userId, {
      expectedVersion: entryVersion(match), reason: 'Manual',
    }))).rejects.toMatchObject({ status: 409 });
    expect(await matchingRecords(db, await row('FEE', 5, 'outgoing'))).toEqual([]);
    const expenses = new ExpensesService(db);
    await expect(expenses.update(businessId, fee.id, { amount: 9 })).rejects.toMatchObject({ status: 409 });
    await expect(expenses.remove(businessId, fee.id)).rejects.toMatchObject({ status: 409 });
    await db.auditLog.create({ data: { businessId, userId: user.userId, action: 'match', resource: 'bank-reconciliation',
      resourceId: payout.id, changes: JSON.stringify({ mode: 'linkPos', posFee: 5, posReceipts: [first.receiptNumber, second.receiptNumber] }) } });
    expect((await bankHistory(db, businessId, payout.id, 0, 10)).data).toMatchObject([
      { action: 'linkPos', posFee: 5, posReceipts: [first.receiptNumber, second.receiptNumber] },
    ]);
  });

  it('matches the change in equity to net profit after a discounted cash sale, shift close and retry', async () => {
    const { businessId } = user;
    const till = await opening('Laci');
    const product = await db.product.create({ data: { businessId, name: 'Teh', trackStock: true,
      currentStock: 3, stockValue: '100', unitCost: 33, unitCostCurrencyCode: 'IDR' } });
    const before = await reports.getBalanceSheet(businessId);
    const input = { requestId: randomUUID(), cashAccountId: till.id, cashReceived: 1200, discount: 95, taxPercent: 10,
      items: [{ productId: product.id, productName: product.name, unitPrice: 1000 }] };
    const receipt = await pos.createTransaction(businessId, sessionId, input);
    expect(receipt).toMatchObject({ total: 996, taxAmount: 91, changeAmount: 204 });
    expect(await pos.closeSession(businessId, sessionId, 35996)).toMatchObject({ difference: 0 });
    expect(await pos.createTransaction(businessId, sessionId, input)).toEqual(receipt);
    const after = await reports.getBalanceSheet(businessId);
    expect(after).toMatchObject({ assets: { cash: 1996, inventory: 67 }, tax: { collected: 91 }, posCount: 1 });
    const profit = await reports.getProfitLoss(businessId);
    expect(profit).toMatchObject({ netProfit: 872, costOfGoodsSold: 33 });
    expect(BigInt(after.equity) - BigInt(before.equity)).toBe(BigInt(profit.netProfit));
    expect(await books.list(user)).toMatchObject({ cash: 1996, difference: 0,
      accounts: [{ book: { balance: 1996, entries: [{ id: receipt.id, kind: 'pos', amount: 996 }] } }] });
  });

  it('counts the net tender once and keeps sales out of invoice counts, including cross-business fixtures', async () => {
    const other = await shop();
    await sale({ sessionId: other.sessionId, currencyMinorUnit: 3 });
    await sale({ businessId: other.user.businessId });
    const till = await opening('Laci');
    const payment = await sale({ cashAccountId: till.id });
    await sale({ cashAccountId: till.id, total: 0, taxAmount: 0 });
    await sale({ createdAt: next });
    const sheet = await reports.getBalanceSheet(user.businessId, 'IDR', '2025-01-31');
    expect(sheet).toMatchObject({ currencyMinorUnit: 0, assets: { cash: 1110, receivables: 0 }, equity: 1100,
      liabilities: { taxCollected: 10, total: 10 }, tax: { collected: 10 }, invoiceCounts: { paid: 0, outstanding: 0 },
      posCount: 2, posReceipts: 110, posTaxCollected: 10 });
    expect(await books.list(user)).toMatchObject({ cash: 1220, difference: 0,
      accounts: [{ book: { balance: 1110, entries: [{ id: payment.id, label: payment.receiptNumber, kind: 'pos',
        amount: 110, date: '2025-01-31', correctable: true }] } }], unassigned: { balance: 110 } });
  });

  it('assigns and corrects a single receipt without editing tender or allowing changes to an attached account', async () => {
    const a = await opening('A'), b = await opening('B'), late = await opening('Later', '2025-02-01');
    const original = await sale();
    const assign = { id: original.id, cashAccountId: a.id, kind: 'pos' as const, requestId: randomUUID() };
    await books.assign(user, assign);
    await books.assign(user, assign);
    await expect(books.save(user, { id: a.id, expectedVersion: 1, reason: 'Nama baru', amount: 1000,
      requestId: randomUUID(), date: '2025-01-01', currencyCode: 'IDR', kind: 'cash', account: 'Renamed' }))
      .rejects.toMatchObject({ status: 409 });
    const move = { id: original.id, kind: 'pos' as const, sourceId: a.id, cashAccountId: b.id };
    await expect(books.correct(user, { ...move, cashAccountId: late.id })).rejects.toMatchObject({ status: 400 });
    const preview = await books.correct(user, move);
    expect(preview).toMatchObject({ source: { before: 1110, after: 1000 }, target: { before: 1000, after: 1110 } });
    if (!('reviewVersion' in preview)) throw Error('Preview missing');
    const confirm = { reason: 'Laci lain', requestId: randomUUID(), reviewVersion: preview.reviewVersion };
    await books.correct(user, move, confirm);
    await books.correct(user, move, confirm);
    expect(await db.pOSTransaction.findUnique({ where: { id: original.id } })).toEqual({ ...original, cashAccountId: b.id });
    expect(await books.list(user)).toMatchObject({ cash: 3110, difference: 0,
      corrections: [{ id: original.id, kind: 'pos', amount: 110, label: original.receiptNumber }] });
    await db.business.update({ where: { id: user.businessId }, data: { closedThrough: month } });
    await expect(books.correct(user, { ...move, sourceId: b.id, cashAccountId: a.id })).rejects.toMatchObject({ status: 409 });
  });

  it('uses receipt precision for a POS-only currency, rejects stale closes and freezes month-end totals in WIB', async () => {
    const stale = await close.preview(user, month);
    const usd = { currencyCode: 'USD', currencyMinorUnit: 3 };
    await sale(usd);
    await sale({ currencyCode: 'USD', currencyMinorUnit: 2, total: 120 });
    await sale({ ...usd, createdAt: next });
    const request = { action: 'close' as const, month, requestId: randomUUID(), expectedVersion: stale.version };
    await expect(close.save(user, request)).rejects.toMatchObject({ status: 409 });
    const preview = await close.preview(user, month);
    expect(preview.checks.map(c => c.currencyCode)).toEqual(['IDR', 'USD']);
    expect(preview).toMatchObject({ canClose: true, reviewRequired: false, missingCostCount: 0 });
    expect(preview.checks[1]).toMatchObject({ currencyMinorUnit: 3, difference: 0, unassignedCount: 2,
      cashReconciliation: { opening: 0, netFlow: 1310, expected: 1310, actual: 1310, difference: 0 } });
    const result = await close.save(user, { ...request, expectedVersion: preview.version });
    expect((await close.archive(user, result.id)).reports[1]).toMatchObject({ currencyCode: 'USD',
      balanceSheet: { assets: { cash: 1310 }, posTaxCollected: 110 }, cashFlow: { netCashFlow: 1310 } });
    expect((await close.preview(user, '2025-02')).checks[1].cashReconciliation)
      .toMatchObject({ opening: 1310, netFlow: 110, actual: 1420, difference: 0 });
  });

  it('warns once about unknown legacy receipt currency or scale, never charging either currency', async () => {
    await sale({ currencyCode: null, currencyMinorUnit: null });
    await sale({ currencyCode: 'USD', currencyMinorUnit: null });
    await sale({ sessionId: (await shop()).sessionId, currencyCode: null });
    await sale({ createdAt: next, currencyCode: null });
    await opening('Kas');
    for (const code of ['IDR', 'USD']) {
      const sheet = await reports.getBalanceSheet(user.businessId, code, '2025-01-31');
      expect(sheet).toMatchObject({ legacyPosCount: 2, assets: { cash: code === 'IDR' ? 1000 : 0 }, tax: { collected: 0 } });
      expect(await books.list(user, code)).toMatchObject({ legacyPosCount: 3, difference: 0, unassigned: { entries: [] } });
    }
    const preview = await close.preview(user, month);
    expect(preview).toMatchObject({ legacyPosCount: 2, reviewRequired: true, canClose: true });
    const input = { action: 'close' as const, month, requestId: randomUUID(), expectedVersion: preview.version };
    await expect(close.save(user, input)).rejects.toMatchObject({ status: 409 });
    const result = await close.save(user, { ...input, acknowledgeWarnings: true });
    expect(await close.archive(user, result.id)).toMatchObject({ legacyPosCount: 2, acknowledged: true });
  });
});
