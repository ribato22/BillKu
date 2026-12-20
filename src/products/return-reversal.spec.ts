import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { PrismaService } from '../prisma/prisma.service';
import { PurchaseOrdersService } from '../purchase-orders/purchase-orders.service';
import { moveStock } from './stock-ledger';

describe('reversing the stock movement of a supplier return', () => {
  let dir: string, db: PrismaService, orders: PurchaseOrdersService;
  let businessId: string, productId: string;
  const currencyCode = 'IDR';
  const product = () => db.product.findUniqueOrThrow({ where: { id: productId } });
  const request = () => ({ requestId: randomUUID(), date: jakartaDateKey(new Date()), reason: 'Salah hitung' });
  const movement = (change: Omit<Parameters<typeof moveStock>[1], 'businessId' | 'productId'>) =>
    db.$transaction(tx => moveStock(tx, { businessId, productId, currencyCode, ...change }));
  const correct = async ({ purchaseOrderId, id }: { purchaseOrderId: string; id: string }, actualQty = 0) => {
    const order = await orders.findOne(businessId, purchaseOrderId);
    const query = { expectedVersion: order.returns.find(row => row.id === id)!.correctionVersion, actualQty };
    const { reviewVersion } = await orders.previewReturnCorrection(businessId, purchaseOrderId, id, query);
    await orders.correctReturn(businessId, purchaseOrderId, id, { ...request(), ...query, reviewVersion });
    return product();
  };
  const receive = async (unitPrice: number) => {
    const { id } = await orders.create(businessId, {
      requestId: randomUUID(), orderDate: '2020-01-01', vendorName: 'Pemasok', currencyCode,
      items: [{ productId, description: 'Buku', qty: 5, unitPrice }],
    });
    const line = (await orders.receiveStock(businessId, id)).history[0].items[0];
    const send = async (qty: number, sourceSettlementId?: string) => {
      const order = await orders.findOne(businessId, id);
      const source = sourceSettlementId
        ? order.returns.flatMap(row => row.settlements).find(row => row.id === sourceSettlementId)!
        : order.history[0].items[0];
      const requestId = randomUUID();
      await orders.returnPurchase(businessId, id, Number(line.id), { requestId, mode: 'replacement', qty, sourceSettlementId,
        expectedVersion: source.returnVersion, reason: 'Rusak' });
      return db.purchaseReturn.findUniqueOrThrow({ where: { requestId: 'purchase-return:' + businessId + ':' + requestId } });
    };
    return { id, send };
  };

  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-return-reversal-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    orders = new PurchaseOrdersService(db);
    await db.currency.create({ data: { code: currencyCode, name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
    businessId = (await db.business.create({ data: {
      name: 'Toko', user: { create: { email: 'retur@example.test', passwordHash: 'fixture' } },
    } })).id;
  }, 30000);
  beforeEach(async () => {
    productId = (await db.product.create({ data: { businessId, name: 'Buku', price: 100, trackStock: true } })).id;
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('restores a depleted receipt and books the revised return at its own cost after replenishment', async () => {
    const order = await receive(41);
    const row = await order.send(5);
    await receive(100);
    expect(await correct(row, 2)).toMatchObject({ currentStock: 8, stockValue: '623' });
    expect(await db.stockMovement.findFirst({ where: { businessId, productId, kind: 'purchase_return_correction', sourceId: row.id } }))
      .toMatchObject({ currentStock: 10, stockValue: '705' });
  });

  it('preserves the owner’s later manual cost', async () => {
    const row = await (await receive(41)).send(2);
    await movement({ kind: 'cost', delta: 0, override: { unitCost: 60n, unitCostCurrencyCode: currencyCode } });
    expect(await correct(row)).toMatchObject({ currentStock: 5, stockValue: '300' });
  });

  it('corrects the original receipt at the original price after cancelling a full return', async () => {
    const order = await receive(41);
    const row = await order.send(5);
    await receive(100);
    await correct(row);
    await orders.correctReceipt(businessId, order.id, row.receiptItemId, { ...request(), expectedQty: 5, actualQty: 3 });
    expect(await product()).toMatchObject({ currentStock: 8, stockValue: '623' });
  });

  it('rejects missing history, a mismatched quantity or currency and incomplete valuations before restoring anything', async () => {
    const row = await (await receive(41)).send(2);
    const restore = (sourceId: string, delta: number, code = currencyCode) =>
      movement({ kind: 'purchase_return_correction', sourceId, reverseSource: sourceId, delta, currencyCode: code });
    await expect(restore(randomUUID(), 2)).rejects.toMatchObject({ status: 409 });
    await expect(restore(row.id, 1)).rejects.toMatchObject({ status: 409 });
    await expect(restore(row.id, 2, 'USD')).rejects.toMatchObject({ status: 409 });
    await db.stockMovement.updateMany({ where: { businessId, sourceId: row.id, kind: 'purchase_return' }, data: { previousValue: null } });
    await expect(correct(row)).rejects.toMatchObject({ status: 409 });
    expect(await db.purchaseReturn.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ qty: 2 });
    expect(await product()).toMatchObject({ currentStock: 3, stockValue: '123' });
    expect(await db.stockMovement.count({ where: { businessId, productId, kind: 'purchase_return_correction' } })).toBe(0);
  });

  it('restores an unvalued return without inventing a cost', async () => {
    await movement({ kind: 'adjustment', delta: 4 });
    const row = await (await receive(41)).send(2);
    expect(await correct(row)).toMatchObject({ currentStock: 9, stockValue: null, unitCost: null });
  });

  for (const corrected of [false, true]) {
    it('preserves every unit of value when an earlier partial return of replacements is cancelled, corrected shipment=' + corrected, async () => {
      await movement({ kind: 'purchase', price: 40n, delta: 1, sourceId: randomUUID() });
      const order = await receive(59);
      await movement({ kind: 'delivery', delta: -1 });
      expect(await product()).toMatchObject({ currentStock: 5, stockValue: '279' });
      const claim = await order.send(5);
      const [original] = (await orders.findOne(businessId, order.id)).returns;
      const [settled] = (await orders.settleReturn(businessId, order.id, claim.id, { ...request(),
        qty: corrected ? 1 : 5, expectedVersion: original.settlementVersion })).returns;
      const sourceId = settled.settlements[0].id;
      if (corrected) await orders.correctReturnSettlement(businessId, order.id, claim.id, sourceId,
        { ...request(), expectedVersion: settled.settlementVersion, actualQty: 5 });
      await receive(100);
      const first = await order.send(2, sourceId);
      await order.send(1, sourceId);
      if (!corrected) expect(await product()).toMatchObject({ currentStock: 7, stockValue: '612' });
      await correct(first);
      await order.send(4, sourceId);
      expect(await product()).toMatchObject({ currentStock: 5, stockValue: '500', unitCost: 100n });
    });
  }

  it('allows a shipment correction after a cancelled child return, without counting unrelated purchases', async () => {
    const order = await receive(41);
    const claim = await order.send(5);
    const [settled] = (await orders.settleReturn(businessId, order.id, claim.id, request())).returns;
    const sourceId = settled.settlements[0].id;
    const child = await order.send(3, sourceId);
    await movement({ kind: 'delivery', delta: -1 });
    await receive(100);
    await correct(child);
    const current = (await orders.findOne(businessId, order.id)).returns.find(row => row.id === claim.id)!;
    const amend = (actualQty: number) => orders.correctReturnSettlement(businessId, order.id, claim.id, sourceId, {
      ...request(), expectedVersion: current.settlementVersion, actualQty, expectedReturnedQty: 0,
    });
    await expect(amend(0)).rejects.toMatchObject({ status: 409 });
    await amend(1);
    expect(await product()).toMatchObject({ currentStock: 5, stockValue: '500' });
  });
});
