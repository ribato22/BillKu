import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { PrismaModule } from '../prisma/prisma.module';
import { PurchaseOrdersModule } from './purchase-orders.module';
import { AuditService } from '../audit/audit.service';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from '../products/products.service';
import { StockCountDto } from '../products/dto';
import { moveStock } from '../products/stock-ledger';
import { captureIssuedCosts, readInvoiceMargin } from '../invoices/invoice-margin';
import { PurchaseOrdersService } from './purchase-orders.service';
import {
  CorrectPurchaseReceiptDto, CorrectReturnSettlementDto, CorrectSupplierPaymentDto, PurchaseReturnDto,
  ReceivePurchaseDto, SettlePurchaseReturnDto, SupplierPaymentDto,
} from './dto';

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
  const installment = (amount: number, expectedRemainingAmount: number | string) => ({
    requestId: randomUUID(), amount, expectedRemainingAmount,
  });
  const correction = (actualAmount: number, expectedRemainingAmount: number | string, expectedRevision = 0) => ({
    requestId: randomUUID(), actualAmount, expectedRemainingAmount, expectedRevision,
    date: '2020-02-01', reason: 'Salah catat transfer',
  });
  const sendBack = (expectedVersion: string, qty: number, mode: PurchaseReturnDto['mode'] = 'refund') => ({
    requestId: randomUUID(), expectedVersion, qty, mode, reason: 'Kemasan rusak',
  });
  const settle = (refundMethod?: string) => ({ requestId: randomUUID(), date: jakartaDateKey(new Date()), refundMethod });
  const revise = (expectedVersion: string) => ({
    requestId: randomUUID(), date: jakartaDateKey(new Date()), expectedVersion, reason: 'Salah hitung',
  });
  // Historical databases can contain untracked items with outstanding receipts.
  const legacyTrackingOff = () => db.product.update({ where: { id: productId }, data: { trackStock: false } });
  const product = () => db.product.findUniqueOrThrow({ where: { id: productId } });
  const products = () => new ProductsService(db, new AuditService(db));
  const bank = async (date = '2020-01-01', currencyCode = 'IDR', owner = businessId) =>
    (await db.openingBalance.create({ data: {
      businessId: owner, kind: 'bank', account: 'Bank', accountKey: randomUUID(), amount: 0,
      date: new Date(date), currencyCode, currencyMinorUnit: currencyCode === 'IDR' ? 0 : 2,
    } })).id;
  const cash = async (amount: number) => (await db.openingBalance.create({ data: {
    businessId, kind: 'cash', account: 'Kas', accountKey: randomUUID(), amount,
    date: new Date('2020-01-01'), currencyCode: 'IDR', currencyMinorUnit: 0,
  } })).id;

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

  it('recovers purchase and supplier requests read-only, including corrected receipts, payments and refunds', async () => {
    const module = await Test.createTestingModule({ imports: [PrismaModule, PurchaseOrdersModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    const app = module.createNestApplication();
    try {
      await app.listen(0, '127.0.0.1');
      const root = (await app.getUrl()) + '/purchase-orders/requests/';
      const jwt = new JwtService({ secret: getJwtSecret() });
      const owner = await db.business.findUniqueOrThrow({ where: { id: businessId } });
      const other = await newBusiness();
      const staff = await db.businessMember.create({ data: { businessId, userId: other.userId, acceptedAt: new Date() } });
      const auth = (sub: string, active: string, membershipId?: string) => ({
        headers: { Authorization: 'Bearer ' + jwt.sign({ sub, businessId: active, membershipId, sessionVersion: 0, type: 'access' }) },
      });
      const session = auth(owner.userId, businessId);
      const inspect = async (path: string, caller = session) => {
        const res = await fetch(root + path, caller);
        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toContain('no-store');
        return (await res.json()).data;
      };
      const draft = { ...request(), orderDate: '2020-01-01' };
      const create = 'create/' + draft.requestId.toUpperCase();
      expect(await inspect(create)).toEqual({ status: 'missing', orderId: null });
      expect((await fetch(root + create)).status).toBe(401);
      expect((await fetch(root + create, auth(other.userId, businessId, staff.id))).status).toBe(403);
      expect((await fetch(root + 'create/malformed', session)).status).toBe(400);
      expect((await fetch(root + 'not-an-operation/' + randomUUID(), session)).status).toBe(400);
      const order = await service.create(businessId, draft);
      const scope = '?orderId=' + order.id;
      const intake = receive(order.items[0].id, 5);
      const line = (await service.receiveStock(businessId, order.id, intake)).history[0].items[0];
      const adjustment = correct(5, 4);
      await service.correctReceipt(businessId, order.id, Number(line.id), adjustment);
      const payment = { ...installment(260, 280), date: '2020-01-30' };
      const paymentId = (await service.paySupplier(businessId, order.id, payment)).payments[0].id;
      const amendment = correction(230, 20);
      const updated = await service.correctSupplierPayment(businessId, order.id, paymentId, amendment);
      const returned = sendBack(updated.history[0].items[0].returnVersion, 3);
      const [claim] = (await service.returnPurchase(businessId, order.id, Number(line.id), returned)).returns;
      const refund = settle('transfer');
      const [settled] = (await service.settleReturn(businessId, order.id, claim.id, refund)).returns;
      const part = settled.settlements[0];
      const revision = { ...revise(settled.settlementVersion), actualAmount: '80' };
      await service.correctReturnSettlement(businessId, order.id, claim.id, part.id, revision);
      const snapshot = () => Promise.all([service.findOne(businessId, order.id), product(), db.auditLog.count({ where: { businessId } })]);
      const before = await snapshot();
      const paths = [
        create, 'receive/' + intake.requestId + scope, 'payment/' + payment.requestId + scope,
        'payment-correction/' + amendment.requestId + scope + '&targetId=' + paymentId,
        'receipt-correction/' + adjustment.requestId + scope + '&targetId=' + line.id,
        'return/' + returned.requestId + scope + '&targetId=' + line.id,
        'settlement/' + refund.requestId + scope + '&targetId=' + claim.id,
        'settlement-correction/' + revision.requestId + scope + '&targetId=' + part.id + '&returnId=' + claim.id,
      ];
      for (const path of paths) {
        expect(await inspect(path)).toEqual({ status: 'saved', orderId: order.id });
        expect(await inspect(path, auth(other.userId, other.id))).toEqual({ status: 'missing', orderId: null });
      }
      expect((await fetch(root + paths[3] + 'wrong', session)).status).toBe(409);
      expect((await fetch(root + paths[7] + 'wrong', session)).status).toBe(409);
      expect((await fetch(root + paths[1] + 'wrong', session)).status).toBe(409);
      expect((await fetch(root + 'receive/' + intake.requestId, session)).status).toBe(400);
      expect(await snapshot()).toEqual(before);
      const abandoned = request();
      const deleted = await service.create(businessId, abandoned);
      await service.remove(businessId, deleted.id);
      expect(await inspect('create/' + abandoned.requestId)).toEqual({ status: 'deleted', orderId: null });
    } finally {
      await app.close();
    }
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
    expect(await product()).toMatchObject({ currentStock: 4, unitCost: 63n, stockValue: '250', unitCostCurrencyCode: 'IDR' });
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

  it('removes the original cost even if the first intake was into empty unpriced stock', async () => {
    await db.product.update({ where: { id: productId }, data: { currentStock: 0, unitCost: null, unitCostCurrencyCode: null } });
    const first = await service.create(businessId, request(50));
    const intake = await service.receiveStock(businessId, first.id, receive(first.items[0].id, 5));
    const second = await service.create(businessId, request(70));
    await service.receiveStock(businessId, second.id, receive(second.items[0].id, 5));
    expect(await product()).toMatchObject({ currentStock: 10, unitCost: 60n, stockValue: '600' });
    await service.correctReceipt(businessId, first.id, Number(intake.history[0].items[0].id), correct(5, 0));
    expect(await product()).toMatchObject({ currentStock: 5, unitCost: 70n, stockValue: '350' });
    await expect(products().stockCard((await newBusiness()).id, productId)).rejects.toMatchObject({ status: 404 });
  });

  it('preserves the exact carrying value through split delivery reversals and freezes the invoice line cost', async () => {
    const owner = (await db.business.findUniqueOrThrow({ where: { id: businessId } })).userId;
    const order = await service.create(businessId, request(41));
    await service.receiveStock(businessId, order.id, receive(order.items[0].id, 3));
    expect(await product()).toMatchObject({ currentStock: 4, unitCost: 41n, stockValue: '163' });
    const customer = await db.customer.create({ data: { name: 'Customer', businessId } });
    const invoice = await db.invoice.create({ data: {
      businessId, customerId: customer.id, invoiceNumber: 'INV-AVG', publicId: randomUUID(),
      issueDate: new Date(), dueDate: new Date(), status: 'sent', currencyCode: 'IDR', currencyMinorUnit: 0, subtotal: 400, total: 400,
      items: { create: [{ productId, description: 'Buku', qty: 4, unitPrice: 100, total: 400 }] },
    } });
    await db.$transaction(tx => captureIssuedCosts(tx, invoice.id, businessId, 'draft'));
    const sourceId = randomUUID();
    await db.$transaction(tx => moveStock(tx, { businessId, productId, kind: 'delivery', delta: -3, sourceId }));
    for (let i = 0; i < 3; i++) {
      await db.$transaction(tx => moveStock(tx, { businessId, productId, kind: 'delivery_correction', delta: 1,
        reverseSource: sourceId, previouslyReversed: i, sourceId: randomUUID() }));
    }
    expect(await product()).toMatchObject({ currentStock: 4, stockValue: '163' });
    await products().update(businessId, productId, { unitCost: 90 }, owner);
    expect((await product()).stockValue).toBe('360');
    expect(await readInvoiceMargin(db, invoice.id, businessId, owner)).toMatchObject({ totalCost: 163, grossProfit: 237 });
  });

  it('records each physical count once, validates actual quantities and blocks stale or negative changes', async () => {
    const actor = (await db.business.findUniqueOrThrow({ where: { id: businessId } })).userId;
    const count = { requestId: randomUUID(), actualStock: 4, expectedStock: 1, reason: 'Count' };
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } });
    for (const actualStock of [null, true, '0', -1, 0.5]) {
      await expect(pipe.transform({ ...count, actualStock }, { type: 'body', metatype: StockCountDto })).rejects.toMatchObject({ status: 400 });
    }
    const stock = products();
    const save = () => stock.changeStock(businessId, productId, actor, count);
    await Promise.all([save(), save()]);
    await expect(stock.update(businessId, productId, { currentStock: 1, name: 'Stale edit' }, actor)).rejects.toMatchObject({ status: 409 });
    expect(await product()).toMatchObject({ name: 'Buku', currentStock: 4 });
    await expect(stock.changeStock(businessId, productId, actor, { ...count, actualStock: 3 })).rejects.toMatchObject({ status: 409 });
    await expect(stock.changeStock(businessId, productId, actor, { ...count, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await expect(stock.changeStock(businessId, productId, actor, { adjustment: -5 })).rejects.toMatchObject({ status: 409 });
    expect((await stock.stockCard(businessId, productId)).entries).toMatchObject([
      { kind: 'count', previousStock: 1, delta: 3, currentStock: 4, stockValue: '160' },
    ]);
  });

  it('handles two stale devices and an already consumed delivery without partial writes', async () => {
    const order = await service.create(businessId, request());
    const attempt = () => service.receiveStock(businessId, order.id, receive(order.items[0].id, 2));
    const outcomes = await Promise.allSettled([attempt(), attempt()]);
    expect(outcomes.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const receipt = (await service.findOne(businessId, order.id)).history[0];
    await products().changeStock(businessId, productId, (await db.business.findUniqueOrThrow({ where: { id: businessId } })).userId,
      { adjustment: -2, requestId: randomUUID() });
    await expect(service.correctReceipt(businessId, order.id, Number(receipt.items[0].id), correct(2, 0))).rejects.toMatchObject({ status: 409 });
    expect(await product()).toMatchObject({ currentStock: 1, unitCost: 60n });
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
    expect(await product()).toMatchObject({ unitCost: 73n, stockValue: '440' });
    await reverseSecond();
    expect(await product()).toMatchObject({ currentStock: 1, unitCost: 40n });
    const reverseThird = await add(0);
    await products().update(businessId, productId, { unitCost: 62 });
    await legacyTrackingOff();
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
    await expect(service.receiveStock(businessId, order.id)).rejects.toMatchObject({ status: 409 });
    await products().update(businessId, productId, { unitCost: 1250, unitCostCurrencyCode: 'USD' });
    const full = await service.receiveStock(businessId, order.id);
    await service.receiveStock(businessId, order.id);
    expect(full).toMatchObject({ total: 6250, currencyMinorUnit: 2, status: 'received' });
    expect(await product()).toMatchObject({ currentStock: 6, unitCost: 1250n, unitCostCurrencyCode: 'USD' });
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'IDR' } });
    await expect(service.findOne(businessId, order.id)).resolves.toMatchObject({ currencyCode: 'USD', currencyMinorUnit: 2 });
    await expect(service.update(businessId, order.id, { items: request().items })).rejects.toMatchObject({ status: 409 });
    await service.correctReceipt(businessId, order.id, Number(full.history[0].items[0].id), correct(5, 0));
    await service.receiveStock(businessId, order.id);
    expect(await product()).toMatchObject({ currentStock: 1, unitCost: 1250n, unitCostCurrencyCode: 'USD' });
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

  it('previews, corrects and cancels the original return without double-counting a credit or stock', async () => {
    const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01' });
    const received = await service.receiveStock(businessId, order.id);
    const line = received.history[0].items[0];
    const original = sendBack(line.returnVersion, 3);
    const post = () => service.returnPurchase(businessId, order.id, Number(line.id), original);
    const [row] = (await post()).returns;
    expect(row).toMatchObject({ maxCorrectableQty: 5, tracksStock: true, activeSettlement: false, correction: null });
    expect(await product()).toMatchObject({ currentStock: 3, stockValue: '180' });
    const module = await Test.createTestingModule({ imports: [PrismaModule, PurchaseOrdersModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true,
      transformOptions: { enableImplicitConversion: true } }));
    try {
      await app.listen(0, '127.0.0.1');
      const jwt = new JwtService({ secret: getJwtSecret() });
      const owner = await db.business.findUniqueOrThrow({ where: { id: businessId } });
      const url = (await app.getUrl()) + '/purchase-orders/' + order.id + '/returns/';
      const call = async (id: string, body: object, preview = false, user = owner) => {
        const response = await fetch(url + id + '/corrections' + (preview ? '/preview' : ''), {
          method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json',
            Authorization: 'Bearer ' + jwt.sign({ sub: user.userId, businessId: user.id, sessionVersion: 0, type: 'access' }) } });
        return { status: response.status, data: (await response.json()).data };
      };
      const input = { actualQty: 1, expectedVersion: row.correctionVersion };
      for (const qty of [false, '0', null, 1.5, -1]) {
        expect((await call(row.id, { ...input, actualQty: qty }, true)).status).toBe(400);
      }
      expect((await call(row.id, input, true, await newBusiness())).status).toBe(404);
      const review = await call(row.id, input, true);
      expect(review.data).toMatchObject({ previousQty: 3, actualQty: 1, stockDelta: 2, previousDebt: 140,
        remainingAmount: 280, creditAmount: 70, refundAmount: 0, total: 70 });
      expect((await product()).currentStock).toBe(3);
      const confirm = { ...input, requestId: randomUUID(), reason: 'Terhitung tiga kali', reviewVersion: review.data.reviewVersion };
      expect((await call(row.id, { ...confirm, actualQty: 0 })).status).toBe(409);
      const result = await call(row.id, confirm);
      expect(result.status).toBe(201);
      expect(result.data).toMatchObject({ remainingAmount: 280, paidAmount: 0, pendingRefundAmount: 0 });
      const amended = result.data.returns.find((r: { qty: number }) => r.qty === 1);
      expect(result.data.returns).toContainEqual(expect.objectContaining({
        id: row.id, qty: 0, correction: expect.objectContaining({ previousQty: 3, actualQty: 1, replacementId: amended.id }),
      }));
      expect(await product()).toMatchObject({ currentStock: 5, stockValue: '320' });
      expect((await call(row.id, confirm)).data).toEqual(result.data);
      expect((await call(row.id, { ...confirm, requestId: randomUUID() })).status).toBe(409);
      expect((await post()).remainingAmount).toBe(280);
      await expect(service.findRequest(businessId, 'return-correction', confirm.requestId,
        { orderId: order.id, targetId: row.id })).resolves.toMatchObject({ status: 'saved', orderId: order.id });
      const cancel = { actualQty: 0, expectedVersion: amended.correctionVersion };
      const check = await call(amended.id, cancel, true);
      expect(check.data).toMatchObject({ remainingAmount: 350, stockDelta: 1 });
      const body = { ...cancel, reviewVersion: check.data.reviewVersion, requestId: randomUUID(), reason: 'Tidak jadi retur' };
      expect((await call(amended.id, body)).data).toMatchObject({ remainingAmount: 350, pendingRefundAmount: 0 });
      expect((await call(amended.id, body)).status).toBe(201);
      expect(await product()).toMatchObject({ currentStock: 6, stockValue: '390' });
      expect(await db.stockMovement.count({ where: { productId, kind: 'purchase_return_correction' } })).toBe(2);
      expect(await db.supplierPayment.count({ where: { purchaseOrderId: order.id } })).toBe(0);
    } finally { await app.close(); }
  });

  it('keeps supplier cash intact, rejects stale or locked corrections and releases only an unsettled refund', async () => {
    const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01' });
    await service.receiveStock(businessId, order.id);
    const line = (await service.paySupplier(businessId, order.id, installment(300, 350))).history[0].items[0];
    const [claim] = (await service.returnPurchase(businessId, order.id, Number(line.id), sendBack(line.returnVersion, 4))).returns;
    const check = (expectedVersion = claim.correctionVersion) => service.previewReturnCorrection(businessId, order.id, claim.id,
      { expectedVersion, actualQty: 2 });
    const view = await check();
    expect(view).toMatchObject({ previousDebt: 0, creditAmount: 50, refundAmount: 90, remainingAmount: 0, stockDelta: 2 });
    const change = { requestId: randomUUID(), actualQty: 2, expectedVersion: claim.correctionVersion,
      reviewVersion: view.reviewVersion, reason: 'Koreksi' };
    const paid = await service.settleReturn(businessId, order.id, claim.id, settle('transfer'));
    const current = paid.returns[0];
    expect(current.activeSettlement).toBe(true);
    await expect(check(current.correctionVersion)).rejects.toThrow(/penyelesaian/);
    const undone = await service.correctReturnSettlement(businessId, order.id, claim.id, current.settlements[0].id,
      { ...revise(current.settlementVersion), actualAmount: 0 });
    await expect(service.correctReturn(businessId, order.id, claim.id, change)).rejects.toMatchObject({ status: 409 });
    const expectedVersion = undone.returns[0].correctionVersion;
    const confirm = { ...change, expectedVersion, reviewVersion: (await check(expectedVersion)).reviewVersion };
    await db.business.update({ where: { id: businessId }, data: { closedThrough: jakartaDateKey(new Date()).slice(0, 7) } });
    await expect(service.correctReturn(businessId, order.id, claim.id, confirm)).rejects.toThrow(/sudah ditutup/);
    expect(await db.purchaseReturnCorrection.count({ where: { returnId: claim.id } })).toBe(0);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
    const corrected = await service.correctReturn(businessId, order.id, claim.id, confirm);
    expect(corrected).toMatchObject({ receivedAmount: 210, paidAmount: 210, pendingRefundAmount: 90, netPaidAmount: 300 });
    expect(corrected.payments).toEqual(undone.payments);
    expect(await product()).toMatchObject({ currentStock: 4, stockValue: '250' });
  });

  it('revises a replacement claim upward and preserves stock if there is a later change or a failed commit', async () => {
    const order = await service.create(businessId, request());
    const line = (await service.receiveStock(businessId, order.id)).history[0].items[0];
    const [row] = (await service.returnPurchase(businessId, order.id, Number(line.id), sendBack(line.returnVersion, 1, 'replacement'))).returns;
    const input = { actualQty: 4, expectedVersion: row.correctionVersion };
    const review = () => service.previewReturnCorrection(businessId, order.id, row.id, input);
    const proposal = await review();
    expect(proposal).toMatchObject({ previousDebt: 350, remainingAmount: 350, stockDelta: -3, refundAmount: 0 });
    const body = { ...input, requestId: randomUUID(), reason: 'Empat rusak', reviewVersion: proposal.reviewVersion };
    const save = () => service.correctReturn(businessId, order.id, row.id, body);
    await db.$transaction(tx => moveStock(tx, { businessId, productId, delta: 1, kind: 'adjustment' }));
    await expect(save()).rejects.toMatchObject({ status: 409 });
    body.reviewVersion = (await review()).reviewVersion;
    const before = await product();
    await db.$executeRawUnsafe("CREATE TRIGGER reject_correction BEFORE INSERT ON purchase_return_corrections BEGIN SELECT RAISE(ABORT, 'rollback'); END");
    try {
      await expect(save()).rejects.toThrow();
      expect(await product()).toEqual(before);
      expect((await service.findOne(businessId, order.id)).returns).toEqual([row]);
    } finally { await db.$executeRawUnsafe('DROP TRIGGER reject_correction'); }
    expect(await save()).toMatchObject({ remainingAmount: 350, pendingReplacementQty: 4 });
    expect((await product()).currentStock).toBe(3);
    await expect(service.settleReturn(businessId, order.id, row.id, settle())).rejects.toMatchObject({ status: 409 });
  });

  it('refuses archived products in new orders but still receives prior purchases once', async () => {
    const body = request();
    const old = await service.create(businessId, body);
    await db.$executeRaw`UPDATE products SET archived_at=CURRENT_TIMESTAMP WHERE id=${productId}`;
    await expect(service.create(businessId, request())).rejects.toMatchObject({ status: 400 });
    expect((await service.create(businessId, body)).id).toBe(old.id);
    const input = receive(old.items[0].id, 5);
    await service.receiveStock(businessId, old.id, input);
    expect((await service.receiveStock(businessId, old.id, input)).history).toHaveLength(1);
    expect((await product()).currentStock).toBe(6);
  });

  it('rejects a stale catalog at creation and receipt, but replays already saved requests after tracking changes', async () => {
    const payload = request();
    const orderBody = { ...payload, items: [{ ...payload.items[0], expectedStockProductId: productId }] };
    await legacyTrackingOff();
    await expect(service.create(businessId, orderBody)).rejects.toMatchObject({ status: 409 });
    await products().update(businessId, productId, { trackStock: true });
    const order = await service.create(businessId, orderBody);
    const first = receive(order.items[0].id, 2);
    const delivery = { ...first, items: [{ ...first.items[0], expectedStockProductId: productId }] };
    await service.receiveStock(businessId, order.id, delivery);
    await legacyTrackingOff();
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
    await legacyTrackingOff();
    await expect(remove()).rejects.toMatchObject({ status: 409 });
    await service.correctReceipt(businessId, order.id, Number(received.history[0].items[0].id), correct(5, 0));
    await expect(remove()).rejects.toMatchObject({ status: 409 });
    const next = receive(order.items[0].id, 5);
    const untracked = { ...next, items: [{ ...next.items[0], expectedStockProductId: null }] };
    await service.receiveStock(businessId, order.id, untracked);
    expect((await product()).currentStock).toBe(1);
    await expect(remove()).rejects.toMatchObject({ status: 409 });
  });

  it('recognizes credit only on receipt and prevents concurrent or replayed overpayment across businesses', async () => {
    const payload = { ...request(50_000), orderDate: '2020-01-01', dueDate: '2020-01-31' };
    const order = await service.create(businessId, payload);
    expect(order).toMatchObject({ paymentTerms: 'credit', remainingAmount: 0, overdue: false, payments: [] });
    await expect(service.create(businessId, { ...payload, dueDate: '2020-01-30' })).rejects.toMatchObject({ status: 409 });
    expect(await service.payables(businessId)).toEqual([]);
    const pay = (body: SupplierPaymentDto) => service.paySupplier(businessId, order.id, body);
    await expect(pay(installment(5, 5))).rejects.toMatchObject({ status: 409 });
    const partial = await service.receiveStock(businessId, order.id, receive(order.items[0].id, 3));
    expect(partial).toMatchObject({ total: 250_000, receivedAmount: 150_000, paidAmount: 0, remainingAmount: 150_000, overdue: true });
    const body = { ...installment(50_000, 150_000), date: '2020-01-22', note: 'Pertama' };
    const other = (await newBusiness()).id;
    await expect(service.paySupplier(other, order.id, body)).rejects.toMatchObject({ status: 404 });
    expect(await service.payables(other)).toEqual([]);
    const [first, replay] = await Promise.all([pay(body), pay(body)]);
    expect(first.payments).toEqual(replay.payments);
    expect(first).toMatchObject({ paidAmount: 50_000, remainingAmount: 100_000, payments: [{
      kind: 'installment', amount: 50_000, date: new Date('2020-01-21T17:00:00Z'), note: 'Pertama',
    }] });
    await expect(pay({ ...body, amount: 50_001 })).rejects.toMatchObject({ status: 409 });
    await expect(pay(installment(100_001, 100_000))).rejects.toMatchObject({ status: 409 });
    const competing = await Promise.allSettled([pay(installment(80_000, 100_000)), pay(installment(80_000, 100_000))]);
    expect(competing.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await service.payables(businessId)).toMatchObject([{
      currencyCode: 'IDR', remainingAmount: 20_000, overdueAmount: 20_000, orders: [{ id: order.id }],
    }]);
    const receiptId = Number(partial.history[0].items[0].id);
    await expect(service.correctReceipt(businessId, order.id, receiptId, correct(3, 2))).rejects.toMatchObject({ status: 409 });
    expect((await product()).currentStock).toBe(4);
    expect((await service.findOne(businessId, order.id)).history[0].items[0]).toMatchObject({ actualQty: 3, corrections: [] });
    const full = await service.receiveStock(businessId, order.id, receive(order.items[0].id, 2, 3));
    expect(full).toMatchObject({ remainingAmount: 120_000, receivedAmount: 250_000, paidAmount: 130_000 });
    const amended = await service.correctReceipt(businessId, order.id, receiptId, correct(3, 2));
    expect(amended).toMatchObject({ remainingAmount: 70_000, receivedAmount: 200_000, paidAmount: 130_000 });
    await pay(installment(70_000, 70_000));
    expect(await service.payables(businessId)).toEqual([]);
    expect((await pay(body)).payments).toHaveLength(3);
    expect(await db.auditLog.count({ where: { resourceId: order.id, action: 'pay-supplier' } })).toBe(3);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
  });

  it('uses the actual WIB posting instant for stock receipts, returns and cash adjustments', async () => {
    const order = await service.create(businessId, { ...request(), paymentTerms: 'cash', orderDate: '2020-01-01' });
    const receipt = receive(order.items[0].id, 3);
    const receiveAgain = () => service.receiveStock(businessId, order.id, receipt);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2020-01-31T16:59:59.999Z'));
    try {
      const posted = await receiveAgain();
      const line = posted.history[0].items[0];
      const correction = correct(3, 2);
      const adjust = () => service.correctReceipt(businessId, order.id, Number(line.id), correction);
      await db.business.update({ where: { id: businessId }, data: { closedThrough: '2020-01' } });
      expect(await receiveAgain()).toEqual(posted);
      await expect(service.receiveStock(businessId, order.id, receive(order.items[0].id, 2, 3)))
        .rejects.toMatchObject({ status: 409 });
      await expect(service.returnPurchase(businessId, order.id, Number(line.id), sendBack(line.returnVersion, 1)))
        .rejects.toMatchObject({ status: 409 });
      await expect(adjust()).rejects.toMatchObject({ status: 409 });
      expect(await service.findOne(businessId, order.id)).toEqual(posted);
      expect((await product()).currentStock).toBe(4);
      clock.mockReturnValue(Date.parse('2020-01-31T17:00:00Z'));
      const corrected = await adjust();
      expect(corrected.payments).toMatchObject([
        { kind: 'correction', amount: -70, date: new Date('2020-01-31T17:00:00Z') },
        { kind: 'cash', amount: 210, date: new Date('2020-01-31T16:59:59.999Z') },
      ]);
      expect((await product()).currentStock).toBe(3);
    } finally { clock.mockRestore(); }
  });

  it('locks prior supplier payments by WIB posting month but allows retries and later signed corrections', async () => {
    const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01' });
    await service.receiveStock(businessId, order.id);
    const original = { ...installment(200, 350), date: '2020-01-30' };
    const paid = await service.paySupplier(businessId, order.id, original);
    const amend = (body: CorrectSupplierPaymentDto) =>
      service.correctSupplierPayment(businessId, order.id, paid.payments[0].id, body);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2020-01' } });
    expect(await service.paySupplier(businessId, order.id, original)).toEqual(paid);
    const pay = { ...installment(50, 150), date: '2020-01-31' };
    await expect(service.paySupplier(businessId, order.id, pay)).rejects.toMatchObject({ status: 409 });
    const change = correction(170, 150);
    await expect(amend({ ...change, date: '2020-01-31' })).rejects.toMatchObject({ status: 409 });
    expect(await service.findOne(businessId, order.id)).toEqual(paid);
    const corrected = await amend(change);
    expect(corrected).toMatchObject({ paidAmount: 170, remainingAmount: 180, payments: [
      { kind: 'installment_correction', date: new Date('2020-01-31T17:00:00Z'), amount: -30 },
      { kind: 'installment', amount: 200 },
    ] });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2020-02' } });
    expect(await amend(change)).toEqual(corrected);
    expect(await db.auditLog.count({ where: { resourceId: order.id, action: 'correct-supplier-payment' } })).toBe(1);
  });

  it.each(['refund', 'replacement'] as const)('checks settlement and correction dates of %s claims after replay', async mode => {
    const order = await service.create(businessId, { ...request(), paymentTerms: 'cash', orderDate: '2020-01-01' });
    const line = (await service.receiveStock(businessId, order.id)).history[0].items[0];
    const [claim] = (await service.returnPurchase(businessId, order.id, Number(line.id),
      sendBack(line.returnVersion, 4, mode))).returns;
    await db.purchaseReturn.update({ where: { id: claim.id }, data: { createdAt: new Date('2020-01-01') } });
    const paid = mode === 'refund';
    const submit = (body: SettlePurchaseReturnDto) => service.settleReturn(businessId, order.id, claim.id, body);
    const part = { requestId: randomUUID(), expectedVersion: claim.settlementVersion, date: '2020-01-29',
      ...(paid ? { refundMethod: 'transfer', amount: 140 } : { qty: 2 }) };
    const settled = await submit(part);
    const received = settled.returns[0];
    const amend = (body: CorrectReturnSettlementDto) =>
      service.correctReturnSettlement(businessId, order.id, claim.id, received.settlements[0].id, body);
    const correction = { ...revise(received.settlementVersion), date: '2020-01-31',
      ...(paid ? { actualAmount: 70 } : { actualQty: 1 }) };
    const stock = await product();
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2020-01' } });
    expect(await submit(part)).toEqual(settled);
    await expect(submit({ ...part, requestId: randomUUID(), expectedVersion: received.settlementVersion }))
      .rejects.toMatchObject({ status: 409 });
    await expect(amend(correction)).rejects.toMatchObject({ status: 409 });
    expect(await service.findOne(businessId, order.id)).toEqual(settled);
    expect(await product()).toEqual(stock);
    const open = { ...correction, date: '2020-02-01' };
    const corrected = await amend(open);
    expect(corrected).toMatchObject(paid ? { pendingRefundAmount: 210 } : { pendingReplacementQty: 3 });
    const rest = { requestId: randomUUID(), expectedVersion: corrected.returns[0].settlementVersion, date: open.date,
      ...(paid ? { refundMethod: 'transfer', amount: 210 } : { qty: 3 }) };
    const completed = await submit(rest);
    expect(completed).toMatchObject({ pendingReplacementQty: 0, pendingRefundAmount: 0 });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2020-02' } });
    expect(await amend(open)).toEqual(completed);
    expect(await submit(rest)).toEqual(completed);
  });

  it('posts only the installment difference on its WIB date, keeps audit history and reopens settled debt once', async () => {
    const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01', dueDate: '2020-01-31' });
    await service.receiveStock(businessId, order.id);
    const first = { ...installment(300, 350), date: '2020-01-30', note: 'Transfer' };
    const paymentId = (await service.paySupplier(businessId, order.id, first)).payments[0].id;
    await service.paySupplier(businessId, order.id, { ...installment(50, 50), date: '2020-01-31' });
    expect(await service.payables(businessId)).toEqual([]);
    const amend = (body: CorrectSupplierPaymentDto) => service.correctSupplierPayment(businessId, order.id, paymentId, body);
    const change = correction(200, '0');
    const [reduced, retry] = await Promise.all([amend(change), amend(change)]);
    expect(reduced).toEqual(retry);
    expect(reduced).toMatchObject({
      paidAmount: 250, remainingAmount: 100, overdue: true, payments: [
        { kind: 'installment_correction', correctsPaymentId: paymentId, amount: -100, previousAmount: 300,
          actualAmount: 200, note: change.reason, date: new Date('2020-01-31T17:00:00Z'), revision: 1 },
        { kind: 'installment', amount: 50, actualAmount: 50, revision: 0 },
        { id: paymentId, kind: 'installment', amount: 300, actualAmount: 200, note: first.note,
          date: new Date('2020-01-29T17:00:00Z'), lastChangeDate: new Date('2020-01-31T17:00:00Z'), revision: 1 },
      ],
    });
    await expect(service.correctSupplierPayment(businessId, order.id, reduced.payments[0].id, correction(0, 100)))
      .rejects.toMatchObject({ status: 409 });
    const restored = await amend(correction(300, 100, 1));
    expect(restored).toMatchObject({ paidAmount: 350, remainingAmount: 0 });
    expect(restored.payments[0]).toMatchObject({ amount: 100, revision: 2, previousAmount: 200, actualAmount: 300 });
    // The balance is the same as it was at revision zero, but that dialog is now stale.
    await expect(amend(correction(100, 0, 0))).rejects.toMatchObject({ status: 409 });
    const cancellation = correction(0, 0, 2);
    const cancelled = await amend(cancellation);
    expect(cancelled).toMatchObject({ paidAmount: 50, receivedAmount: 350, remainingAmount: 300 });
    expect(cancelled.payments[0]).toMatchObject({ kind: 'installment_cancellation', amount: -300, actualAmount: 0, revision: 3 });
    expect(cancelled.payments.find(row => row.id === paymentId)).toMatchObject({ amount: 300, actualAmount: 0, revision: 3 });
    expect(await amend(cancellation)).toEqual(cancelled);
    expect(await amend(change)).toEqual(cancelled);
    expect(await service.paySupplier(businessId, order.id, first)).toEqual(cancelled);
    await expect(amend(correction(1, 300, 3))).rejects.toMatchObject({ status: 409 });
    expect(await service.payables(businessId)).toMatchObject([{ remainingAmount: 300, overdueAmount: 300 }]);
    expect(await db.auditLog.count({ where: { resourceId: order.id, action: 'correct-supplier-payment' } })).toBe(3);
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    expect(await product()).toMatchObject({ currentStock: 6, stockValue: '390' });
    expect(() => JSON.stringify(cancelled)).not.toThrow();
  });

  it('rejects invalid, cross-order and concurrent installment corrections and changed retries', async () => {
    const newOrder = async () => {
      const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01' });
      await service.receiveStock(businessId, order.id);
      return service.paySupplier(businessId, order.id, { ...installment(100, 350), date: '2020-01-31' });
    };
    const order = await newOrder(), other = await newOrder();
    const paymentId = order.payments[0].id;
    const amend = (body: CorrectSupplierPaymentDto) => service.correctSupplierPayment(businessId, order.id, paymentId, body);
    const change = correction(150, 250);
    await expect(service.correctSupplierPayment((await newBusiness()).id, order.id, paymentId, change)).rejects.toMatchObject({ status: 404 });
    await expect(service.correctSupplierPayment(businessId, other.id, paymentId, change)).rejects.toMatchObject({ status: 404 });
    for (const overrides of [
      { reason: ' ' }, { date: '2020-01-30' }, { date: '2020-02-30' }, { date: '2999-01-01' },
      { actualAmount: -1 }, { actualAmount: 0.5 }, { expectedRemainingAmount: '0250' },
    ]) {
      await expect(amend({ ...change, ...overrides })).rejects.toMatchObject({ status: 400 });
    }
    for (const overrides of [{ actualAmount: 100 }, { actualAmount: 351 }, { expectedRemainingAmount: 251 }]) {
      await expect(amend({ ...change, ...overrides })).rejects.toMatchObject({ status: 409 });
    }
    const bodies = [change, correction(160, 250)];
    const competing = await Promise.allSettled(bodies.map(amend));
    expect(competing.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const accepted = bodies[competing.findIndex(row => row.status === 'fulfilled')];
    const saved = await amend(accepted);
    expect(saved.payments).toHaveLength(2);
    expect(saved.paidAmount).toBe(accepted.actualAmount);
    for (const overrides of [
      { reason: 'Alasan lain' }, { date: '2020-02-02' }, { expectedRevision: 1 }, { actualAmount: 0 }, { expectedRemainingAmount: 240 },
    ]) {
      await expect(amend({ ...accepted, ...overrides })).rejects.toMatchObject({ status: 409 });
    }
    await expect(service.correctSupplierPayment(businessId, other.id, other.payments[0].id, accepted)).rejects.toMatchObject({ status: 409 });
    await expect(amend({ ...correction(0, saved.remainingAmount, 1), date: '2020-01-31' })).rejects.toMatchObject({ status: 400 });
    expect(await service.findOne(businessId, order.id)).toEqual(saved);
  });

  it('requires an explicit numeric zero and a reason to cancel a supplier installment', async () => {
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } });
    const parse = (overrides: object) => pipe.transform({ ...correction(0, 0), ...overrides }, { type: 'body', metatype: CorrectSupplierPaymentDto });
    await expect(parse({})).resolves.toMatchObject({ actualAmount: 0 });
    for (const actualAmount of [null, false, '', '0', undefined, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(parse({ actualAmount })).rejects.toMatchObject({ status: 400 });
    }
    for (const overrides of [{ reason: '  ' }, { reason: 'X'.repeat(301) }, { expectedRevision: false }, { date: '2020-01-01T00:00:00Z' }]) {
      await expect(parse(overrides)).rejects.toMatchObject({ status: 400 });
    }
  });

  it('accepts only explicit account IDs on the payment, receipt and refund endpoints', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true } });
    for (const [metatype, payload] of [
      [ReceivePurchaseDto, receive('item', 1)], [SupplierPaymentDto, installment(50, 350)],
      [SettlePurchaseReturnDto, settle('transfer')],
    ] as const) {
      const parse = (cashAccountId: unknown) => pipe.transform({ ...payload, cashAccountId }, { type: 'body', metatype });
      await expect(parse('acct')).resolves.toMatchObject({ cashAccountId: 'acct' });
      for (const invalid of [null, false, 42, '', '  ', 'a'.repeat(129)]) {
        await expect(parse(invalid)).rejects.toMatchObject({ status: 400 });
      }
    }
  });

  it('validates the installment account on its WIB date and preserves reassignment when replayed', async () => {
    const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01' });
    const cashAccountId = await bank('2020-01-21T17:00:00Z');
    const receipt = receive(order.items[0].id, 5);
    await expect(service.receiveStock(businessId, order.id, { ...receipt, cashAccountId })).rejects.toMatchObject({ status: 400 });
    await service.receiveStock(businessId, order.id, receipt);
    const body = { ...installment(100, 350), date: '2020-01-22' };
    const pay = (id?: string) => service.paySupplier(businessId, order.id, { ...body, cashAccountId: id });
    const other = (await newBusiness()).id;
    for (const invalid of [await bank('2020-01-22T17:00:00Z'), await bank(undefined, 'USD'), await bank(undefined, 'IDR', other)]) {
      await expect(pay(invalid)).rejects.toMatchObject({ status: 400 });
    }
    const paid = await pay(cashAccountId);
    expect(paid).toMatchObject({ remainingAmount: 250, payments: [{ cashAccountId, amount: 100 }] });
    const updated = await bank();
    await db.supplierPayment.update({ where: { id: paid.payments[0].id }, data: { cashAccountId: updated } });
    await expect(pay(cashAccountId)).resolves.toMatchObject({ remainingAmount: 250, payments: [{ cashAccountId: updated }] });
    await expect(pay(updated)).rejects.toMatchObject({ status: 409 });
    await expect(pay()).rejects.toMatchObject({ status: 409 });
  });

  it('rolls back stock, costs and the receipt when a cash purchase exceeds available funds', async () => {
    const order = await service.create(businessId, { ...request(), paymentTerms: 'cash' });
    const cashAccountId = await cash(280);
    const before = () => Promise.all([service.findOne(businessId, order.id), product(),
      db.stockMovement.count({ where: { businessId } }), db.auditLog.count({ where: { businessId } })]);
    const original = await before();
    const save = (body: ReceivePurchaseDto) => service.receiveStock(businessId, order.id, { ...body, cashAccountId });
    await expect(save(receive(order.items[0].id, 5))).rejects.toMatchObject({ status: 409 });
    expect(await before()).toEqual(original);
    const exact = receive(order.items[0].id, 4);
    const result = await save(exact);
    expect(result).toMatchObject({ paidAmount: 280, payments: [{ amount: 280, cashAccountId }] });
    expect(await save(exact)).toEqual(result);
    await expect(save(receive(order.items[0].id, 1, 4))).rejects.toMatchObject({ status: 409 });
    expect((await product()).currentStock).toBe(5);
  });

  it('charges cash only for the extra amount of a supplier installment and honors retries at zero funds', async () => {
    const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01' });
    await service.receiveStock(businessId, order.id, receive(order.items[0].id, 5));
    const cashAccountId = await cash(150);
    const pay = (amount: number) => service.paySupplier(businessId, order.id, {
      ...installment(amount, 350), date: '2020-01-30', cashAccountId,
    });
    await expect(pay(151)).rejects.toMatchObject({ status: 409 });
    const first = await pay(100);
    const change = (body: CorrectSupplierPaymentDto) =>
      service.correctSupplierPayment(businessId, order.id, first.payments[0].id, body);
    await expect(change(correction(151, 250))).rejects.toMatchObject({ status: 409 });
    expect(await service.findOne(businessId, order.id)).toEqual(first);
    const exact = correction(150, 250);
    const last = await change(exact);
    expect(last).toMatchObject({ paidAmount: 150, remainingAmount: 200 });
    expect(await change(exact)).toEqual(last);
    await expect(change(correction(0, 200, 1))).resolves.toMatchObject({ paidAmount: 0 });
    const payment = { ...installment(150, 350), cashAccountId };
    const saved = await service.paySupplier(businessId, order.id, payment);
    expect(await service.paySupplier(businessId, order.id, payment)).toEqual(saved);
  });

  it('keeps a supplier refund intact when the cash was already spent and allows only the remaining reduction', async () => {
    const order = await service.create(businessId, { ...request(), paymentTerms: 'cash' });
    const full = await service.receiveStock(businessId, order.id, receive(order.items[0].id, 5));
    const line = full.history[0].items[0];
    const pending = await service.returnPurchase(businessId, order.id, Number(line.id), sendBack(line.returnVersion, 2));
    const claim = pending.returns[0];
    const cashAccountId = await cash(0);
    const refund = await service.settleReturn(businessId, order.id, claim.id, {
      ...settle('cash'), expectedVersion: claim.settlementVersion, amount: 140, cashAccountId,
    });
    const other = await service.create(businessId, { ...request(), paymentTerms: 'cash' });
    await service.receiveStock(businessId, other.id, { ...receive(other.items[0].id, 1), cashAccountId });
    const before = await service.findOne(businessId, order.id);
    const entry = refund.returns[0];
    expect(entry.settlements[0].cashAccountId).toBe(cashAccountId);
    expect(entry.settlements[0]).not.toHaveProperty('requestId');
    expect(refund.payments[0]).not.toHaveProperty('requestId');
    const change = (body: CorrectReturnSettlementDto) =>
      service.correctReturnSettlement(businessId, order.id, claim.id, entry.settlements[0].id, body);
    await expect(change({ ...revise(entry.settlementVersion), actualAmount: 0 })).rejects.toMatchObject({ status: 409 });
    expect(await service.findOne(businessId, order.id)).toEqual(before);
    const body = { ...revise(entry.settlementVersion), actualAmount: 70 };
    const corrected = await change(body);
    expect(corrected.pendingRefundAmount).toBe(70);
    expect(await change(body)).toEqual(corrected);
  });

  it('attributes only paid cash receipts, keeping the original request after correction and reassignment', async () => {
    const order = await service.create(businessId, { ...request(), paymentTerms: 'cash' });
    const body = receive(order.items[0].id, 5);
    const save = (cashAccountId: string) => service.receiveStock(businessId, order.id, { ...body, cashAccountId });
    await expect(save(await bank(undefined, 'USD'))).rejects.toMatchObject({ status: 400 });
    const original = await bank();
    const full = await save(original);
    expect(full.payments).toMatchObject([{ kind: 'cash', amount: 350, cashAccountId: original }]);
    const updated = await bank();
    await db.supplierPayment.update({ where: { id: full.payments[0].id }, data: { cashAccountId: updated } });
    const corrected = await service.correctReceipt(businessId, order.id, Number(full.history[0].items[0].id), correct(5, 4));
    expect(corrected.payments.find(row => row.kind === 'correction')).toMatchObject({ amount: -70, cashAccountId: null });
    await expect(save(original)).resolves.toEqual(corrected);
    await expect(save(updated)).rejects.toMatchObject({ status: 409 });
    const free = await service.create(businessId, { ...request(0), paymentTerms: 'cash' });
    await expect(service.receiveStock(businessId, free.id, { ...receive(free.items[0].id, 5), cashAccountId: updated }))
      .rejects.toMatchObject({ status: 400 });
    expect((await product()).currentStock).toBe(5);
  });

  it('attributes each supplier refund independently of the payment and never assigns a replacement to an account', async () => {
    const order = await service.create(businessId, { ...request(), paymentTerms: 'cash' });
    const purchaseBank = await bank();
    const full = await service.receiveStock(businessId, order.id, { ...receive(order.items[0].id, 5), cashAccountId: purchaseBank });
    const line = full.history[0].items[0];
    const pending = await service.returnPurchase(businessId, order.id, Number(line.id), sendBack(line.returnVersion, 2));
    const claim = pending.returns[0];
    const body = { ...settle('transfer'), expectedVersion: claim.settlementVersion, amount: 100 };
    const refund = (cashAccountId: string) => service.settleReturn(businessId, order.id, claim.id, { ...body, cashAccountId });
    await expect(refund(await bank('2999-01-01'))).rejects.toMatchObject({ status: 400 });
    const refundBank = await bank();
    const paid = await refund(refundBank);
    expect(paid.pendingRefundAmount).toBe(40);
    const part = paid.payments.find(row => row.kind === 'supplier_refund')!;
    expect(part).toMatchObject({ amount: -100, cashAccountId: refundBank });
    await db.supplierPayment.update({ where: { id: part.id }, data: { cashAccountId: purchaseBank } });
    const retry = await refund(refundBank);
    expect(retry.payments).toHaveLength(2);
    expect(retry.payments.every(row => row.cashAccountId === purchaseBank)).toBe(true);
    await expect(refund(purchaseBank)).rejects.toMatchObject({ status: 409 });
    const replacement = await service.returnPurchase(businessId, order.id, Number(line.id),
      sendBack(retry.history[0].items[0].returnVersion, 1, 'replacement'));
    const replacementId = replacement.returns.find(row => row.mode === 'replacement')!.id;
    await expect(service.settleReturn(businessId, order.id, replacementId, { ...settle(), cashAccountId: refundBank }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('pays each delivery once for cash, including untracked lines and signed correction history', async () => {
    const payload = request();
    const order = await service.create(businessId, {
      ...payload, paymentTerms: 'cash', orderDate: '2020-01-01',
      items: [...payload.items, { description: 'Ongkir', unitPrice: 25, qty: 1 }],
    });
    const tracked = order.items.find(item => item.productId === productId)!;
    const charge = order.items.find(item => !item.productId)!;
    const first = receive(tracked.id, 2);
    first.items.push({ itemId: charge.id, qty: 1, expectedReceivedQty: 0 });
    const save = () => service.receiveStock(businessId, order.id, first);
    const [partial] = await Promise.all([save(), save()]);
    expect(partial).toMatchObject({ paidAmount: 165, receivedAmount: 165, remainingAmount: 0, payments: [{ amount: 165, kind: 'cash' }] });
    const line = partial.history[0].items.find(item => item.itemId === tracked.id)!;
    await service.receiveStock(businessId, order.id, receive(tracked.id, 3, 2));
    const change = correct(2, 1);
    const amend = () => service.correctReceipt(businessId, order.id, Number(line.id), change);
    await Promise.all([amend(), amend()]);
    const detail = await save();
    expect(detail).toMatchObject({ paidAmount: 305, receivedAmount: 305, remainingAmount: 0 });
    expect(detail.payments.map(p => p.amount).sort((a, b) => Number(a) - Number(b))).toEqual([-70, 165, 210]);
    expect(detail.payments.find(p => p.kind === 'correction')).toMatchObject({ note: change.reason });
    await expect(service.correctSupplierPayment(businessId, order.id, detail.payments[0].id, correction(0, 0)))
      .rejects.toMatchObject({ status: 409 });
    expect(await service.payables(businessId)).toEqual([]);
    await expect(service.paySupplier(businessId, order.id, installment(1, 1))).rejects.toMatchObject({ status: 409 });
    expect(await db.expense.count({ where: { businessId } })).toBe(0);
    expect(() => JSON.stringify(detail)).not.toThrow();
  });

  it('keeps the receipt closed and cash unchanged until the supplier actually refunds the order once', async () => {
    const order = await service.create(businessId, { ...request(), paymentTerms: 'cash' });
    const received = await service.receiveStock(businessId, order.id);
    const line = received.history[0].items[0];
    const body = sendBack(line.returnVersion, 2);
    const save = (dto = body) => service.returnPurchase(businessId, order.id, Number(line.id), dto);
    const other = (await newBusiness()).id;
    await expect(service.returnPurchase(other, order.id, Number(line.id), body)).rejects.toMatchObject({ status: 404 });
    const [pending, duplicate] = await Promise.all([save(), save()]);
    expect(duplicate).toEqual(pending);
    expect(pending).toMatchObject({
      status: 'received', items: [{ receivedQty: 5, remainingQty: 0 }], history: [{ items: [{ actualQty: 5, returnedQty: 2, returnableQty: 3 }] }],
      remainingAmount: 0, receivedAmount: 210, paidAmount: 210, netPaidAmount: 350, pendingRefundAmount: 140,
      payments: [{ kind: 'cash', amount: 350 }], returns: [{ receiptItemId: line.id, status: 'pending', qty: 2,
        creditAmount: 0, refundAmount: 140, reason: body.reason, description: 'Buku', settlementActorName: null }],
    });
    expect(await product()).toMatchObject({ currentStock: 4, stockValue: '250' });
    expect((await service.findAll(businessId)).data[0]).toMatchObject({ pendingRefundAmount: 140, netPaidAmount: 350 });
    expect(await service.payables(businessId)).toMatchObject([{ remainingAmount: 0, pendingRefundAmount: 140, overdueAmount: 0 }]);
    await expect(save({ ...body, qty: 1 })).rejects.toMatchObject({ status: 409 });
    await expect(save({ ...body, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await expect(service.correctReceipt(businessId, order.id, Number(line.id), correct(5, 1))).rejects.toMatchObject({ status: 409 });
    const returnId = pending.returns[0].id;
    const payment = settle('transfer');
    const confirm = (dto = payment) => service.settleReturn(businessId, order.id, returnId, dto);
    await expect(service.settleReturn(other, order.id, returnId, payment)).rejects.toMatchObject({ status: 404 });
    for (const invalid of [settle(), settle('invalid'), { ...payment, date: '2020-01-01' }, { ...payment, date: '2999-01-01' }]) {
      await expect(confirm(invalid)).rejects.toMatchObject({ status: 400 });
    }
    const [done, retry] = await Promise.all([confirm(), confirm()]);
    expect(done).toEqual(retry);
    expect(await save()).toEqual(done);
    expect(done).toMatchObject({ remainingAmount: 0, paidAmount: 210, netPaidAmount: 210, pendingRefundAmount: 0,
      returns: [{ status: 'settled', refundMethod: 'transfer', settlementActorName: pending.returns[0].actorName }] });
    expect(done.payments).toContainEqual(expect.objectContaining({ amount: -140, kind: 'supplier_refund' }));
    expect(done.payments).toHaveLength(2);
    expect(await service.payables(businessId)).toEqual([]);
    await expect(confirm({ ...payment, refundMethod: 'cash' })).rejects.toMatchObject({ status: 409 });
    await expect(confirm(settle('cash'))).rejects.toMatchObject({ status: 409 });
    const adjusted = await service.correctReceipt(businessId, order.id, Number(line.id), correct(5, 4));
    expect(adjusted).toMatchObject({ remainingAmount: 0, paidAmount: 140, receivedAmount: 140,
      history: [{ items: [{ actualQty: 4, returnedQty: 2, returnableQty: 2 }] }] });
    expect(await product()).toMatchObject({ currentStock: 3, stockValue: '180' });
    expect(await db.auditLog.count({ where: { resourceId: order.id, action: 'return-purchase' } })).toBe(1);
    expect(await db.auditLog.count({ where: { resourceId: order.id, action: 'settle-purchase-return' } })).toBe(1);
    expect(() => JSON.stringify(adjusted)).not.toThrow();
  });

  it('applies credit before a refund, rejects stale splits and reserves the claim during installment corrections', async () => {
    const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01' });
    const received = await service.receiveStock(businessId, order.id);
    const original = received.history[0].items[0];
    const paid = await service.paySupplier(businessId, order.id, { ...installment(300, 350), date: '2020-01-15' });
    const send = (dto: PurchaseReturnDto) => service.returnPurchase(businessId, order.id, Number(original.id), dto);
    await expect(send(sendBack(original.returnVersion, 2))).rejects.toMatchObject({ status: 409 });
    const version = paid.history[0].items[0].returnVersion;
    const competing = await Promise.allSettled([send(sendBack(version, 2)), send(sendBack(version, 2))]);
    expect(competing.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const pending = await service.findOne(businessId, order.id);
    expect(pending).toMatchObject({ receivedAmount: 210, paidAmount: 210, remainingAmount: 0,
      netPaidAmount: 300, pendingRefundAmount: 90, returns: [{ creditAmount: 50, refundAmount: 90 }] });
    const amend = (amount: number) => service.correctSupplierPayment(businessId, order.id, paid.payments[0].id, correction(amount, 0));
    await expect(amend(89)).rejects.toMatchObject({ status: 409 });
    expect(await amend(200)).toMatchObject({ remainingAmount: 100, pendingRefundAmount: 90, netPaidAmount: 200 });
    const done = await service.settleReturn(businessId, order.id, pending.returns[0].id, settle('cash'));
    expect(done).toMatchObject({ pendingRefundAmount: 0, paidAmount: 110, netPaidAmount: 110, remainingAmount: 100 });
    const credit = await send(sendBack(done.history[0].items[0].returnVersion, 1));
    expect(credit).toMatchObject({ receivedAmount: 140, remainingAmount: 30, paidAmount: 110, pendingRefundAmount: 0 });
    const automatic = credit.returns.find(row => row.creditAmount === 70)!;
    expect(automatic).toMatchObject({ status: 'settled', refundAmount: 0, refundMethod: null });
    await expect(service.settleReturn(businessId, order.id, automatic.id, settle('cash'))).rejects.toMatchObject({ status: 409 });
    expect(credit.payments).toHaveLength(3);
  });

  it('restores the original replacement cost even after depletion, with no duplicate stock or new charge', async () => {
    await db.product.update({ where: { id: productId }, data: { currentStock: 0 } });
    const order = await service.create(businessId, request(41));
    const receipt = await service.receiveStock(businessId, order.id);
    const line = receipt.history[0].items[0];
    const sent = await service.returnPurchase(businessId, order.id, Number(line.id), sendBack(line.returnVersion, 5, 'replacement'));
    expect(sent).toMatchObject({ remainingAmount: 205, pendingRefundAmount: 0, pendingReplacementQty: 5,
      returns: [{ mode: 'replacement', total: 205, refundAmount: 0, creditAmount: 0, status: 'pending' }] });
    expect(await service.payables(businessId)).toMatchObject([{ remainingAmount: 205, pendingReplacementQty: 5 }]);
    expect(await product()).toMatchObject({ currentStock: 0, stockValue: '0' });
    const returnId = sent.returns[0].id;
    const confirm = (dto: SettlePurchaseReturnDto) => service.settleReturn(businessId, order.id, returnId, dto);
    await expect(confirm(settle('cash'))).rejects.toMatchObject({ status: 400 });
    const resend = () => service.returnPurchase(businessId, order.id, Number(line.id),
      sendBack(sent.history[0].items[0].returnVersion, 1, 'replacement'));
    await expect(resend()).rejects.toMatchObject({ status: 409 });
    const body = settle();
    await db.product.update({ where: { id: productId }, data: { unitCostCurrencyCode: 'USD' } });
    await expect(confirm(body)).rejects.toMatchObject({ status: 409 });
    expect((await service.findOne(businessId, order.id)).pendingReplacementQty).toBe(5);
    await db.product.update({ where: { id: productId }, data: { unitCostCurrencyCode: 'IDR' } });
    const another = await service.create(businessId, request(61));
    await service.receiveStock(businessId, another.id);
    const [done, retry] = await Promise.all([confirm(body), confirm(body)]);
    expect(done).toEqual(retry);
    expect(done).toMatchObject({ status: 'received', paidAmount: 0, remainingAmount: 205, pendingReplacementQty: 0, payments: [],
      history: [{ items: [{ returnableQty: 0 }] }], returns: [{ status: 'settled' }] });
    expect(await product()).toMatchObject({ currentStock: 10, unitCost: 51n, stockValue: '510' });
    expect(await db.stockMovement.count({ where: { businessId, sourceId: returnId } })).toBe(2);
  });

  it('settles untracked returns without inventory changes or rounding large pending balances', async () => {
    const order = await service.create(businessId, {
      ...request(), paymentTerms: 'cash', items: [{ description: 'Manual', unitPrice: Number.MAX_SAFE_INTEGER, qty: 3 }],
    });
    const received = await service.receiveStock(businessId, order.id);
    const original = received.history[0].items[0];
    const refund = await service.returnPurchase(businessId, order.id, Number(original.id), sendBack(original.returnVersion, 2));
    const other = await service.returnPurchase(businessId, order.id, Number(original.id),
      sendBack(refund.history[0].items[0].returnVersion, 1, 'replacement'));
    expect(other).toMatchObject({ pendingRefundAmount: '18014398509481982', pendingReplacementQty: 1,
      paidAmount: Number.MAX_SAFE_INTEGER, netPaidAmount: '27021597764222973' });
    const exchangeId = other.returns.find(row => row.mode === 'replacement')!.id;
    const confirmed = await service.settleReturn(businessId, order.id, exchangeId, settle());
    expect(confirmed.pendingReplacementQty).toBe(0);
    const result = await service.settleReturn(businessId, order.id, refund.returns[0].id, settle('transfer'));
    expect(result.netPaidAmount).toBe(Number.MAX_SAFE_INTEGER);
    expect(result.payments).toContainEqual(expect.objectContaining({ kind: 'supplier_refund', amount: '-18014398509481982' }));
    expect(await db.stockMovement.count({ where: { businessId } })).toBe(0);
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it('records each partial refund exactly once, holds the balance open and protects stale full-settlement requests', async () => {
    const order = await service.create(businessId, { ...request(100), paymentTerms: 'cash' });
    const received = await service.receiveStock(businessId, order.id);
    const line = received.history[0].items[0];
    const sent = await service.returnPurchase(businessId, order.id, Number(line.id), sendBack(line.returnVersion, 5));
    const [claim] = sent.returns;
    const submit = (body: SettlePurchaseReturnDto) => service.settleReturn(businessId, order.id, claim.id, body);
    const one = { ...settle('transfer'), amount: '200', expectedVersion: claim.settlementVersion };
    for (const amount of [0, -1, 1.2, NaN, Number.MAX_SAFE_INTEGER + 1, '1.0', '-1', '0002', '9223372036854775808']) {
      await expect(submit({ ...one, amount })).rejects.toMatchObject({ status: 400 });
    }
    for (const invalid of [{ ...one, qty: 1 }, { ...settle('cash'), amount: 1 }, { ...one, amount: undefined }]) {
      await expect(submit(invalid)).rejects.toMatchObject({ status: 400 });
    }
    const [partial, retry] = await Promise.all([submit(one), submit(one)]);
    expect(retry).toEqual(partial);
    expect(partial).toMatchObject({ paidAmount: 0, remainingAmount: 0, pendingRefundAmount: 300, netPaidAmount: 300,
      returns: [{ refundAmount: 500, remainingRefundAmount: 300, status: 'pending', settledAt: null,
        settlements: [{ amount: 200, qty: 0, returnableQty: 0, refundMethod: 'transfer' }] }] });
    expect(await service.payables(businessId)).toMatchObject([{ pendingRefundAmount: 300, remainingAmount: 0 }]);
    const part = partial.returns[0].settlements[0];
    await expect(service.returnPurchase(businessId, order.id, Number(line.id),
      { ...sendBack(part.returnVersion, 1), sourceSettlementId: part.id })).rejects.toMatchObject({ status: 404 });
    await expect(submit({ ...one, amount: 250 })).rejects.toMatchObject({ status: 409 });
    await expect(submit({ ...one, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await expect(submit(settle('cash'))).rejects.toMatchObject({ status: 409 });
    const two = { ...settle('cash'), amount: 300, expectedVersion: partial.returns[0].settlementVersion };
    await expect(submit({ ...two, amount: 301 })).rejects.toMatchObject({ status: 409 });
    const competing = await Promise.allSettled([submit(two), submit({ ...two, requestId: randomUUID() })]);
    expect(competing.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const closed = await submit(one);
    expect(closed).toMatchObject({ pendingRefundAmount: 0, netPaidAmount: 0,
      returns: [{ status: 'settled', refundAmount: 500, remainingRefundAmount: 0 }] });
    expect(closed.returns[0].settlements).toHaveLength(2);
    expect(closed.payments.filter(row => row.kind === 'supplier_refund').map(row => row.amount).sort()).toEqual([-200, -300]);
    expect(await service.payables(businessId)).toEqual([]);
    expect(await db.auditLog.count({ where: { resourceId: order.id, action: 'settle-purchase-return' } })).toBe(2);
    expect(await product()).toMatchObject({ currentStock: 1, stockValue: '40' });
  });

  it('keeps cash in exact minor units between partial payments, using the most recent WIB date as the lower bound', async () => {
    const order = await service.create(businessId, {
      ...request(), paymentTerms: 'cash', items: [{ description: 'Manual', unitPrice: Number.MAX_SAFE_INTEGER, qty: 2 }],
    });
    const invoice = await service.receiveStock(businessId, order.id);
    const original = invoice.history[0].items[0];
    const sent = await service.returnPurchase(businessId, order.id, Number(original.id), sendBack(original.returnVersion, 2));
    const [claim] = sent.returns;
    const submit = (body: SettlePurchaseReturnDto) => service.settleReturn(businessId, order.id, claim.id, body);
    await db.purchaseReturn.update({ where: { id: claim.id }, data: { createdAt: new Date('2020-01-01T16:59:59Z') } });
    const part = await submit({ ...settle('transfer'), amount: '9007199254740993', date: '2020-02-01', expectedVersion: claim.settlementVersion });
    expect(part.returns[0].settlements[0]).toMatchObject({ date: new Date('2020-01-31T17:00:00Z'), amount: '9007199254740993' });
    expect(part.pendingRefundAmount).toBe(9007199254740989);
    const body = { ...settle('cash'), amount: part.pendingRefundAmount, expectedVersion: part.returns[0].settlementVersion };
    await expect(submit({ ...body, date: '2020-01-31' })).rejects.toMatchObject({ status: 400 });
    const done = await submit(body);
    expect(done.netPaidAmount).toBe(0);
    expect(() => JSON.stringify(done)).not.toThrow();
  });

  it('keeps replacement shipments distinct across repeated returns, receipts and physical stock corrections', async () => {
    const order = await service.create(businessId, request(100));
    const received = await service.receiveStock(businessId, order.id);
    const line = received.history[0].items[0];
    const send = (dto: PurchaseReturnDto) => service.returnPurchase(businessId, order.id, Number(line.id), dto);
    const [claim] = (await send(sendBack(line.returnVersion, 4, 'replacement'))).returns;
    const post = (dto: SettlePurchaseReturnDto) => service.settleReturn(businessId, order.id, claim.id, dto);
    const part = { ...settle(), qty: 2, expectedVersion: claim.settlementVersion };
    for (const invalid of [{ qty: 0 }, { qty: 1.2 }, { qty: -1 }, { amount: 2 }, { refundMethod: 'cash' }]) {
      await expect(post({ ...part, ...invalid })).rejects.toMatchObject({ status: 400 });
    }
    await expect(post({ ...part, qty: 5 })).rejects.toMatchObject({ status: 409 });
    const [partial, retry] = await Promise.all([post(part), post(part)]);
    expect(retry).toEqual(partial);
    expect(partial).toMatchObject({ pendingReplacementQty: 2, remainingAmount: 500,
      returns: [{ status: 'pending', remainingReplacementQty: 2, settlements: [{ qty: 2, amount: 0, returnableQty: 2 }] }] });
    expect(await product()).toMatchObject({ currentStock: 4, stockValue: '340' });
    const source = partial.returns[0].settlements[0];
    const second = { ...sendBack(source.returnVersion, 1, 'replacement'), sourceSettlementId: source.id };
    await expect(send({ ...second, qty: 3 })).rejects.toMatchObject({ status: 409 });
    await expect(send({ ...second, sourceSettlementId: undefined })).rejects.toMatchObject({ status: 409 });
    const unrelated = await service.create(businessId, { ...request(), items: [{ qty: 1, description: 'Other', unitPrice: 100 }] });
    const anotherLine = (await service.receiveStock(businessId, unrelated.id)).history[0].items[0];
    await expect(service.returnPurchase(businessId, unrelated.id, Number(anotherLine.id), second)).rejects.toMatchObject({ status: 404 });
    const [repeated, duplicate] = await Promise.all([send(second), send(second)]);
    expect(duplicate).toEqual(repeated);
    expect(repeated.pendingReplacementQty).toBe(3);
    expect(repeated.history[0].items[0]).toMatchObject({ returnedQty: 4, returnableQty: 1 });
    expect(repeated.returns.find(row => row.id === claim.id)?.settlements[0]).toMatchObject({ returnedQty: 1, returnableQty: 1 });
    await expect(send({ ...second, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await expect(send({ ...second, sourceSettlementId: undefined })).rejects.toMatchObject({ status: 409 });
    const child = repeated.returns.find(row => row.sourceSettlementId === source.id)!;
    const exchanged = await service.settleReturn(businessId, order.id, child.id, { ...settle(), qty: 1, expectedVersion: child.settlementVersion });
    const next = exchanged.returns.find(row => row.id === child.id)!.settlements[0];
    const refunded = await send({ ...sendBack(next.returnVersion, 1), sourceSettlementId: next.id });
    expect(refunded.remainingAmount).toBe(400);
    expect(refunded.pendingReplacementQty).toBe(2);
    await expect(post(settle())).rejects.toMatchObject({ status: 409 });
    const finished = await post({ ...settle(), qty: 2, expectedVersion: partial.returns[0].settlementVersion });
    expect(finished).toMatchObject({ pendingReplacementQty: 0, remainingAmount: 400, payments: [] });
    expect(finished.returns.find(row => row.id === claim.id)?.settlements).toHaveLength(2);
    expect(await product()).toMatchObject({ currentStock: 5, stockValue: '440' });
    const adjusted = await service.correctReceipt(businessId, order.id, Number(line.id), correct(5, 4));
    expect(adjusted.history[0].items[0]).toMatchObject({ actualQty: 4, returnedQty: 4, returnableQty: 0 });
    expect(await product()).toMatchObject({ currentStock: 4, stockValue: '340' });
    expect(await post(part)).toEqual(adjusted);
  });

  it('preserves the original retry and stock movement IDs on pre-upgrade replacement settlements', async () => {
    const order = await service.create(businessId, request());
    const line = (await service.receiveStock(businessId, order.id)).history[0].items[0];
    const sent = await service.returnPurchase(businessId, order.id, Number(line.id), sendBack(line.returnVersion, 5, 'replacement'));
    const [claim] = sent.returns;
    const legacy = settle();
    const post = (dto: SettlePurchaseReturnDto) => service.settleReturn(businessId, order.id, claim.id, dto);
    const closed = await post(legacy);
    await db.purchaseReturnSettlement.update({ where: { id: claim.id }, data: { payloadHash: null } });
    expect(await post(legacy)).toEqual(closed);
    await expect(post({ ...legacy, qty: 5, expectedVersion: claim.settlementVersion })).rejects.toMatchObject({ status: 409 });
    const incoming = closed.returns[0].settlements[0];
    expect(incoming).toMatchObject({ id: claim.id, qty: 5, returnableQty: 5 });
    const again = await service.returnPurchase(businessId, order.id, Number(line.id),
      { ...sendBack(incoming.returnVersion, 1), sourceSettlementId: incoming.id });
    expect(again.remainingAmount).toBe(280);
    expect(again.history[0].items[0].returnableQty).toBe(0);
    expect(await product()).toMatchObject({ currentStock: 5, stockValue: '320' });
  });

  it('corrects a supplier refund by signed differences only, including cancellation, ABA and lost responses', async () => {
    const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01' });
    await service.receiveStock(businessId, order.id);
    const line = (await service.paySupplier(businessId, order.id, installment(300, 350))).history[0].items[0];
    const [claim] = (await service.returnPurchase(businessId, order.id, Number(line.id), sendBack(line.returnVersion, 4))).returns;
    const original = settle('transfer');
    const settled = await service.settleReturn(businessId, order.id, claim.id, original);
    const part = settled.returns[0].settlements[0];
    const amend = (dto: CorrectReturnSettlementDto) => service.correctReturnSettlement(businessId, order.id, claim.id, part.id, dto);
    const first = { ...revise(settled.returns[0].settlementVersion), actualAmount: '100' };
    await expect(service.correctReturnSettlement((await newBusiness()).id, order.id, claim.id, part.id, first))
      .rejects.toMatchObject({ status: 404 });
    await expect(amend({ ...first, actualAmount: 231 })).rejects.toMatchObject({ status: 409 });
    await expect(amend({ ...first, actualAmount: 230 })).rejects.toMatchObject({ status: 409 });
    for (const invalid of [{ reason: '  ' }, { actualAmount: -1 }, { actualAmount: 1.1 }, { actualAmount: '00' },
      { actualAmount: Number.MAX_SAFE_INTEGER + 1 }, { actualAmount: undefined }, { actualQty: 1 }, { date: '2099-01-01' }]) {
      await expect(amend({ ...first, ...invalid })).rejects.toMatchObject({ status: 400 });
    }
    const [reduced, retry] = await Promise.all([amend(first), amend(first)]);
    expect(retry).toEqual(reduced);
    expect(reduced).toMatchObject({ receivedAmount: 70, paidAmount: 70, remainingAmount: 0, netPaidAmount: 200,
      pendingRefundAmount: 130, returns: [{ status: 'pending', settledAt: null, creditAmount: 50, refundAmount: 230,
        remainingRefundAmount: 130, settlements: [{ amount: 100, cancelled: false, corrections: [
          { reason: first.reason, previousAmount: 230, actualAmount: 100, actorName: part.actorName },
        ] }] }] });
    expect(await service.payables(businessId)).toMatchObject([{ remainingAmount: 0, pendingRefundAmount: 130 }]);
    expect(reduced.payments).toContainEqual(expect.objectContaining({ kind: 'supplier_refund_correction', amount: 130 }));
    await expect(amend({ ...first, reason: 'Lain' })).rejects.toMatchObject({ status: 409 });
    const restored = await amend({ ...revise(reduced.returns[0].settlementVersion), actualAmount: 230 });
    expect(restored).toMatchObject({ pendingRefundAmount: 0, netPaidAmount: 70, returns: [{ status: 'settled' }] });
    expect(restored.payments).toContainEqual(expect.objectContaining({ kind: 'supplier_refund_correction', amount: -130 }));
    expect(await service.payables(businessId)).toEqual([]);
    await expect(amend({ ...first, requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    const cancel = { ...revise(restored.returns[0].settlementVersion), actualAmount: 0 };
    const raced = await Promise.allSettled([amend(cancel), amend({ ...cancel, requestId: randomUUID() })]);
    expect(raced.map(row => row.status).sort()).toEqual(['fulfilled', 'rejected']);
    const cancelled = await amend(first);
    expect(cancelled).toMatchObject({ pendingRefundAmount: 230, netPaidAmount: 300, remainingAmount: 0,
      returns: [{ status: 'pending', settlements: [{ cancelled: true, amount: 0 }] }] });
    expect(await service.settleReturn(businessId, order.id, claim.id, original)).toEqual(cancelled);
    await expect(amend({ ...revise(cancelled.returns[0].settlementVersion), actualAmount: 1 })).rejects.toMatchObject({ status: 409 });
    const paid = await service.settleReturn(businessId, order.id, claim.id,
      { ...settle('cash'), expectedVersion: cancelled.returns[0].settlementVersion, amount: 230 });
    expect(paid).toMatchObject({ netPaidAmount: 70, pendingRefundAmount: 0, returns: [{ status: 'settled' }] });
    expect(paid.payments.reduce((sum, payment) => sum + BigInt(payment.amount), 0n)).toBe(70n);
    expect(await db.auditLog.count({ where: { action: 'correct-purchase-return-settlement', resourceId: order.id } })).toBe(3);
    expect(await product()).toMatchObject({ currentStock: 2, stockValue: '110' });
    expect(() => JSON.stringify(paid)).not.toThrow();
  });

  it('reopens and closes replacement claims without invalidating the original receipt or returned descendants', async () => {
    const order = await service.create(businessId, request(100));
    const line = (await service.receiveStock(businessId, order.id)).history[0].items[0];
    const send = (dto: PurchaseReturnDto) => service.returnPurchase(businessId, order.id, Number(line.id), dto);
    const [claim] = (await send(sendBack(line.returnVersion, 4, 'replacement'))).returns;
    const received = await service.settleReturn(businessId, order.id, claim.id, settle());
    const part = received.returns[0].settlements[0];
    const amend = (dto: CorrectReturnSettlementDto) => service.correctReturnSettlement(businessId, order.id, claim.id, part.id, dto);
    const body = { ...revise(received.returns[0].settlementVersion), actualQty: 2, expectedReturnedQty: 0 };
    const [partial, retry] = await Promise.all([amend(body), amend(body)]);
    expect(retry).toEqual(partial);
    expect(partial).toMatchObject({ remainingAmount: 500, pendingReplacementQty: 2, payments: [],
      returns: [{ status: 'pending', settlements: [{ qty: 2, returnableQty: 2, corrections: [{ previousQty: 4, actualQty: 2 }] }] }] });
    expect(await product()).toMatchObject({ currentStock: 4, stockValue: '340' });
    await expect(send({ ...sendBack(part.returnVersion, 1), sourceSettlementId: part.id })).rejects.toMatchObject({ status: 409 });
    const active = partial.returns[0];
    const child = { ...sendBack(active.settlements[0].returnVersion, 1), sourceSettlementId: part.id };
    const sent = await send(child);
    expect(sent.remainingAmount).toBe(400);
    const stale = { ...revise(active.settlementVersion), actualQty: 1, expectedReturnedQty: 0 };
    await expect(amend(stale)).rejects.toMatchObject({ status: 409 });
    await expect(amend({ ...stale, actualQty: 0, expectedReturnedQty: 1 })).rejects.toMatchObject({ status: 409 });
    await expect(amend({ ...stale, actualQty: 5, expectedReturnedQty: 1 })).rejects.toMatchObject({ status: 409 });
    const done = await amend({ ...stale, actualQty: 4, expectedReturnedQty: 1 });
    expect(done.returns.find(row => row.id === claim.id)).toMatchObject({
      status: 'settled', settlements: [{ qty: 4, returnedQty: 1, returnableQty: 3 }],
    });
    expect(done.history[0].items[0]).toMatchObject({ actualQty: 5, returnedQty: 4, returnableQty: 1 });
    expect(await product()).toMatchObject({ currentStock: 5, stockValue: '440' });
    expect(await send(child)).toEqual(done);
    expect(await db.stockMovement.count({ where: { businessId, kind: 'purchase_replacement_correction' } })).toBe(2);
  });

  it('preserves every minor unit when a corrected replacement is returned again', async () => {
    const order = await service.create(businessId, request(59));
    const line = (await service.receiveStock(businessId, order.id)).history[0].items[0];
    await db.$transaction(tx => moveStock(tx, { businessId, productId, delta: -1, kind: 'delivery', sourceId: randomUUID() }));
    expect(await product()).toMatchObject({ currentStock: 5, stockValue: '279' });
    const send = (dto: PurchaseReturnDto) => service.returnPurchase(businessId, order.id, Number(line.id), dto);
    const [claim] = (await send(sendBack(line.returnVersion, 5, 'replacement'))).returns;
    const [partial] = (await service.settleReturn(businessId, order.id, claim.id,
      { ...settle(), expectedVersion: claim.settlementVersion, qty: 1 })).returns;
    expect(await product()).toMatchObject({ currentStock: 1, stockValue: '56' });
    const [corrected] = (await service.correctReturnSettlement(businessId, order.id, claim.id, partial.settlements[0].id,
      { ...revise(partial.settlementVersion), actualQty: 5 })).returns;
    expect(await product()).toMatchObject({ currentStock: 5, stockValue: '279' });
    const another = await service.create(businessId, request(100));
    await service.receiveStock(businessId, another.id);
    const [part] = corrected.settlements;
    const first = await send({ ...sendBack(part.returnVersion, 2, 'replacement'), sourceSettlementId: part.id });
    const next = first.returns.find(entry => entry.id === claim.id)!.settlements[0];
    await send({ ...sendBack(next.returnVersion, 3, 'replacement'), sourceSettlementId: part.id });
    expect(await product()).toMatchObject({ currentStock: 5, stockValue: '500', unitCost: 100n });
  });

  it('blocks a correction of consumed replacements even after another order replenishes the product', async () => {
    const order = await service.create(businessId, request());
    const line = (await service.receiveStock(businessId, order.id)).history[0].items[0];
    const [claim] = (await service.returnPurchase(businessId, order.id, Number(line.id),
      sendBack(line.returnVersion, 5, 'replacement'))).returns;
    const received = await service.settleReturn(businessId, order.id, claim.id, settle());
    const part = received.returns[0].settlements[0];
    await db.$transaction(tx => moveStock(tx, { businessId, productId, delta: -6, kind: 'delivery', sourceId: randomUUID() }));
    const another = await service.create(businessId, request(120));
    await service.receiveStock(businessId, another.id);
    await expect(service.correctReturnSettlement(businessId, order.id, claim.id, part.id, {
      ...revise(received.returns[0].settlementVersion), actualQty: 0,
    })).rejects.toMatchObject({ status: 409 });
    expect(await product()).toMatchObject({ currentStock: 5, stockValue: '600' });
    expect((await service.findOne(businessId, order.id)).returns).toEqual(received.returns);
    expect(await db.purchaseReturnSettlementCorrection.count({ where: { settlementId: part.id } })).toBe(0);
  });

  it('requires explicit cancellation values and applies WIB correction dates to subsequent settlements', async () => {
    const order = await service.create(businessId, request());
    const line = (await service.receiveStock(businessId, order.id)).history[0].items[0];
    const [claim] = (await service.returnPurchase(businessId, order.id, Number(line.id),
      sendBack(line.returnVersion, 2, 'replacement'))).returns;
    await db.purchaseReturn.update({ where: { id: claim.id }, data: { createdAt: new Date('2020-01-01T00:00:00Z') } });
    const received = await service.settleReturn(businessId, order.id, claim.id, { ...settle(), date: '2020-01-31' });
    const part = received.returns[0].settlements[0];
    const dto = { ...revise(received.returns[0].settlementVersion), actualQty: 0, date: '2020-02-01' };
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } });
    for (const actualQty of [null, '', '0', false, 0.1, -1]) {
      await expect(pipe.transform({ ...dto, actualQty }, { type: 'body', metatype: CorrectReturnSettlementDto }))
        .rejects.toMatchObject({ status: 400 });
    }
    const amend = (body: CorrectReturnSettlementDto) => service.correctReturnSettlement(businessId, order.id, claim.id, part.id, body);
    await expect(amend({ ...dto, date: '2020-01-30' })).rejects.toMatchObject({ status: 400 });
    await expect(amend({ ...dto, actualQty: undefined })).rejects.toMatchObject({ status: 400 });
    const cancelled = await amend(dto);
    expect(cancelled).toMatchObject({ pendingReplacementQty: 2, returns: [{ minimumSettlementDate: '2020-02-01',
      settlements: [{ qty: 0, cancelled: true, corrections: [{ date: new Date('2020-01-31T17:00:00Z') }] }] }] });
    const next = { ...settle(), qty: 2, expectedVersion: cancelled.returns[0].settlementVersion };
    await expect(service.settleReturn(businessId, order.id, claim.id, { ...next, date: '2020-01-31' }))
      .rejects.toMatchObject({ status: 400 });
    const done = await service.settleReturn(businessId, order.id, claim.id, { ...next, date: '2020-02-01' });
    expect(done.pendingReplacementQty).toBe(0);
    expect(await product()).toMatchObject({ currentStock: 6, stockValue: '390' });
  });

  it('validates return payloads and rolls back the supplier refund if the stock is no longer available', async () => {
    const order = await service.create(businessId, { ...request(), paymentTerms: 'cash' });
    const received = await service.receiveStock(businessId, order.id);
    const line = received.history[0].items[0];
    const dto = sendBack(line.returnVersion, 3);
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } });
    for (const invalid of [{ qty: false }, { qty: '1' }, { qty: 1.25 }, { mode: 'cash' }, { reason: ' ' }, { expectedVersion: '' }]) {
      await expect(pipe.transform({ ...dto, ...invalid }, { type: 'body', metatype: PurchaseReturnDto })).rejects.toMatchObject({ status: 400 });
    }
    for (const invalid of [{ refundMethod: null }, { date: '2020-02-31' }, { requestId: 'request' }]) {
      await expect(pipe.transform({ ...settle(), ...invalid }, { type: 'body', metatype: SettlePurchaseReturnDto })).rejects.toMatchObject({ status: 400 });
    }
    await db.$transaction(tx => moveStock(tx, { businessId, productId, delta: -5, kind: 'delivery', sourceId: randomUUID() }));
    await expect(service.returnPurchase(businessId, order.id, Number(line.id), dto)).rejects.toMatchObject({ status: 409 });
    expect(await service.findOne(businessId, order.id)).toMatchObject({
      paidAmount: 350, receivedAmount: 350, pendingRefundAmount: 0, payments: [{ amount: 350 }], returns: [],
    });
    expect(await product()).toMatchObject({ currentStock: 1 });
  });

  it('excludes pre-migration receipt amounts and corrections but adds subsequent deliveries on the same PO', async () => {
    const order = await service.create(businessId, request());
    const old = receive(order.items[0].id, 3);
    const first = await service.receiveStock(businessId, order.id, old);
    await db.purchaseOrder.update({ where: { id: order.id }, data: {
      hasLegacyReceipts: true, receivedAmount: 0, receipts: { updateMany: { where: {}, data: { billable: false } } },
    } });
    expect(await service.receiveStock(businessId, order.id, old)).toMatchObject({ remainingAmount: 0, history: [{ billable: false }] });
    const historic = (await service.findOne(businessId, order.id)).history[0].items[0];
    expect(historic.returnableQty).toBe(0);
    await expect(service.returnPurchase(businessId, order.id, Number(historic.id), sendBack(historic.returnVersion, 1)))
      .rejects.toMatchObject({ status: 409 });
    await service.receiveStock(businessId, order.id, receive(order.items[0].id, 2, 3));
    const result = await service.correctReceipt(businessId, order.id, Number(first.history[0].items[0].id), correct(3, 1));
    expect(result).toMatchObject({ remainingAmount: 140, hasLegacyReceipts: true, payments: [], items: [{ receivedQty: 3 }] });
    const next = await service.receiveStock(businessId, order.id, receive(order.items[0].id, 2, 3));
    expect(next).toMatchObject({ remainingAmount: 280, receivedAmount: 280, status: 'received' });
  });

  it('combines old whole dollars and newer cents while keeping each supplier document payable in its own units', async () => {
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
    for (const [digits, price] of [[0, 2], [2, 51]]) {
      const order = await service.create(businessId, { ...request(), orderDate: '2020-01-01', dueDate: '2020-01-31',
        currencyCode: 'USD', items: [{ description: 'Material', qty: 1, unitPrice: price }] });
      await db.purchaseOrder.update({ where: { id: order.id }, data: { currencyMinorUnit: digits } });
      await service.receiveStock(businessId, order.id);
    }
    const [summary] = await service.payables(businessId);
    expect(summary).toMatchObject({ currencyMinorUnit: 2, remainingAmount: 251, overdueAmount: 251 });
    const oldOrder = summary.orders.find(order => order.currencyMinorUnit === 0)!;
    expect(oldOrder.remainingAmount).toBe(2);
    await service.paySupplier(businessId, oldOrder.id, installment(1, 2));
    expect(await service.payables(businessId)).toMatchObject([{ remainingAmount: 151, overdueAmount: 151 }]);
  });

  it('keeps currency totals separate and marks overdue only after the WIB due date', async () => {
    const idr = await service.create(businessId, { ...request(), orderDate: '2020-01-01', dueDate: '2020-01-31' });
    await service.receiveStock(businessId, idr.id);
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
    const usd = await service.create(businessId, { ...request(225), orderDate: '2020-01-01', currencyCode: 'USD',
      items: [{ description: 'Packing', qty: 5, unitPrice: 225 }] });
    await service.receiveStock(businessId, usd.id);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2020-01-31T16:59:59.999Z'));
    try {
      expect(await service.payables(businessId)).toMatchObject([
        { currencyCode: 'IDR', remainingAmount: 350, overdueAmount: 0 },
        { currencyCode: 'USD', currencyMinorUnit: 2, remainingAmount: 1125, overdueAmount: 0 },
      ]);
      clock.mockReturnValue(Date.parse('2020-01-31T17:00:00Z'));
      expect(await service.payables(businessId)).toMatchObject([
        { currencyCode: 'IDR', remainingAmount: 350, overdueAmount: 350 },
        { currencyCode: 'USD', remainingAmount: 1125, overdueAmount: 0 },
      ]);
    } finally { clock.mockRestore(); }
  });

  it('validates terms, payment dates and large balances without rounding', async () => {
    const payload = { ...request(Number.MAX_SAFE_INTEGER), orderDate: '2020-01-01' };
    await expect(service.create(businessId, { ...payload, paymentTerms: 'cash', dueDate: '2020-02-01' })).rejects.toMatchObject({ status: 400 });
    await expect(service.create(businessId, { ...payload, dueDate: '2019-12-31' })).rejects.toMatchObject({ status: 400 });
    const order = await service.create(businessId, payload);
    const full = await service.receiveStock(businessId, order.id);
    expect(full.remainingAmount).toBe('45035996273704955');
    const pay = (body: SupplierPaymentDto) => service.paySupplier(businessId, order.id, body);
    for (const date of ['2019-12-31', '2020-02-30', '2999-01-01']) {
      await expect(pay({ ...installment(1, full.remainingAmount), date })).rejects.toMatchObject({ status: 400 });
    }
    for (const amount of [0, -1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(pay(installment(amount, full.remainingAmount))).rejects.toMatchObject({ status: 400 });
    }
    for (const invalid of ['0xA', '0.1', '033', Number(full.remainingAmount)]) {
      await expect(pay(installment(1, invalid))).rejects.toMatchObject({ status: 400 });
    }
    expect(await pay(installment(1, full.remainingAmount))).toMatchObject({ remainingAmount: '45035996273704954', paidAmount: 1 });
  });
});
