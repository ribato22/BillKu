import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { PosService } from './pos.service';
import { jakartaDateKey } from '../common/jakarta-calendar';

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

  it('keeps the original tax rate and finds a receipt by number after its shift closes', async () => {
    const receipt = await pos.createTransaction(businessId, sessionId, { ...sale(1), taxPercent: 7 });
    expect(receipt).toMatchObject({ taxPercent: 7, hasReturns: false, refundedTotal: 0 });
    await pos.closeSession(businessId, sessionId, 107);
    expect(await pos.searchReceipts(businessId, receipt.receiptNumber)).toEqual([receipt]);
    expect(await pos.searchReceipts((await business()).id, receipt.receiptNumber)).toEqual([]);
  });

  it('detects a payment edit with an unchanged receipt count and excludes voids from the drawer', async () => {
    const receipt = await pos.createTransaction(businessId, sessionId, sale(1));
    const before = await pos.getActiveSession(businessId, cashierId);
    await db.pOSTransaction.update({ where: { id: receipt.id }, data: { paymentMethod: 'qris' } });
    await expect(pos.closeSession(businessId, sessionId, 100, 1, before.shiftVersion))
      .rejects.toMatchObject({ status: 409 });
    await db.pOSTransaction.update({ where: { id: receipt.id }, data: { voidedAt: new Date() } });
    expect(await pos.closeSession(businessId, sessionId, 0, 0)).toMatchObject({ totalSales: 0, totalTx: 0, voidCount: 1 });
  });

  it('keeps a cancelled refund out of drawer totals and customer receipts', async () => {
    const receipt = await pos.createTransaction(businessId, sessionId, sale(1));
    const row = await db.pOSReturn.create({ data: { businessId, transactionId: receipt.id, currencyCode: 'IDR',
      currencyMinorUnit: 0, sessionId, paymentMethod: 'cash', total: 100, taxAmount: 0,
      costAmount: '33', reason: 'Salah retur', items: '[]' } });
    await db.pOSReturn.update({ where: { id: row.id }, data: { cancelledAt: new Date() } });
    expect(await pos.getActiveSession(businessId, cashierId)).toMatchObject({
      expectedCash: 100, refundCash: 0, transactions: [{ hasReturns: false, refundedTotal: 0 }],
    });
  });

  it('rejects a stale closing after a refund from another shift and keeps private refund data out of the register', async () => {
    const saleRow = await pos.createTransaction(businessId, sessionId, sale(1));
    await pos.closeSession(businessId, sessionId, 100);
    const next = await pos.openSession(businessId, { cashierId, cashierName: 'Pemilik', openingCash: 125 });
    await db.pOSReturn.create({ data: { businessId, transactionId: saleRow.id, currencyCode: 'IDR',
      currencyMinorUnit: 0, sessionId: next.id, paymentMethod: 'cash', total: 100, taxAmount: 0,
      costAmount: '33', reason: 'Catatan privat', items: '[]' } });
    const active = await pos.getActiveSession(businessId, cashierId);
    expect(active).toMatchObject({ expectedCash: 25, totalSales: 0, refundCash: 100 });
    expect(active).not.toHaveProperty('refunds');
    await expect(pos.closeSession(businessId, next.id, 125, 0, next.shiftVersion)).rejects.toMatchObject({ status: 409 });
    expect(await pos.closeSession(businessId, next.id, 25, 0, active.shiftVersion)).toMatchObject({ difference: 0 });
  });

  it('reports live method totals, isolates drawer cash and blocks a close reviewed before another sale', async () => {
    await pos.closeSession(businessId, sessionId, 0);
    const opened = await pos.openSession(businessId, { cashierId, cashierName: 'Owner', openingCash: 50 });
    expect(opened).toMatchObject({ openingCash: 50, totalSales: 0, totalTx: 0, cashSales: 0, expectedCash: 50, transactions: [] });
    const payload = { ...sale(1), cashReceived: 200 };
    await pos.createTransaction(businessId, opened.id, payload);
    await pos.createTransaction(businessId, opened.id, payload);
    await pos.createTransaction(businessId, opened.id, { ...sale(1), paymentMethod: 'qris', discount: 10 });
    const live = { totalSales: 190, totalTx: 2, cashSales: 100, expectedCash: 150, byMethod: { cash: 100, qris: 90, transfer: 0 } };
    expect(await pos.getActiveSession(businessId, cashierId)).toMatchObject(live);
    expect((await pos.getSessions(businessId)).data.find(row => row.id === opened.id)).toMatchObject(live);
    await expect(pos.closeSession(businessId, opened.id, 150, 1)).rejects.toMatchObject({ status: 409 });
    await expect(pos.closeSession(businessId, opened.id, 150, -1)).rejects.toMatchObject({ status: 400 });
    const closed = await pos.closeSession(businessId, opened.id, 140, 2, undefined, undefined, 'Salah kembalian');
    expect(closed).toMatchObject({ ...live, difference: -10, closingCash: 140 });
    expect((await pos.getSessions(businessId)).data.find(row => row.id === opened.id)).toMatchObject({ ...live, difference: -10 });
    expect(await pos.closeSession(businessId, opened.id, 140, 2, undefined, undefined, 'Salah kembalian')).toEqual(closed);
    await expect(pos.closeSession(businessId, opened.id, 150, 2)).rejects.toMatchObject({ status: 409 });
  });

  it('checks an interrupted sale without posting again, across shifts and only in its business', async () => {
    const body = sale();
    await expect(pos.getRequest(businessId, 'invalid')).rejects.toMatchObject({ status: 400 });
    expect(await pos.getRequest(businessId, body.requestId)).toEqual({ status: 'missing' });
    const saved = await pos.createTransaction(businessId, sessionId, body);
    await pos.closeSession(businessId, sessionId, 200);
    expect(await pos.getRequest(businessId, body.requestId.toUpperCase())).toEqual({ status: 'saved', sale: saved });
    expect(await pos.getRequest((await business()).id, body.requestId)).toEqual({ status: 'missing' });
    expect((await stock()).currentStock).toBe(1);
    expect(await db.stockMovement.count({ where: { businessId } })).toBe(1);
  });

  it('searches an exact barcode before product names, protects assignments and withholds product costs', async () => {
    const barcode = '001788';
    const product = await db.product.create({ data: { businessId, name: barcode } });
    const foreign = await business();
    const elsewhere = await db.product.create({ data: { businessId: foreign.id, name: 'Kopi' } });
    const assign = (id: string, code: string | null, expectedBarcode: string | null = null) =>
      pos.setBarcode(businessId, cashierId, id, { barcode: code, expectedBarcode });
    await expect(assign(elsewhere.id, barcode)).rejects.toMatchObject({ status: 404 });
    await pos.setBarcode(foreign.id, foreign.userId, elsewhere.id, { barcode, expectedBarcode: null });
    for (const code of [' ', 'a\rb', 'x'.repeat(65)]) {
      await expect(assign(productId, code)).rejects.toMatchObject({ status: 400 });
    }
    const item = await assign(productId, ' ' + barcode + ' ');
    expect(item).toMatchObject({ id: productId, barcode, price: 0 });
    expect(item).not.toHaveProperty('unitCost');
    expect(await assign(productId, barcode)).toEqual(item);
    await expect(assign(product.id, barcode)).rejects.toMatchObject({ status: 409 });
    await expect(assign(productId, '00009')).rejects.toMatchObject({ status: 409 });
    expect((await pos.searchProducts(businessId, barcode)).map(row => row.id)).toEqual([productId, product.id]);
    expect((await pos.searchProducts(businessId, 'Kopi'))[0]).toEqual(item);
    expect(await pos.searchProducts(businessId, '0178')).toContainEqual(item);
    await assign(productId, null, barcode);
    await assign(product.id, barcode);
    await db.product.update({ where: { id: product.id }, data: { archivedAt: new Date() } });
    await expect(assign(product.id, null, barcode)).rejects.toMatchObject({ status: 404 });
    expect(await pos.searchProducts(businessId, barcode)).toEqual([]);
    expect(await db.auditLog.count({ where: { businessId, resourceId: productId } })).toBe(2);
  });

  it('keeps exact barcode hits above a full page of name matches', async () => {
    const barcode = 'abc123';
    await db.product.createMany({ data: Array.from({ length: 25 }, (_, i) => ({ businessId, name: barcode + i })) });
    await pos.setBarcode(businessId, cashierId, productId, { barcode, expectedBarcode: null });
    const matches = await pos.searchProducts(businessId, barcode);
    expect(matches).toHaveLength(20);
    expect(matches[0]).toMatchObject({ id: productId, barcode });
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

  it('rounds tax on the discounted basis and freezes exact stock value without disclosing cost', async () => {
    const payload = { ...sale(), discount: 85, taxPercent: 10 };
    const first = await pos.createTransaction(businessId, sessionId, payload);
    expect(first).toMatchObject({ subtotal: 200, taxAmount: 12, total: 127, currencyCode: 'IDR', currencyMinorUnit: 0 });
    expect(first.items[0]).not.toHaveProperty('costAmount');
    const item = await db.pOSTransactionItem.findUniqueOrThrow({ where: { id: first.items[0].id } });
    expect(item).toMatchObject({ costAmount: '67' });
    expect(first.receiptNumber).toContain(jakartaDateKey(first.createdAt).replace(/-/g, ''));
    expect(await db.stockMovement.findFirstOrThrow({ where: { businessId } })).toMatchObject({ createdAt: first.createdAt });
    await db.product.update({ where: { id: productId }, data: { unitCost: 999, stockValue: '999' } });
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '9999-12' } });
    await expect(pos.createTransaction(businessId, sessionId, payload)).resolves.toEqual(first);
    await expect(pos.createTransaction(businessId, sessionId, sale(1))).rejects.toMatchObject({ status: 409 });
    expect((await pos.getActiveSession(businessId, cashierId)).transactions[0].items[0]).not.toHaveProperty('costAmount');
    expect(await db.pOSTransactionItem.findUniqueOrThrow({ where: { id: item.id } })).toEqual(item);
  });

  it('keeps zero, absent and foreign costs distinct and allocates exact cost over repeated product lines', async () => {
    const service = async (unitCost: number, unitCostCurrencyCode: string) =>
      db.product.create({ data: { businessId, name: 'Jasa', unitCost, unitCostCurrencyCode } });
    const local = await service(25, 'IDR');
    const free = await service(0, 'IDR');
    const foreign = await service(25, 'USD');
    const payload = {
      requestId: randomUUID(), discount: 600, taxPercent: 11, cashReceived: 0,
      items: [productId, productId, local.id, free.id, foreign.id, null].map((id, index) => ({
        productName: 'Baris ' + index, productId: id, unitPrice: 50, qty: 2,
      })),
    };
    payload.items[0].qty = 1;
    payload.items[0].unitPrice = 100;
    await expect(pos.createTransaction(businessId, sessionId, { ...payload, discount: 601 })).rejects.toMatchObject({ status: 400 });
    const receipt = await pos.createTransaction(businessId, sessionId, payload);
    expect(receipt).toMatchObject({ total: 0, taxAmount: 0 });
    const lines = await db.pOSTransactionItem.findMany({ where: { transactionId: receipt.id }, orderBy: { productName: 'asc' } });
    expect(lines.map(row => row.costAmount)).toEqual(['33', '67', '50', '0', null, null]);
    expect(await stock()).toMatchObject({ currentStock: 0, stockValue: '0' });
    expect(receipt.items.some(item => 'costAmount' in item)).toBe(false);
  });

  it('uses session currency and validates the selected account before changing stock', async () => {
    const other = await business();
    await db.currency.create({ data: { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' } });
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
    const open = (owner: string, code: string, date = new Date(0)) => db.openingBalance.create({ data: {
      businessId: owner, currencyCode: code, currencyMinorUnit: code === 'USD' ? 2 : 0,
      kind: 'bank', amount: 0, date, accountKey: randomUUID(), account: 'Bank',
    } });
    const account = await open(businessId, 'IDR');
    const payload = { ...sale(1), paymentMethod: 'qris', cashAccountId: account.id };
    for (const invalid of [await open(other.id, 'IDR'), await open(businessId, 'USD'), await open(businessId, 'IDR', new Date('2099-01-01'))]) {
      const wrong = { ...payload, cashAccountId: invalid.id };
      await expect(pos.createTransaction(businessId, sessionId, wrong)).rejects.toMatchObject({ status: 400 });
    }
    const saved = await pos.createTransaction(businessId, sessionId, payload);
    expect(saved).toMatchObject({ currencyCode: 'IDR', currencyMinorUnit: 0, cashAccountId: account.id });
    const next = await open(businessId, 'IDR');
    await db.pOSTransaction.update({ where: { id: saved.id }, data: { cashAccountId: next.id } });
    const revised = { ...payload, cashAccountId: next.id };
    await expect(pos.createTransaction(businessId, sessionId, revised)).rejects.toMatchObject({ status: 409 });
    await expect(pos.createTransaction(businessId, sessionId, payload)).resolves.toMatchObject({ id: saved.id, cashAccountId: next.id });
    expect((await stock()).currentStock).toBe(2);
    await pos.closeSession(businessId, sessionId, 0);
    await expect(pos.openSession(businessId, { cashierId, cashierName: 'Owner' })).resolves.toMatchObject({
      currencyCode: 'USD', currencyMinorUnit: 2,
    });
  });

  it('replays legacy receipts by their original request without assigning currency or repricing taxes', async () => {
    await db.pOSSession.update({ where: { id: sessionId }, data: { currencyCode: null, currencyMinorUnit: null } });
    const requestId = randomUUID();
    const payload = { requestId, discount: 50, taxPercent: 10, items: [{ productName: 'Kopi', unitPrice: 100 }] };
    const data = { sessionId, customerName: null, paymentMethod: 'cash' as const, subtotal: 100, discount: 50,
      taxAmount: 10, total: 60, cashReceived: null, changeAmount: null };
    const items = [{ productId: null, productName: 'Kopi', qty: 1, unitPrice: 100, discount: 0, amount: 100 }];
    const old = await db.pOSTransaction.create({ data: { businessId, ...data, receiptNumber: 'RCP-OLD', items: { create: items } } });
    const payloadHash = createHash('sha256').update(JSON.stringify({
      data: { ...data, subtotal: '100', discount: '50', taxAmount: '10', total: '60' },
      items: [{ ...items[0], unitPrice: '100', discount: '0', amount: '100' }], taxPercent: 10,
    })).digest('hex');
    await db.auditLog.create({ data: { id: 'pos:' + businessId + ':' + requestId, businessId, userId: cashierId,
      action: 'create', resource: 'pos-transaction', resourceId: old.id, changes: JSON.stringify({ payloadHash }) } });
    await expect(pos.createTransaction(businessId, sessionId, sale(1))).rejects.toMatchObject({ status: 409 });
    await pos.closeSession(businessId, sessionId);
    await expect(pos.createTransaction(businessId, sessionId, payload)).resolves.toMatchObject({
      id: old.id, total: 60, taxAmount: 10, currencyCode: null,
    });
    expect((await stock()).currentStock).toBe(3);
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
