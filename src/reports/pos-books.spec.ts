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
import { BankPosService } from '../payments/bank-pos.service';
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

  it('removes a voided receipt from every sale source including currency discovery', async () => {
    const { businessId } = user;
    const voided = await sale({ currencyCode: 'USD', currencyMinorUnit: 3 });
    await db.pOSTransaction.update({ where: { id: voided.id }, data: { voidedAt: next } });
    const options = { currencyCode: 'USD' };
    expect(await reports.getDashboard(businessId, 'USD')).toMatchObject({ currencyMinorUnit: 2, revenue: { total: 0 } });
    expect(await reports.getRevenueReport(businessId, options)).toMatchObject({ summary: { total: 0 } });
    expect(await reports.getBalanceSheet(businessId, 'USD')).toMatchObject({ assets: { cash: 0 }, tax: { collected: 0 } });
    expect(await books.list(user, 'USD')).toMatchObject({ difference: 0, unassigned: { entries: [] } });
    expect(await reports.getProfitLoss(businessId, options)).toMatchObject({ revenue: 0, costOfGoodsSold: 0 });
    expect(await reports.getCashFlowStatement(businessId, options)).toMatchObject({ netCashFlow: 0 });
    expect((await reports.getGeneralLedger(businessId, options)).entries).toEqual([]);
    expect((await close.preview(user, month)).checks.map(check => check.currencyCode)).toEqual(['IDR']);
  });

  it('restates stock for a void only between the erroneous sale and its stock reversal', async () => {
    const { businessId } = user;
    const voidedAt = new Date('2025-02-02T00:00:00Z');
    const product = await db.product.create({ data: { businessId, name: 'Teh', trackStock: true, currentStock: 3,
      unitCost: 40, stockValue: '120', unitCostCurrencyCode: 'IDR', createdAt: new Date('2025-01-15') } });
    const receipt = await sale();
    await db.pOSTransaction.update({ where: { id: receipt.id }, data: { voidedAt } });
    const item = await db.pOSTransactionItem.findFirstOrThrow({ where: { transactionId: receipt.id } });
    await db.pOSTransactionItem.update({ where: { id: item.id }, data: { productId: product.id, costAmount: '34' } });
    const stock = { businessId, productId: product.id, currencyCode: 'IDR', unitCost: 34 };
    await db.stockMovement.createMany({ data: [
      { ...stock, kind: 'opening', delta: 3, previousStock: 0, currentStock: 3, stockValue: '101', createdAt: product.createdAt },
      { ...stock, kind: 'sale', delta: -1, previousStock: 3, currentStock: 2, previousValue: '101',
        stockValue: '67', sourceId: item.id, createdAt: last },
      { ...stock, kind: 'cost', delta: 0, previousStock: 2, currentStock: 2, previousValue: '67',
        stockValue: '80', unitCost: 40, createdAt: next },
      { ...stock, kind: 'pos_void', delta: 1, previousStock: 2, currentStock: 3, previousValue: '80',
        stockValue: '120', unitCost: 40, sourceId: item.id, createdAt: voidedAt },
    ] });
    for (const day of ['2025-01-30', '2025-01-31']) {
      expect((await reports.getBalanceSheet(businessId, 'IDR', day)).assets).toMatchObject({ cash: 0, inventory: 101 });
    }
    for (const day of ['2025-02-01', '2025-02-02']) {
      expect((await reports.getBalanceSheet(businessId, 'IDR', day)).assets).toMatchObject({ cash: 0, inventory: 120 });
    }
  });

  it.each([false, true])('restates the effective refund day once after a later correction (revalued %s)', async revalue => {
    const { businessId } = user;
    const receipt = await sale();
    const item = await db.pOSTransactionItem.findFirstOrThrow({ where: { transactionId: receipt.id } });
    const product = await db.product.create({ data: { businessId, name: 'Teh', trackStock: true, currentStock: 1,
      unitCost: 40, stockValue: '40', unitCostCurrencyCode: 'IDR', createdAt: last } });
    const cancelledAt = new Date('2025-02-03T00:00:00Z');
    const cost = revalue ? 80 : 40;
    const refund = await db.pOSReturn.create({ data: {
      businessId, transactionId: receipt.id, currencyCode: 'IDR', currencyMinorUnit: 0, paymentMethod: 'cash',
      total: 110, taxAmount: 10, costAmount: '40', createdAt: next, items: '[]', reason: 'Retur', cancelledAt,
    } });
    const stock = { businessId, productId: product.id, currencyCode: 'IDR', unitCost: 40 };
    const sourceId = refund.id + ':' + item.id;
    await db.stockMovement.createMany({ data: [
      { ...stock, kind: 'opening', delta: 1, previousStock: 0, currentStock: 1, stockValue: '40', createdAt: last },
      { ...stock, kind: 'pos_return', delta: 1, sourceId, previousStock: 1, currentStock: 2,
        previousValue: '40', stockValue: '80', createdAt: next },
      ...(revalue ? [{ ...stock, kind: 'cost', delta: 0, unitCost: cost, previousStock: 2, currentStock: 2,
        previousValue: '80', stockValue: '160', createdAt: new Date('2025-02-02T00:00:00Z') }] : []),
      { ...stock, kind: 'pos_return_correction', delta: -1, sourceId, previousStock: 2, currentStock: 1,
        previousValue: String(2 * cost), unitCost: cost, stockValue: String(cost), createdAt: cancelledAt },
    ] });
    for (const day of ['2025-01-31', '2025-02-01', '2025-02-02', '2025-02-03']) {
      const inventory = day < '2025-02-02' ? 40 : cost;
      expect((await reports.getBalanceSheet(businessId, 'IDR', day)).assets).toMatchObject({ cash: 110, inventory });
    }
    expect(await reports.getProfitLoss(businessId, { currencyCode: 'IDR' })).toMatchObject({ grossProfit: 60, revenue: 100 });
    expect(await reports.getDashboard(businessId)).toMatchObject({ revenue: { total: 110 } });
    expect((await reports.getGeneralLedger(businessId, { currencyCode: 'IDR' })).entries).toHaveLength(1);
  });

  it('posts POS refunds once on their own WIB date and keeps the original month intact', async () => {
    const { businessId } = user;
    const receipt = await sale();
    const january = await close.preview(user, month);
    const issued = await close.save(user, { action: 'close', month, requestId: randomUUID(), expectedVersion: january.version });
    const refund = await db.pOSReturn.create({ data: {
      businessId, transactionId: receipt.id, currencyCode: 'IDR', currencyMinorUnit: 0, paymentMethod: 'cash',
      total: 110, taxAmount: 10, costAmount: '40', createdAt: next, items: '[]', reason: 'Dikembalikan',
    } });
    const feb = { from: '2025-02-01', to: '2025-02-28' };
    expect(await reports.getBalanceSheet(businessId, 'IDR', '2025-01-31')).toMatchObject({
      assets: { cash: 110 }, tax: { collected: 10 }, equity: 100,
    });
    expect((await close.archive(user, issued.id)).reports[0].profitLoss).toMatchObject({ netProfit: 60 });
    expect(await reports.getProfitLoss(businessId, feb)).toMatchObject({
      revenue: -100, posRevenue: -100, taxCollected: -10, posTaxCollected: -10,
      grossProfit: -60, netProfit: -60, costOfGoodsSold: -40, customerRefunds: 110, returns: 110,
      posCount: 0, posReturnCount: 1, posRefunds: 110, missingCostCount: 0,
    });
    expect(await reports.getBalanceSheet(businessId)).toMatchObject({
      assets: { cash: 0 }, posReceipts: 0, tax: { collected: 0 }, customerRefunds: 110,
    });
    expect(await reports.getDashboard(businessId)).toMatchObject({ revenue: { total: 0, posTotal: 0 } });
    expect(await reports.getCashFlowStatement(businessId, feb)).toMatchObject({
      netCashFlow: -110, operatingActivities: { outflows: { customerRefunds: 110, transactionCount: 1 } },
    });
    expect(await reports.getRevenueReport(businessId, { startDate: feb.from, endDate: feb.to })).toMatchObject({
      summary: { count: 0, posCount: 0, posTotal: -110, total: -110 },
      posSales: [{ id: refund.id, receiptNumber: receipt.receiptNumber, total: -110, refund: true }],
    });
    expect(await reports.getGeneralLedger(businessId, feb)).toMatchObject({
      entries: [{ type: 'POS_REFUND', reference: receipt.receiptNumber, debit: 110 }], summary: { balance: -110 },
    });
    expect(await books.list(user)).toMatchObject({ cash: 0, difference: 0, unassigned: { entries: [
      { id: refund.id, kind: 'posRefund', amount: -110, assignable: true }, { id: receipt.id, amount: 110 },
    ] } });
    expect((await close.preview(user, '2025-02')).checks[0].cashReconciliation)
      .toMatchObject({ opening: 110, netFlow: -110, actual: 0, difference: 0 });
    const drawer = await opening('Laci', feb.from);
    await books.assign(user, { id: refund.id, kind: 'posRefund', cashAccountId: drawer.id, requestId: randomUUID() });
    expect(await books.list(user)).toMatchObject({ difference: 0, accounts: [{ book: { balance: 890 } }] });
    const target = await opening('Laci B', feb.from);
    const move = { id: refund.id, kind: 'posRefund' as const, sourceId: drawer.id, cashAccountId: target.id };
    const preview = await books.correct(user, move);
    if (!('reviewVersion' in preview)) throw Error('Expected correction preview');
    await books.correct(user, move, { requestId: randomUUID(), reviewVersion: preview.reviewVersion, reason: 'Laci yang benar' });
    expect(await books.list(user)).toMatchObject({ difference: 0,
      accounts: [{ book: { balance: 1000 } }, { book: { balance: 890 } }] });
  });

  it('reverses the original free goods cost without recording a cash refund for zero consideration', async () => {
    const { businessId } = user;
    const receipt = await sale({ total: 0, taxAmount: 0 });
    await db.pOSReturn.create({ data: {
      businessId, transactionId: receipt.id, currencyCode: 'IDR', currencyMinorUnit: 0, paymentMethod: 'cash',
      total: 0, taxAmount: 0, costAmount: '40', createdAt: next, items: '[]', reason: 'Hadiah dikembalikan',
    } });
    expect(await reports.getProfitLoss(businessId)).toMatchObject({ freeGoodsCost: 0, netProfit: 0, posReturnCount: 1 });
    expect(await reports.getProfitLoss(businessId, { from: '2025-02-01' })).toMatchObject({
      freeGoodsCost: -40, posCostOfGoodsSold: -40, netProfit: 40, customerRefunds: 0,
    });
    expect((await reports.getGeneralLedger(businessId)).entries).toEqual([]);
    expect((await books.list(user)).unassigned.entries).toEqual([]);
    expect((await reports.getCashFlowStatement(businessId)).operatingActivities.outflows.transactionCount).toBe(0);
  });

  it('keeps damaged goods expensed and converts the original POS precision before reporting refunds', async () => {
    const { businessId } = user;
    const usd = { currencyCode: 'USD', currencyMinorUnit: 3 };
    const receipt = await sale({ ...usd, createdAt: new Date() });
    const original = await sale({ ...usd, currencyMinorUnit: 2, createdAt: new Date() });
    const refund = { businessId, ...usd, transactionId: original.id, currencyMinorUnit: 2,
      paymentMethod: 'transfer' as const, total: 110, taxAmount: 10, costAmount: '0', items: '[]', reason: 'Rusak' };
    await db.pOSReturn.createMany({ data: [
      refund, { ...refund, transactionId: receipt.id, businessId: (await shop()).user.businessId },
    ] });
    expect(await reports.getDashboard(businessId, 'USD')).toMatchObject({ revenue: { total: 110, posThisMonth: 110 } });
    expect((await reports.getChartData(businessId, 1, 'USD')).monthlyRevenue[0].revenue).toBe(110);
    expect(await reports.getProfitLoss(businessId, usd)).toMatchObject({
      revenue: 100, posRefunds: 1100, posCostOfGoodsSold: 440, taxCollected: 10, netProfit: -340,
    });
  });

  it.each([true, false])('archives open QRIS, allows a later settlement, and leaves January unchanged (assigned %s)', async assigned => {
    const { businessId } = user;
    const bank = new BankPosService(db);
    const account = await books.save(user, { requestId: randomUUID(), account: 'Bank Rona', date: '2025-01-01',
      kind: 'bank', currencyCode: 'IDR', amount: 0 });
    const { accountKey } = await db.openingBalance.findUniqueOrThrow({ where: { id: account.id } });
    const cashAccountId = assigned ? account.id : undefined;
    const ticket = await sale({ cashAccountId, total: 100000, taxAmount: 0 });
    await db.pOSTransaction.update({ where: { id: ticket.id }, data: { paymentMethod: 'qris' } });
    const refund = await db.pOSReturn.create({ data: { businessId, transactionId: ticket.id, currencyCode: 'IDR',
      currencyMinorUnit: 0, paymentMethod: 'qris', total: 20000, taxAmount: 0, costAmount: '0', createdAt: last,
      cashAccountId, items: '[]', reason: 'Refund' } });
    const preview = await close.preview(user, month);
    expect(preview).toMatchObject({ reviewRequired: true, pendingQris: expect.arrayContaining([
      expect.objectContaining({ kind: 'sale', id: ticket.id, amount: 100000, date: '2025-01-31', ageDays: 0 }),
      expect.objectContaining({ kind: 'refund', id: refund.id, amount: 20000 }),
    ]) });
    const request = { requestId: randomUUID(), action: 'close' as const, month, expectedVersion: preview.version,
      bankBalances: [{ accountId: account.id, amount: assigned ? '80000' : '0' }] };
    await expect(close.save(user, request)).rejects.toMatchObject({ status: 409 });
    const closure = await close.save(user, { ...request, acknowledgeWarnings: true });
    const archive = await close.archive(user, closure.id);
    expect(archive.pendingQris).toHaveLength(2);
    const row = await db.bankStatementEntry.create({ data: {
      businessId, account: 'Bank Rona', accountKey, date: next, direction: 'incoming', amount: 79300,
      reference: 'QRIS', description: 'Payout', currencyCode: 'IDR', currencyMinorUnit: 0 }, include: withReceipt });
    const range = { from: '2025-01-31', to: '2025-02-01' };
    expect(await bank.candidates(user, row.id)).toMatchObject({ total: 0 });
    expect(await bank.candidates(user, row.id, '', 1, 20, range)).toMatchObject({
      receipts: [{ id: ticket.id, archived: true }], refunds: [{ id: refund.id, archived: true }],
    });
    const selection = { expectedVersion: entryVersion(row), qrisBatch: true, transactionIds: [ticket.id],
      refundIds: [refund.id], reviewedRefunds: true, fee: 700 };
    const review = await bank.preview(user, row.id, selection);
    expect(review).toMatchObject({ closed: false, net: 79300, fee: 700, refunded: 20000 });
    const input = { ...selection, requestId: randomUUID(), reviewVersion: review.reviewVersion };
    const matched = await bank.match(user, row.id, input);
    expect(await bank.match(user, row.id, input)).toEqual(matched);
    expect(await db.expense.findMany({ where: { businessId } })).toMatchObject([{ amount: 700n, date: next }]);
    expect(await close.archive(user, closure.id)).toEqual(archive);
    expect((await close.preview(user, month)).checks).toEqual(preview.checks);
    expect(await books.list(user)).toMatchObject({ difference: 0, cash: 79300, accounts: [{ book: { balance: 79300 } }] });
    const detail = await bank.detail(user, row.id);
    expect(detail.closed).toBe(false);
    await bank.unlink(user, row.id, { requestId: randomUUID(), expectedVersion: matched.version,
      reviewVersion: detail.reviewVersion, reason: 'Cek pencairan' });
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    expect(await close.archive(user, closure.id)).toEqual(archive);
    expect((await bank.candidates(user, row.id, '', 1, 20, range)).total).toBe(1);
  });

  it.each([true, false])('carries a January receipt through February only with prior approval (legacy %s)', async legacy => {
    const { businessId } = user;
    const bank = new BankPosService(db);
    const account = await books.save(user, { requestId: randomUUID(), account: 'Bank Rona', date: '2025-01-01',
      kind: 'bank', currencyCode: 'IDR', amount: 0 });
    const { accountKey } = await db.openingBalance.findUniqueOrThrow({ where: { id: account.id } });
    const ticket = await sale();
    await db.pOSTransaction.update({ where: { id: ticket.id }, data: { paymentMethod: 'qris' } });
    const lock = async (period: string) => close.save(user, { month: period, action: 'close', requestId: randomUUID(),
      expectedVersion: (await close.preview(user, period)).version, acknowledgeWarnings: true });
    const january = await lock(month);
    if (legacy) {
      const snapshot = await close.archive(user, january.id);
      delete snapshot.pendingQris;
      delete snapshot.pendingQrisTotals;
      await db.monthlyClosure.update({ where: { id: january.id }, data: { snapshot: JSON.stringify(snapshot) } });
    }
    await lock('2025-02');
    const row = await db.bankStatementEntry.create({ data: { businessId, account: 'Bank Rona', accountKey,
      date: new Date('2025-03-01'), direction: 'incoming', amount: 110, reference: 'QRIS', description: 'Payout',
      currencyCode: 'IDR', currencyMinorUnit: 0 }, include: withReceipt });
    const list = await bank.candidates(user, row.id, '', 1, 20, { from: '2025-01-31', to: '2025-03-01' });
    expect(list.total).toBe(legacy ? 0 : 1);
    if (legacy) await expect(bank.preview(user, row.id, { expectedVersion: entryVersion(row), qrisBatch: true,
      transactionIds: [ticket.id], fee: 0 })).rejects.toMatchObject({ status: 409 });
  });

  it('links a prior-month refund to a later QRIS payout without backdating the deposit or posting the refund twice', async () => {
    const { businessId } = user;
    const account = await books.save(user, { requestId: randomUUID(), account: 'Bank Rona', date: '2025-01-01',
      kind: 'bank', currencyCode: 'IDR', amount: 0 });
    const { accountKey } = await db.openingBalance.findUniqueOrThrow({ where: { id: account.id } });
    const original = await sale({ cashAccountId: account.id });
    const settled = await sale({ createdAt: next });
    await db.pOSTransaction.updateMany({ where: { businessId }, data: { paymentMethod: 'qris' } });
    const refund = await db.pOSReturn.create({ data: { businessId, transactionId: original.id, currencyCode: 'IDR',
      currencyMinorUnit: 0, paymentMethod: 'qris', total: 40, taxAmount: 0, costAmount: '0', createdAt: last,
      items: '[]', reason: 'Refund' } });
    const id = randomUUID();
    await db.bankStatementEntry.create({ data: {
      id, businessId, account: 'Bank Rona', accountKey, date: new Date('2025-02-16'), direction: 'incoming', amount: 70,
      reference: 'QRIS', description: 'Payout', currencyCode: 'IDR', currencyMinorUnit: 0, recordId: id, recordKind: 'pos',
      posMatch: { create: { allocations: { create: { transactionId: settled.id } } } },
      posRefunds: { create: { returnId: refund.id, kind: 'qris' } },
    } });
    const check = (await close.preview(user, month)).checks[0];
    expect(check).toMatchObject({ accounts: [{ id: account.id, balance: 70 }], unassignedCount: 0, difference: 0 });
    expect(check.accounts[0]).not.toHaveProperty('statementBalance');
    const current = await books.books(db, businessId, 'IDR');
    expect(current.accounts[0].book.balance).toBe(180);
    expect(current.accounts[0].book.entries.filter(r => r.id === refund.id)).toMatchObject([
      { amount: -40, linked: true, correctable: false, assignable: false }]);
  });

  it('attributes a late QRIS payout to the receipt bank without backdating the deposit', async () => {
    const { businessId } = user;
    const account = await books.save(user, { requestId: randomUUID(), account: 'Bank Rona', date: '2025-01-01',
      kind: 'bank', currencyCode: 'IDR', amount: 0 });
    const { accountKey } = await db.openingBalance.findUniqueOrThrow({ where: { id: account.id } });
    const receipt = await sale();
    await db.pOSTransaction.update({ where: { id: receipt.id }, data: { paymentMethod: 'qris' } });
    const id = randomUUID();
    await db.bankStatementEntry.create({ data: {
      id, businessId, account: 'Bank Rona', accountKey, date: new Date('2025-02-16'), direction: 'incoming', amount: 110,
      reference: 'QRIS', description: 'Payout', currencyCode: 'IDR', currencyMinorUnit: 0,
      recordId: id, recordKind: 'pos', posMatch: { create: { allocations: { create: { transactionId: receipt.id } } } },
    } });
    expect((await close.preview(user, month)).checks[0]).toMatchObject({
      accounts: [{ id: account.id, balance: 110 }], unassignedCount: 0, difference: 0,
    });
    expect((await close.preview(user, month)).checks[0].accounts[0]).not.toHaveProperty('statementBalance');
  });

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
