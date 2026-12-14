import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { PosService } from './pos.service';

describe('POS stock movements', () => {
  let dir: string, db: PrismaService, pos: PosService;
  let businessId: string, cashierId: string, productId: string, sessionId: string;
  const business = () => db.business.create({ data: {
    name: 'Warung', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'example' } },
  } });
  const sale = (qty = 2) => ({
    requestId: randomUUID(), items: [{ productId, productName: 'Kopi', unitPrice: 100, qty }],
  });
  const stock = () => db.product.findUniqueOrThrow({ where: { id: productId } });
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-pos-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    pos = new PosService(db);
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    const owner = await business();
    businessId = owner.id;
    cashierId = owner.userId;
    sessionId = (await pos.openSession(businessId, { cashierId, cashierName: 'Pemilik' })).id;
    productId = (await db.product.create({ data: {
      businessId, name: 'Kopi', trackStock: true, currentStock: 3,
      unitCost: 33, unitCostCurrencyCode: 'IDR', stockValue: '100',
    } })).id;
  });

  it('replays one receipt and one tracked stock change after concurrent retries and session close', async () => {
    const service = await db.product.create({ data: { businessId, name: 'Antar', currentStock: 0 } });
    const payload = { ...sale(), cashReceived: 250 };
    payload.items.push({ productId: service.id, productName: 'Antar', unitPrice: 50, qty: 1 });
    const save = () => pos.createTransaction(businessId, sessionId, payload);
    const [first, replay] = await Promise.all([save(), save()]);
    expect(first).toEqual(replay);
    expect(first).toMatchObject({ total: 250, changeAmount: 0 });
    await expect(pos.createTransaction(businessId, sessionId, { ...payload, cashReceived: 300 })).rejects.toMatchObject({ status: 409 });
    const closed = await pos.closeSession(businessId, sessionId, 250);
    expect(closed).toMatchObject({ totalSales: 250, difference: 0, totalTx: 1 });
    expect(await save()).toEqual(first);
    await expect(pos.createTransaction(businessId, sessionId, sale(1))).rejects.toMatchObject({ status: 400 });
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    expect(await db.stockMovement.findMany({ where: { businessId } })).toMatchObject([{
      kind: 'sale', sourceId: first.items.find(item => item.productId === productId)!.id,
      reference: first.receiptNumber, delta: -2, currentStock: 1, previousStock: 3, actorId: cashierId,
    }]);
    expect(await db.auditLog.count({ where: { businessId, resourceId: first.id } })).toBe(1);
    expect((await pos.getTransactions(businessId, sessionId))).toEqual([first]);
  });

  it('rolls back the receipt, movements and stock if a later line would oversell', async () => {
    const body = sale();
    body.items.push({ ...body.items[0] });
    await expect(pos.createTransaction(businessId, sessionId, body)).rejects.toMatchObject({ status: 409 });
    expect(await db.stockMovement.count({ where: { businessId } })).toBe(0);
    expect(await db.auditLog.count({ where: { businessId } })).toBe(0);
    expect(await pos.getTransactions(businessId, sessionId)).toHaveLength(0);
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
    const compete = () => pos.createTransaction(businessId, sessionId, sale());
    const result = await Promise.allSettled([compete(), compete()]);
    expect(result.map(row => row.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    expect(await pos.getTransactions(businessId, sessionId)).toHaveLength(1);
  });

  it('accepts distinct tickets, reconciles noncash sales and keeps zero cash visible', async () => {
    const transfer = () => pos.createTransaction(businessId, sessionId, { ...sale(1), paymentMethod: 'transfer' });
    const [first, second] = await Promise.all([transfer(), transfer()]);
    expect(first.receiptNumber).not.toBe(second.receiptNumber);
    expect((await stock()).currentStock).toBe(1);
    expect(await pos.closeSession(businessId, sessionId, 0)).toMatchObject({
      totalSales: 200, totalTx: 2, closingCash: 0, difference: 0,
    });
    expect((await pos.getSessions(businessId)).data[0]).toMatchObject({ totalSales: 200, closingCash: 0 });
  });

  it('rejects other businesses, missing products and malformed amounts while withholding purchase costs', async () => {
    const other = await business();
    const foreign = await db.product.create({ data: { businessId: other.id, name: 'Foreign', trackStock: true, currentStock: 5 } });
    await expect(pos.openSession(businessId, { cashierId: other.userId, cashierName: 'Other' })).rejects.toMatchObject({ status: 400 });
    await expect(pos.createTransaction(other.id, sessionId, sale())).rejects.toMatchObject({ status: 400 });
    for (const change of [{ productId: foreign.id }, { productId: 'missing' }, { qty: -1 }, { qty: 0 },
      { qty: 1.5 }, { unitPrice: -20 }, { discount: 201 }]) {
      await expect(pos.createTransaction(businessId, sessionId, {
        ...sale(), items: [{ ...sale().items[0], ...change }],
      })).rejects.toMatchObject({ status: 400 });
    }
    for (const change of [{ requestId: 'invalid' }, { discount: 201 }, { cashReceived: 199 }, { taxPercent: -2 }, { items: [] }]) {
      await expect(pos.createTransaction(businessId, sessionId, { ...sale(), ...change })).rejects.toMatchObject({ status: 400 });
    }
    expect(await pos.getTransactions(businessId, sessionId)).toHaveLength(0);
    expect((await stock()).currentStock).toBe(3);
    const [product] = await pos.searchProducts(businessId, 'Kopi');
    expect(product).not.toHaveProperty('stockValue');
    expect(product).not.toHaveProperty('unitCost');
  });
});
