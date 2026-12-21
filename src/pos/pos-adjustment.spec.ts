import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CurrentUserData } from '../auth/decorators';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { PrismaService } from '../prisma/prisma.service';
import { PosAdjustmentService, type Adjustment } from './pos-adjustment.service';
import { PosCostService } from './pos-cost.service';
import { PosService } from './pos.service';

describe('Register receipt adjustments', () => {
  let dir: string, db: PrismaService, pos: PosService, adjust: PosAdjustmentService;
  let user: CurrentUserData, businessId: string, sessionId: string, productId: string;
  const shop = async () => {
    const email = randomUUID() + '@example.test';
    const row = await db.business.create({ data: { name: 'Kios', user: { create: { email, passwordHash: 'test' } } } });
    return { businessId: row.id, userId: row.userId, email, role: 'owner' as const };
  };
  const sale = () => pos.createTransaction(businessId, sessionId, {
    requestId: randomUUID(), taxPercent: 10, discount: 1, cashReceived: 300,
    items: [{ productId, productName: 'Teh', qty: 2, unitPrice: 100 }],
  });
  const stock = () => db.product.findUniqueOrThrow({ where: { id: productId } });
  const confirm = async (id: string, dto: Adjustment) => ({
    ...dto, reason: 'Salah input', requestId: randomUUID(), reviewVersion: (await adjust.preview(user, id, dto)).reviewVersion,
  });
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-pos-adjust-'));
    const datasourceUrl = 'file:' + join(dir, 'fixture.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
    pos = new PosService(db);
    adjust = new PosAdjustmentService(db);
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    user = await shop();
    businessId = user.businessId;
    sessionId = (await pos.openSession(businessId, { cashierId: user.userId, cashierName: 'Pemilik' })).id;
    productId = (await db.product.create({ data: {
      businessId, name: 'Teh', trackStock: true, currentStock: 3, stockValue: '100', unitCost: 33, unitCostCurrencyCode: 'IDR',
    } })).id;
  });

  it('corrects amount and tender once, preserving the receipt, stock cost and original change in audit', async () => {
    const receipt = await sale();
    const item = receipt.items[0].id;
    const before = await adjust.detail(user, receipt.id);
    const input = await confirm(receipt.id, { mode: 'correct', paymentMethod: 'qris', discount: 5,
      items: [{ id: item, unitPrice: 110 }], taxPercent: 10 });
    expect(await pos.getActiveSession(businessId, user.userId)).toMatchObject({ totalSales: 219, expectedCash: 219 });
    const [one, two] = await Promise.all([adjust.save(user, receipt.id, input), adjust.save(user, receipt.id, input)]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({ beforeTotal: 219, afterTotal: 237, taxAmount: 22, paymentMethod: 'qris',
      items: [{ id: item, qty: 2, productName: 'Teh', beforeUnitPrice: 100, unitPrice: 110 }] });
    expect(await pos.getActiveSession(businessId, user.userId)).toMatchObject({ totalSales: 237, expectedCash: 0, totalTx: 1 });
    expect(await adjust.detail(user, receipt.id)).toMatchObject({
      sale: { id: receipt.id, receiptNumber: receipt.receiptNumber, cashReceived: null, changeAmount: null,
        items: [{ id: item, qty: 2, unitPrice: 110, amount: 220 }] },
      history: [{ reason: input.reason, requestId: input.requestId, beforePaymentMethod: 'cash', beforeTotal: 219, afterTotal: 237 }],
    });
    expect(await db.pOSTransactionItem.findUniqueOrThrow({ where: { id: item } })).toMatchObject({ costAmount: '67' });
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    expect(await db.stockMovement.count({ where: { businessId } })).toBe(1);
    await expect(adjust.save(user, receipt.id, { ...input, discount: 9 })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.save(user, receipt.id, { ...input, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    const stale = { mode: 'void' as const, saleVersion: before.saleVersion };
    await expect(adjust.preview(user, receipt.id, stale)).rejects.toMatchObject({ status: 409 });
  });

  it('rejects cross-shop, stale, matched, locked or invalid changes and replays an exact void', async () => {
    const { id } = await sale();
    await pos.closeSession(businessId, sessionId, 0);
    const input = await confirm(id, { mode: 'void' });
    await expect(adjust.detail(await shop(), id)).rejects.toMatchObject({ status: 404 });
    await expect(adjust.preview({ ...user, role: 'staff' }, id, input)).rejects.toMatchObject({ status: 403 });
    await expect(adjust.save(user, id, { ...input, reason: ' ' })).rejects.toMatchObject({ status: 400 });
    const entry = await db.bankStatementEntry.create({ data: { businessId, reference: randomUUID(), description: 'Setoran',
      account: 'Bank', accountKey: 'bank', date: new Date(), amount: 219, currencyCode: 'IDR', currencyMinorUnit: 0 } });
    await db.posBankMatch.create({ data: { entryId: entry.id, allocations: { create: { transactionId: id } } } });
    await expect(adjust.save(user, id, input)).rejects.toMatchObject({ status: 409 });
    await db.posBankMatch.delete({ where: { entryId: entry.id } });
    const lock = (closedThrough: string | null) => db.business.update({ where: { id: businessId }, data: { closedThrough } });
    await lock(jakartaDateKey(new Date()).slice(0, 7));
    await expect(adjust.save(user, id, input)).rejects.toMatchObject({ status: 409 });
    await lock(null);
    const changed = await confirm(id, { mode: 'correct', paymentMethod: 'transfer' });
    await adjust.save(user, id, changed);
    await expect(adjust.save(user, id, input)).rejects.toMatchObject({ status: 409 });
    const retry = await confirm(id, { mode: 'void' });
    const result = await adjust.save(user, id, retry);
    expect(result).toMatchObject({ beforeTotal: 219, afterTotal: 0 });
    expect(await adjust.save(user, id, retry)).toEqual(result);
    await expect(adjust.preview(user, id, input)).rejects.toMatchObject({ status: 409 });
    expect(await db.pOSSession.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({ totalSales: 0n, totalTx: 0 });
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
    expect(await db.stockMovement.count({ where: { businessId } })).toBe(2);
    expect((await adjust.detail(user, id)).history).toHaveLength(2);
  });

  it('refunds split quantities exactly once, rounding from original line totals and restoring the original cost', async () => {
    const { id, items } = await sale();
    const line = { id: items[0].id, qty: 1, restock: true };
    const input = { mode: 'return' as const, items: [line] };
    for (const rows of [[], [line, line], [{ ...line, qty: 3 }], [{ ...line, qty: 0.5 }], [{ ...line, id: 'unknown' }]]) {
      await expect(adjust.preview(user, id, { ...input, items: rows })).rejects.toMatchObject({ status: 400 });
    }
    const first = await confirm(id, input);
    const [saved, replay] = await Promise.all([adjust.save(user, id, first), adjust.save(user, id, first)]);
    expect(saved).toEqual(replay);
    expect(saved).toMatchObject({ refund: 110, taxAmount: 10, afterTotal: 109 });
    await expect(adjust.save(user, id, { ...first, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, { mode: 'void' })).rejects.toMatchObject({ status: 409 });
    await expect(adjust.preview(user, id, { mode: 'correct', paymentMethod: 'qris' })).rejects.toMatchObject({ status: 409 });
    const second = await confirm(id, input);
    expect(await adjust.save(user, id, second)).toMatchObject({ refund: 109, taxAmount: 10, afterTotal: 0 });
    expect(await adjust.save(user, id, first)).toEqual(saved);
    await expect(adjust.preview(user, id, input)).rejects.toMatchObject({ status: 400 });
    expect(await adjust.detail(user, id)).toMatchObject({
      sale: { total: 219, hasReturns: true, refundedTotal: 219 },
      returned: [{ id: line.id, qty: 2 }],
    });
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
    const refunds = await db.pOSReturn.findMany({ where: { businessId } });
    expect(refunds).toHaveLength(2);
    expect(refunds.reduce((sum, r) => sum + BigInt(r.costAmount), 0n)).toEqual(67n);
    expect(refunds.every(r => r.sessionId === sessionId)).toBe(true);
  });

  it('refunds damaged goods in the current period without modifying a closed sale, cost, stock or old drawer', async () => {
    const { id, items } = await sale();
    await pos.closeSession(businessId, sessionId, 219);
    const update = await db.pOSTransaction.update({ where: { id }, data: { createdAt: new Date('2024-01-01') } });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2024-12' } });
    const input = { mode: 'return' as const, items: [{ id: items[0].id, qty: 2, restock: false }] };
    await expect(adjust.preview(user, id, input)).rejects.toMatchObject({ status: 409 });
    const save = await confirm(id, { ...input, paymentMethod: 'transfer' });
    expect(await adjust.save(user, id, save)).toMatchObject({ refund: 219, taxAmount: 20, afterTotal: 0 });
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    expect(await db.pOSTransaction.findUnique({ where: { id } })).toEqual(update);
    expect(await db.pOSReturn.findFirst({ where: { businessId } })).toMatchObject({
      transactionId: id, total: 219n, costAmount: '0', sessionId: null, paymentMethod: 'transfer',
    });
    expect((await adjust.detail(user, id)).history).toMatchObject([{
      items: [{ ...input.items[0], productName: 'Teh', amount: 219 }],
    }]);
  });

  it('handles free returns with no cash and blocks incomplete costs', async () => {
    const free = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), discount: 200, items: [{ productId, productName: 'Teh', qty: 2, unitPrice: 100 }],
    });
    const unknown = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), items: [{ productName: 'Kue', unitPrice: 100 }],
    });
    await pos.closeSession(businessId, sessionId, 100);
    const input = { mode: 'return' as const, items: [{ id: free.items[0].id, qty: 2, restock: true }] };
    const save = await confirm(free.id, input);
    expect(await adjust.save(user, free.id, save)).toMatchObject({ refund: 0, taxAmount: 0 });
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
    await expect(adjust.preview(user, unknown.id, { ...input, items: [{ id: unknown.items[0].id, qty: 1, restock: true }] }))
      .rejects.toMatchObject({ status: 409 });
  });

  it('keeps both line and basket discounts nonnegative for tiny split refunds, including a settled receipt', async () => {
    const { id, items } = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), discount: 1, paymentMethod: 'qris', taxPercent: 100,
      items: [{ productId, productName: 'Teh', qty: 3, unitPrice: 1, discount: 1 }],
    });
    const entry = await db.bankStatementEntry.create({ data: { businessId, reference: randomUUID(), description: 'Setoran',
      account: 'Bank', accountKey: 'bank', date: new Date(), amount: 2, currencyCode: 'IDR', currencyMinorUnit: 0 } });
    await db.posBankMatch.create({ data: { entryId: entry.id, allocations: { create: { transactionId: id } } } });
    const returns = [];
    for (const restock of [true, false, true]) {
      const input = await confirm(id, { mode: 'return', items: [{ id: items[0].id, qty: 1, restock }] });
      returns.push(await adjust.save(user, id, input));
    }
    expect(returns).toMatchObject([
      { refund: 0, taxAmount: 0, discount: 1 },
      { refund: 2, taxAmount: 1, discount: 0 },
      { refund: 0, taxAmount: 0, discount: 1 },
    ]);
    expect(await db.posBankAllocation.findUnique({ where: { transactionId: id } })).toMatchObject({ entryId: entry.id });
    expect(await stock()).toMatchObject({ currentStock: 2, stockValue: '67' });
  });

  it('reverses the IDR cost reviewed by the owner when the physical stock carries a USD cost', async () => {
    await db.currency.create({ data: { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' } });
    await db.product.update({ where: { id: productId }, data: { unitCostCurrencyCode: 'USD' } });
    const { id, items } = await sale();
    const costs = new PosCostService(db);
    const { reviewVersion } = (await costs.list(user, {})).receipts[0];
    await costs.save(user, id, { reviewVersion, requestId: randomUUID(), reason: 'Biaya dalam rupiah',
      items: [{ id: items[0].id, unitCost: 75 }] });
    const input = await confirm(id, { mode: 'return', items: [{ id: items[0].id, qty: 2, restock: true }] });
    await adjust.save(user, id, input);
    expect(await stock()).toMatchObject({ unitCostCurrencyCode: 'USD', currentStock: 3, stockValue: '100' });
    expect(await db.pOSReturn.findFirst({ where: { businessId } })).toMatchObject({ currencyCode: 'IDR', costAmount: '150' });
  });

  it('previews tender-only and account-only corrections and preserves the original private names after renaming', async () => {
    const account = (name: string) => db.openingBalance.create({ data: {
      businessId, account: name, accountKey: name, kind: 'cash', date: new Date('2024-01-01'),
      currencyCode: 'IDR', currencyMinorUnit: 0, amount: 0,
    } });
    const first = await account('Laci A'), second = await account('Laci B');
    const { id } = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), cashReceived: 300, cashAccountId: first.id,
      items: [{ productId, productName: 'Teh', qty: 2, unitPrice: 100 }],
    });
    const tender = { mode: 'correct' as const, paymentMethod: 'cash', cashReceived: 500 };
    const tenderChange = { beforeCashReceived: 300, cashReceived: 500, beforeChangeAmount: 100, changeAmount: 300,
      beforeTotal: 200, afterTotal: 200, beforeAccountName: 'Laci A', accountName: 'Laci A' };
    expect(await adjust.preview(user, id, tender)).toMatchObject(tenderChange);
    await adjust.save(user, id, await confirm(id, tender));
    const move = { mode: 'correct' as const, paymentMethod: 'cash', cashAccountId: second.id };
    const accountChange = { beforeAccountName: 'Laci A', accountName: 'Laci B', beforeCashAccountId: first.id,
      cashAccountId: second.id, beforeCashReceived: 500, cashReceived: 500, beforeTotal: 200, afterTotal: 200 };
    expect(await adjust.preview(user, id, move)).toMatchObject(accountChange);
    await adjust.save(user, id, await confirm(id, move));
    await db.openingBalance.update({ where: { id: first.id }, data: { account: 'Kantor' } });
    const { sale: ticket, history } = await adjust.detail(user, id);
    expect(history).toMatchObject([accountChange, tenderChange]);
    expect(JSON.stringify(ticket)).not.toContain('Laci');
    expect(await pos.getActiveSession(businessId, user.userId)).toMatchObject({ totalSales: 200, expectedCash: 200 });
  });
});
