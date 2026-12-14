import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from '../products/products.service';
import { PurchaseOrdersService } from './purchase-orders.service';
import { CorrectPurchaseReceiptDto, ReceivePurchaseDto } from './dto';

describe('purchase receipts', () => {
  let dir: string, db: PrismaService, service: PurchaseOrdersService;
  let businessId: string, productId: string;
  const newBusiness = () => db.business.create({ data: {
    name: 'Toko', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
  } });
  const request = (unitPrice = 70) => ({
    requestId: randomUUID(), orderDate: '2026-12-14', vendorName: 'Pemasok', currencyCode: 'IDR',
    items: [{ productId, description: 'Buku', qty: 5, unitPrice }],
  });
  const receive = (itemId: string, qty: number, expectedReceivedQty = 0) => ({
    requestId: randomUUID(), items: [{ itemId, qty, expectedReceivedQty }],
  });
  const correct = (expectedQty: number, actualQty: number) => ({
    requestId: randomUUID(), expectedQty, actualQty, reason: 'Koreksi hasil hitung',
  });
  const product = () => db.product.findUniqueOrThrow({ where: { id: productId } });
  const products = () => new ProductsService(db, new AuditService(db));

  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-purchases-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    service = new PurchaseOrdersService(db);
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
  }, 30000);
  beforeEach(async () => {
    businessId = (await newBusiness()).id;
    productId = (await db.product.create({ data: {
      businessId, name: 'Buku', trackStock: true, price: 100, currentStock: 1, unitCost: 40, unitCostCurrencyCode: 'IDR',
    } })).id;
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('reconciles duplicate creates, partial and full stock intake, corrections and replacement deliveries', async () => {
    const payload = request();
    const [order, replay] = await Promise.all([service.create(businessId, payload), service.create(businessId, payload)]);
    expect(order.id).toBe(replay.id);
    expect(order.total).toBe(350);
    await expect(service.create(businessId, { ...payload, vendorName: 'Different' })).rejects.toMatchObject({ status: 409 });
    const itemId = order.items[0].id;
    const partial = receive(itemId, 3);
    const save = () => service.receiveStock(businessId, order.id, partial);
    const [a, b] = await Promise.all([save(), save()]);
    expect(a.history).toEqual(b.history);
    expect(a).toMatchObject({ status: 'sent', partial: true, items: [{ receivedQty: 3, remainingQty: 2 }] });
    expect(await product()).toMatchObject({ currentStock: 4, unitCost: 70n, unitCostCurrencyCode: 'IDR' });
    await expect(service.receiveStock(businessId, order.id, { ...receive(itemId, 2), requestId: partial.requestId })).rejects.toMatchObject({ status: 409 });
    await expect(service.receiveStock(businessId, order.id, receive(itemId, 2))).rejects.toMatchObject({ status: 409 });
    await expect(service.receiveStock(businessId, order.id, receive(itemId, 3, 3))).rejects.toMatchObject({ status: 409 });
    await expect(service.remove(businessId, order.id)).rejects.toMatchObject({ status: 409 });
    await expect(service.update(businessId, order.id, { status: 'cancelled' })).rejects.toMatchObject({ status: 409 });
    const finished = await service.receiveStock(businessId, order.id, receive(itemId, 2, 3));
    expect(finished).toMatchObject({ status: 'received', partial: false, items: [{ remainingQty: 0 }] });
    const receiptItemId = Number(a.history[0].items[0].id);
    const change = correct(3, 1);
    const amend = () => service.correctReceipt(businessId, order.id, receiptItemId, change);
    const [updated, duplicate] = await Promise.all([amend(), amend()]);
    expect(updated.history).toEqual(duplicate.history);
    expect(updated).toMatchObject({ partial: true, items: [{ receivedQty: 3, remainingQty: 2 }] });
    expect(updated.history.find(event => event.id === partial.requestId)?.items[0]).toMatchObject({
      qty: 3, actualQty: 1, corrections: [{ previousQty: 3, actualQty: 1, stockDelta: -2, reason: change.reason }],
    });
    await expect(service.correctReceipt(businessId, order.id, receiptItemId, correct(3, 0))).rejects.toMatchObject({ status: 409 });
    await save();
    expect((await product()).currentStock).toBe(4);
    await service.receiveStock(businessId, order.id, receive(itemId, 2, 3));
    expect((await product()).currentStock).toBe(6);
    expect(await db.auditLog.count({ where: { resourceId: order.id, action: 'correct' } })).toBe(1);
    expect(await db.auditLog.count({ where: { resourceId: order.id, action: 'receive' } })).toBe(3);
  });

  it('handles two stale devices and an already consumed delivery without partial writes', async () => {
    const order = await service.create(businessId, request());
    const attempt = () => service.receiveStock(businessId, order.id, receive(order.items[0].id, 2));
    const outcomes = await Promise.allSettled([attempt(), attempt()]);
    expect(outcomes.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const receipt = (await service.findOne(businessId, order.id)).history[0];
    await db.product.update({ where: { id: productId }, data: { currentStock: 1 } });
    await expect(service.correctReceipt(businessId, order.id, Number(receipt.items[0].id), correct(2, 0))).rejects.toMatchObject({ status: 409 });
    expect(await product()).toMatchObject({ currentStock: 1, unitCost: 70n });
    expect((await service.findOne(businessId, order.id)).history[0].items[0]).toMatchObject({ actualQty: 2, corrections: [] });
  });

  it('only rolls back the latest valid purchase cost and preserves subsequent manual edits', async () => {
    const add = async (price: number) => {
      const order = await service.create(businessId, request(price));
      const full = await service.receiveStock(businessId, order.id);
      return () => service.correctReceipt(businessId, order.id, Number(full.history[0].items[0].id), correct(5, 0));
    };
    const reverseFirst = await add(70);
    const reverseSecond = await add(80);
    await reverseFirst();
    expect((await product()).unitCost).toBe(80n);
    await reverseSecond();
    expect(await product()).toMatchObject({ currentStock: 1, unitCost: 40n });
    const reverseThird = await add(0);
    await db.product.update({ where: { id: productId }, data: { unitCost: 62, trackStock: false } });
    await reverseThird();
    expect(await product()).toMatchObject({ currentStock: 1, unitCost: 62n });
  });

  it('does not mistake a manual cost for a receipt at the same price when correcting in sequence', async () => {
    const add = async (price: number) => {
      const order = await service.create(businessId, request(price));
      const full = await service.receiveStock(businessId, order.id);
      return () => service.correctReceipt(businessId, order.id, Number(full.history[0].items[0].id), correct(5, 0));
    };
    const first = await add(70);
    const second = await add(80);
    await products().update(businessId, productId, { unitCost: 70 });
    await second();
    const third = await add(90);
    await third();
    await first();
    expect(await product()).toMatchObject({ currentStock: 1, unitCost: 70n });
  });

  it('isolates businesses and rolls back a partially applied batch when the second line fails', async () => {
    const other = (await newBusiness()).id;
    await expect(service.create(other, request())).rejects.toMatchObject({ status: 400 });
    const payload = request();
    payload.items.push({ ...payload.items[0], productId: (await db.product.create({ data: {
      businessId, name: 'Full', currentStock: 2147483647, trackStock: true,
    } })).id });
    const order = await service.create(businessId, payload);
    await expect(service.receiveStock(other, order.id)).rejects.toMatchObject({ status: 404 });
    await expect(service.receiveStock(businessId, order.id)).rejects.toMatchObject({ status: 409 });
    expect(await product()).toMatchObject({ currentStock: 1, unitCost: 40n });
    expect((await service.findOne(businessId, order.id)).history).toHaveLength(0);
    const first = order.items.find(item => item.productId === productId)!;
    const ok = await service.receiveStock(businessId, order.id, receive(first.id, 2));
    const undo = correct(2, 0);
    await expect(service.correctReceipt(other, order.id, Number(ok.history[0].items[0].id), undo)).rejects.toMatchObject({ status: 404 });
    expect((await product()).currentStock).toBe(3);
  });

  it('supports empty-body legacy intake, locks completed orders and pins minor units across business currency changes', async () => {
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
    await expect(service.create(businessId, request())).rejects.toMatchObject({ status: 409 });
    const order = await service.create(businessId, { ...request(1250), currencyCode: 'USD' });
    const full = await service.receiveStock(businessId, order.id);
    await service.receiveStock(businessId, order.id);
    expect(full).toMatchObject({ total: 6250, currencyMinorUnit: 2, status: 'received' });
    expect(await product()).toMatchObject({ currentStock: 6, unitCost: 1250n, unitCostCurrencyCode: 'USD' });
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'IDR' } });
    await expect(service.findOne(businessId, order.id)).resolves.toMatchObject({ currencyCode: 'USD', currencyMinorUnit: 2 });
    await expect(service.update(businessId, order.id, { items: request().items })).rejects.toMatchObject({ status: 409 });
    await service.correctReceipt(businessId, order.id, Number(full.history[0].items[0].id), correct(5, 0));
    await service.receiveStock(businessId, order.id);
    expect(await product()).toMatchObject({ currentStock: 1, unitCost: 40n, unitCostCurrencyCode: 'IDR' });
  });

  it('keeps legacy received records closed and rejects receipt by generic status changes', async () => {
    const order = await service.create(businessId, request());
    await expect(service.update(businessId, order.id, { status: 'received' as 'sent' })).rejects.toMatchObject({ status: 409 });
    await db.purchaseOrder.update({ where: { id: order.id }, data: { status: 'received', items: { updateMany: { where: {}, data: { receivedQty: 5 } } } } });
    expect((await service.findOne(businessId, order.id)).legacyReceived).toBe(true);
    await expect(service.receiveStock(businessId, order.id)).rejects.toMatchObject({ status: 409 });
    expect((await product()).currentStock).toBe(1);
  });

  it('preserves draft line IDs on failure and allows retrying status-only actions without duplicating effects', async () => {
    const [order, other] = await Promise.all([service.create(businessId, request()), service.create(businessId, request())]);
    expect(other.orderNumber).not.toBe(order.orderNumber);
    const missingProduct = { ...request().items[0], productId: 'missing' };
    await expect(service.update(businessId, order.id, { items: [missingProduct] })).rejects.toMatchObject({ status: 400 });
    expect((await service.findOne(businessId, order.id)).items[0].id).toBe(order.items[0].id);
    const updated = await service.update(businessId, order.id, { items: request(57).items });
    expect(updated).toMatchObject({ total: 285, items: [{ unitPrice: 57 }] });
    await service.update(businessId, order.id, { status: 'sent' });
    await service.update(businessId, order.id, { status: 'sent' });
    await expect(service.update(businessId, order.id, { items: request(60).items })).rejects.toMatchObject({ status: 409 });
    await service.update(businessId, order.id, { status: 'cancelled' });
    await service.update(businessId, order.id, { status: 'cancelled' });
    await expect(service.receiveStock(businessId, order.id)).rejects.toMatchObject({ status: 409 });
    expect((await product()).currentStock).toBe(1);
  });

  it('rejects malformed counts and accidental empty corrections before numeric coercion', async () => {
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } });
    for (const value of [{ items: [] }, { requestId: randomUUID() }, receive('a', 1.5), receive('a', 0)]) {
      await expect(pipe.transform(value, { type: 'body', metatype: ReceivePurchaseDto })).rejects.toMatchObject({ status: 400 });
    }
    for (const value of [{ ...correct(5, 0), actualQty: '' }, { ...correct(5, 0), reason: false }]) {
      await expect(pipe.transform(value, { type: 'body', metatype: CorrectPurchaseReceiptDto })).rejects.toMatchObject({ status: 400 });
    }
  });

  it('refuses malformed requests without treating them as full deliveries', async () => {
    const order = await service.create(businessId, request());
    await expect(service.receiveStock(businessId, order.id, [] as ReceivePurchaseDto)).rejects.toMatchObject({ status: 400 });
    await expect(service.correctReceipt(businessId, order.id, 1e30, correct(2, 0))).rejects.toMatchObject({ status: 400 });
    expect((await product()).currentStock).toBe(1);
  });

  it('rejects a stale catalog at creation and receipt, but replays already saved requests after tracking changes', async () => {
    const payload = request();
    const orderBody = { ...payload, items: [{ ...payload.items[0], expectedStockProductId: productId }] };
    await products().update(businessId, productId, { trackStock: false });
    await expect(service.create(businessId, orderBody)).rejects.toMatchObject({ status: 409 });
    await products().update(businessId, productId, { trackStock: true });
    const order = await service.create(businessId, orderBody);
    const first = receive(order.items[0].id, 2);
    const delivery = { ...first, items: [{ ...first.items[0], expectedStockProductId: productId }] };
    await service.receiveStock(businessId, order.id, delivery);
    await products().update(businessId, productId, { trackStock: false });
    expect((await service.create(businessId, orderBody)).id).toBe(order.id);
    expect((await service.receiveStock(businessId, order.id, delivery)).history).toHaveLength(1);
    const next = receive(order.items[0].id, 3, 2);
    const receiveRest = (expectedStockProductId: string | null) => service.receiveStock(businessId, order.id, {
      ...next, items: [{ ...next.items[0], expectedStockProductId }],
    });
    await expect(receiveRest(productId)).rejects.toMatchObject({ status: 409 });
    await products().update(businessId, productId, { trackStock: true });
    await expect(receiveRest(null)).rejects.toMatchObject({ status: 409 });
    expect(await service.findOne(businessId, order.id)).toMatchObject({ status: 'sent', items: [{ receivedQty: 2 }] });
    expect((await product()).currentStock).toBe(3);
    expect((await receiveRest(productId)).status).toBe('received');
    expect((await product()).currentStock).toBe(6);
  });

  it('never treats a removed tracked product as a manual line when a receipt dialog is stale', async () => {
    const order = await service.create(businessId, request());
    const intake = receive(order.items[0].id, 5);
    await db.product.delete({ where: { id: productId } });
    const stale = { ...intake, items: [{ ...intake.items[0], expectedStockProductId: productId }] };
    await expect(service.receiveStock(businessId, order.id, stale)).rejects.toMatchObject({ status: 409 });
    expect(await service.findOne(businessId, order.id)).toMatchObject({
      status: 'draft', items: [{ receivedQty: 0, product: null }], history: [],
    });
    const payload = request();
    const retry = { ...payload, items: [{ ...payload.items[0], expectedStockProductId: productId }] };
    await expect(service.create(businessId, retry)).rejects.toMatchObject({ status: 409 });
  });

  it('keeps products needed for pending orders and later corrections, including concurrent deletion', async () => {
    const order = await service.create(businessId, request());
    const remove = () => products().remove(businessId, productId);
    await expect(remove()).rejects.toMatchObject({ status: 409 });
    await service.update(businessId, order.id, { status: 'sent' });
    const [received] = await Promise.all([service.receiveStock(businessId, order.id), expect(remove()).rejects.toMatchObject({ status: 409 })]);
    expect(received.status).toBe('received');
    await products().update(businessId, productId, { trackStock: false });
    await expect(remove()).rejects.toMatchObject({ status: 409 });
    await service.correctReceipt(businessId, order.id, Number(received.history[0].items[0].id), correct(5, 0));
    await expect(remove()).rejects.toMatchObject({ status: 409 });
    const next = receive(order.items[0].id, 5);
    const untracked = { ...next, items: [{ ...next.items[0], expectedStockProductId: null }] };
    await service.receiveStock(businessId, order.id, untracked);
    expect((await product()).currentStock).toBe(1);
    await expect(remove()).resolves.toEqual({ success: true });
  });
});
