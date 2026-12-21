import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CurrentUserData } from '../auth/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { ReportsService } from '../reports/reports.service';
import { PosCostService } from './pos-cost.service';
import { PosService } from './pos.service';

describe('Owner review of missing receipt costs', () => {
  let dir: string, db: PrismaService, pos: PosService, costs: PosCostService, reports: ReportsService;
  let user: CurrentUserData, businessId: string, sessionId: string;
  const shop = async () => {
    const email = randomUUID() + '@example.test';
    const row = await db.business.create({ data: { name: 'Kios', user: { create: { email, passwordHash: 'test' } } } });
    return { businessId: row.id, userId: row.userId, email, role: 'owner' as const };
  };
  const sale = () => pos.createTransaction(businessId, sessionId, {
    requestId: randomUUID(), taxPercent: 10, items: [{ productName: 'Racikan', qty: 2, unitPrice: 50000 }],
  });
  const review = async () => (await costs.list(user, {})).receipts[0];
  const input = (receipt: Awaited<ReturnType<typeof review>>, unitCost = 30000) => ({
    requestId: randomUUID(), reason: 'Nota pembelian', reviewVersion: receipt.reviewVersion,
    items: receipt.items.filter(item => item.editable).map(item => ({ id: item.id, unitCost })),
  });
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-pos-cost-'));
    const datasourceUrl = 'file:' + join(dir, 'fixture.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    pos = new PosService(db);
    costs = new PosCostService(db);
    reports = new ReportsService(db, new ReceivablesService(db));
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    user = await shop();
    businessId = user.businessId;
    sessionId = (await pos.openSession(businessId, { cashierId: user.userId, cashierName: 'Pemilik' })).id;
  });

  it('fills costs exactly once and corrects them without altering customer receipts, cash or stock', async () => {
    const original = await sale();
    await pos.closeSession(businessId, sessionId, 110000, 1);
    const before = await review();
    expect(before).toMatchObject({ id: original.id, revenue: 100000, knownCost: 0, closed: false,
      items: [{ costAmount: null, editable: true, qty: 2 }], history: [] });
    const save = input(before);
    const totals = { knownCost: 0, costAfter: 60000, grossAfter: 40000 };
    expect(await costs.preview(user, original.id, save)).toEqual(totals);
    expect(await review()).toEqual(before);
    expect(await Promise.all([costs.save(user, original.id, save), costs.save(user, original.id, save)])).toEqual([totals, totals]);
    const priced = await review();
    expect(priced.history).toMatchObject([{ reason: save.reason, knownCost: 0, costAfter: 60000 }]);
    expect(await reports.getProfitLoss(businessId)).toMatchObject({
      grossProfit: 40000, posRevenue: 100000, posTaxCollected: 10000, posCostOfGoodsSold: 60000, missingPosCount: 0,
    });
    await expect(costs.save(user, original.id, { ...save, reason: 'Bukti lain' })).rejects.toMatchObject({ status: 409 });
    await expect(costs.save(user, original.id, input(before, 10))).rejects.toMatchObject({ status: 409 });
    await expect(costs.save(user, original.id, input(priced))).rejects.toMatchObject({ status: 400 });
    expect(await costs.save(user, original.id, input(priced, 0))).toEqual({ knownCost: 60000, costAfter: 0, grossAfter: 100000 });
    const zero = await review();
    expect(zero.items).toMatchObject([{ costAmount: 0, editable: true }]);
    expect(zero.history).toHaveLength(2);
    expect(zero.history[0].costAfter).toBe(0);
    await costs.save(user, original.id, input(zero));
    await expect(costs.save(user, original.id, input(priced, 100))).rejects.toMatchObject({ status: 409 });
    expect(await pos.getTransactions(businessId, sessionId)).toEqual([original]);
    expect((await reports.getBalanceSheet(businessId)).assets.cash).toBe(110000);
    expect(await db.stockMovement.count({ where: { businessId } })).toBe(0);
  });

  it('protects stock valuation snapshots and requires every missing line and a valid reason', async () => {
    const product = await db.product.create({ data: {
      businessId, name: 'Teh', trackStock: true, currentStock: 3, stockValue: '100', unitCost: 33, unitCostCurrencyCode: 'IDR',
    } });
    const item = { productName: 'Teh', unitPrice: 100 };
    const receipt = await pos.createTransaction(businessId, sessionId, {
      requestId: randomUUID(), items: [{ ...item, productId: product.id, qty: 2 }, item, item],
    });
    const snapshot = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    const before = await review();
    const body = input(before, 50);
    const frozen = before.items.find(item => !item.editable)!;
    expect(frozen.costAmount).toBe(67);
    for (const items of [[], [body.items[0]], [body.items[0], body.items[0]], [...body.items, { id: frozen.id, unitCost: 12 }],
      [...body.items, { id: 'other', unitCost: 1 }], ...[-1, 0.1, Number.MAX_SAFE_INTEGER + 1].map(unitCost =>
        body.items.map(({ id }) => ({ id, unitCost })))]) {
      await expect(costs.save(user, receipt.id, { ...body, items })).rejects.toMatchObject({ status: 400 });
    }
    for (const reason of ['', ' ', 'x'.repeat(501)]) {
      await expect(costs.save(user, receipt.id, { ...body, reason })).rejects.toMatchObject({ status: 400 });
    }
    expect(await costs.save(user, receipt.id, body)).toMatchObject({ knownCost: 67, costAfter: 167, grossAfter: 233 });
    const filled = await review();
    await expect(costs.save(user, receipt.id, { ...input(filled), items: [{ id: frozen.id, unitCost: 1 }] }))
      .rejects.toMatchObject({ status: 400 });
    expect(await db.product.findUniqueOrThrow({ where: { id: product.id } })).toEqual(snapshot);
    expect(await db.stockMovement.count({ where: { businessId } })).toBe(1);
    expect(await pos.getTransactions(businessId, sessionId)).toEqual([receipt]);
  });

  it('respects owner, receipt currency and WIB boundaries, blocks closed months but replays exact saves', async () => {
    const first = await sale(), second = await sale(), legacy = await sale();
    await db.pOSTransaction.update({ where: { id: first.id }, data: { createdAt: new Date('2025-01-31T16:59:59.999Z') } });
    await db.pOSTransaction.update({ where: { id: second.id }, data: { createdAt: new Date('2025-01-31T17:00:00Z') } });
    await db.pOSTransaction.update({ where: { id: legacy.id }, data: { currencyMinorUnit: null } });
    const jan = { currencyCode: 'IDR', from: '2025-01-01', to: '2025-01-31' };
    const scope = await costs.list(user, jan);
    expect(scope).toMatchObject({ page: 1, totalPages: 1, total: 1, receipts: [{ id: first.id, date: '2025-01-31' }] });
    expect((await costs.list(user, {})).total).toBe(2);
    expect((await costs.list(user, { currencyCode: 'USD' })).total).toBe(0);
    const body = input(scope.receipts[0]);
    const other = await shop();
    expect((await costs.list(other, {})).total).toBe(0);
    await expect(costs.save(other, first.id, body)).rejects.toMatchObject({ status: 404 });
    await expect(costs.list({ ...other, businessId }, {})).rejects.toMatchObject({ status: 403 });
    await expect(costs.save({ ...user, role: 'staff' }, first.id, body)).rejects.toMatchObject({ status: 403 });
    await expect(costs.save(user, legacy.id, body)).rejects.toMatchObject({ status: 404 });
    const posted = await costs.save(user, first.id, body);
    expect(await costs.list(user, { missing: '1' })).toMatchObject({ total: 1, receipts: [{ id: second.id }] });
    expect(await costs.list(user, { missing: '0' })).toMatchObject({ total: 1, receipts: [{ id: first.id }] });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-01' } });
    const closed = (await costs.list(user, jan)).receipts[0];
    expect(closed.closed).toBe(true);
    expect(await costs.save(user, first.id, body)).toEqual(posted);
    await expect(costs.preview(user, first.id, input(closed, 2))).rejects.toMatchObject({ status: 409 });
    await expect(costs.save(user, first.id, input(closed, 2))).rejects.toMatchObject({ status: 409 });
    const feb = await review();
    expect(feb).toMatchObject({ id: second.id, date: '2025-02-01', closed: false });
    await costs.save(user, second.id, input(feb, 1));
    expect((await reports.getProfitLoss(businessId, jan)).grossProfit).toBe(40000);
  });
});
