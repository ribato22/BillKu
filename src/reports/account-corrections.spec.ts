import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { getInvoiceBalance, invoiceBalanceSelect } from '../invoices/invoice-balance';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsModule } from './reports.module';

describe('cash account corrections over HTTP', () => {
  const jwt = new JwtService({ secret: getJwtSecret() });
  const url = '/reports/cash-accounts/correction';
  const previewUrl = url + '/preview';
  const date = '2025-02-01';
  const midnight = new Date('2025-01-31T17:00:00Z');
  const reason = 'Salah memilih rekening saat pencatatan';
  let app: INestApplication, db: PrismaService, directory: string, origin: string;
  let businessId: string, owner: string, sourceId: string, targetId: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-account-corrections-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const module = await Test.createTestingModule({ imports: [PrismaModule, ReportsModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true,
      transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function shop() {
    const business = await db.business.create({ data: {
      name: 'Toko', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    return { businessId: business.id, owner: jwt.sign({
      sub: business.userId, businessId: business.id, sessionVersion: 0, type: 'access',
    }) };
  }
  async function bank(account: string, amount: number, tenant = businessId, currencyCode = 'IDR', start = date) {
    return (await db.openingBalance.create({ data: {
      businessId: tenant, account, accountKey: account.toLowerCase(), date: new Date(start), amount,
      kind: 'bank', currencyCode, currencyMinorUnit: currencyCode === 'IDR' ? 0 : 2,
    } })).id;
  }
  beforeEach(async () => {
    ({ businessId, owner } = await shop());
    sourceId = await bank('BCA', 1000);
    targetId = await bank('BRI', 900);
  });

  async function call(path: string, body?: object, token = owner) {
    const response = await fetch(origin + path, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } });
    return { status: response.status, data: (await response.json()).data };
  }
  const books = async (token = owner) => (await call('/reports/opening-balances?currencyCode=IDR', undefined, token)).data;
  const sheet = async () => (await call('/reports/balance-sheet?currencyCode=IDR')).data;
  const close = (closedThrough: string) => db.business.update({ where: { id: businessId }, data: { closedThrough } });
  const move = (kind: string, id: string) => ({ kind, id, sourceId, cashAccountId: targetId });
  async function preview(input: ReturnType<typeof move>) {
    const result = await call(previewUrl, input);
    expect(result.status).toBe(201);
    expect(result.data.reviewVersion).toEqual(expect.any(String));
    return { review: result.data, body: { ...input, reviewVersion: result.data.reviewVersion, requestId: randomUUID(), reason } };
  }
  async function save(body: { id: string }) {
    const result = await call(url, body);
    expect(result.status).toBe(201);
    expect(result.data.id).toBe(body.id);
  }
  async function invalid(path: string, body: object, token = owner) {
    expect([400, 404, 409]).toContain((await call(path, body, token)).status);
  }
  const expense = (cashAccountId = sourceId) => db.expense.create({ data: {
    businessId, categoryType: 'other', amount: 75, date: midnight, description: 'Listrik', cashAccountId,
  } });
  async function invoice(amount = 300) {
    const customer = await db.customer.create({ data: { businessId, name: 'Dian' } });
    return db.invoice.create({ data: {
      businessId, customerId: customer.id, invoiceNumber: randomUUID(), publicId: randomUUID(),
      issueDate: midnight, dueDate: midnight, currencyCode: 'IDR', currencyMinorUnit: 0,
      subtotal: 500, total: 500, status: amount < 500 ? 'partial' : 'paid',
      payments: { create: { date: midnight, amount, method: 'transfer', currencyCode: 'IDR',
        cashAccountId: sourceId, receiptInvoiceTotal: 500, receiptRemainingAfter: Math.max(0, 500 - amount) } },
    }, include: { payments: true } });
  }
  const balance = async (id: string) => getInvoiceBalance(await db.invoice.findUniqueOrThrow({
    where: { id }, select: invoiceBalanceSelect,
  }));

  it('blocks moving an earlier expense into cash with insufficient funds', async () => {
    await db.openingBalance.update({ where: { id: targetId }, data: { kind: 'cash', amount: 74 } });
    const item = await expense();
    const { body } = await preview(move('expense', item.id));
    expect((await call(url, body)).status).toBe(409);
    expect((await db.expense.findUniqueOrThrow({ where: { id: item.id } })).cashAccountId).toBe(sourceId);
  });

  it('protects the source when a supplier payout includes a later cash inflow already spent after counting', async () => {
    await db.openingBalance.update({ where: { id: sourceId }, data: { kind: 'cash', amount: 100000 } });
    const order = await db.purchaseOrder.create({ data: { businessId, vendorName: 'Satu', orderNumber: 'PO-1',
      orderDate: midnight, paidAmount: 20000 } });
    const payment = { purchaseOrderId: order.id, date: midnight, actorId: 'owner', actorName: 'Demo' };
    const original = await db.supplierPayment.create({ data: { ...payment, requestId: randomUUID(),
      kind: 'installment', amount: 100000, cashAccountId: sourceId, createdAt: new Date('2025-02-01T01:00:00Z') } });
    await db.cashCount.create({ data: {
      businessId, accountId: sourceId, requestId: randomUUID(), payloadHash: 'test', action: 'count',
      currencyCode: 'IDR', currencyMinorUnit: 0, originalBook: 0, originalExpected: 0, before: 0, after: 0,
      delta: 0, physicalDelta: 0, reason: 'Kas kosong', actorName: 'Demo', createdAt: new Date('2025-02-01T02:00:00Z'),
    } });
    await db.supplierPayment.create({ data: { ...payment, requestId: randomUUID(), kind: 'installment_correction',
      amount: -80000, correctsPaymentId: original.id, createdAt: new Date('2025-02-01T03:00:00Z') } });
    await db.expense.create({ data: { businessId, cashAccountId: sourceId, categoryType: 'other',
      description: 'Listrik', amount: 80000, date: midnight, createdAt: new Date('2025-02-01T04:00:00Z') } });
    const cash = async () => (await call('/reports/cash-counts/' + sourceId)).data.expected;
    expect(await cash()).toBe(0);
    const { body, review } = await preview(move('supplierPayment', original.id));
    expect(review).toMatchObject({ amount: -20000, source: { before: 0, after: 20000 } });
    expect((await call(url, body)).status).toBe(409);
    expect((await db.supplierPayment.findUniqueOrThrow({ where: { id: original.id } })).cashAccountId).toBe(sourceId);
    expect(await cash()).toBe(0);
    expect((await books()).corrections).toEqual([]);
  });

  it('previews a signed move and records one audit entry without altering the receipt, debt or combined cash', async () => {
    const doc = await invoice();
    const payment = doc.payments[0];
    const input = move('payment', payment.id);
    const before = await books();
    const { review, body } = await preview(input);
    expect(review).toMatchObject({ amount: 300, date, label: doc.invoiceNumber, currencyCode: 'IDR', currencyMinorUnit: 0,
      source: { id: sourceId, account: 'BCA', before: 1300, after: 1000 },
      target: { id: targetId, account: 'BRI', before: 900, after: 1200 } });
    expect(await books()).toEqual(before);
    for (const invalidReason of ['', '  ', true]) await invalid(url, { ...body, reason: invalidReason });
    await invalid(url, { ...body, reviewVersion: undefined });
    await invalid(url, { ...body, amount: 600 });
    await save(body);
    await invalid(url, { ...body, reason: 'Berbeda' });
    await close('2025-02');
    await save(body);
    expect(await db.payment.findUnique({ where: { id: payment.id } })).toEqual({ ...payment, cashAccountId: targetId });
    expect(await balance(doc.id)).toMatchObject({ remaining: 200n, totalPaid: 300n });
    expect(await sheet()).toMatchObject({ assets: { cash: 2200, receivables: 200 } });
    expect(await books()).toMatchObject({ cash: 2200, difference: 0, unassigned: { balance: 0, entries: [] },
      accounts: [{ id: sourceId, book: { balance: 1000, entries: [] } },
        { id: targetId, book: { balance: 1200, entries: [{ id: payment.id, amount: 300 }] } }],
      corrections: [{ id: payment.id, kind: 'payment', label: doc.invoiceNumber, amount: 300, reason,
        actorName: expect.any(String), createdAt: expect.any(String), source: 'BCA', target: 'BRI' }] });
  });

  it('rejects another shop, a stale source, wrong currency, a future effective date and a closed WIB month', async () => {
    const other = await shop();
    const bill = await expense();
    const input = move('expense', bill.id);
    const { body } = await preview(input);
    const foreign = await bank('Lain', 0, other.businessId);
    expect((await call(previewUrl, input, '')).status).toBe(401);
    await invalid(previewUrl, input, other.owner);
    await invalid(url, body, other.owner);
    await invalid(previewUrl, { ...input, sourceId: foreign });
    for (const cashAccountId of [sourceId, foreign, await bank('USD', 0, businessId, 'USD'),
      await bank('Baru', 0, businessId, 'IDR', '2025-02-02')]) {
      await invalid(previewUrl, { ...input, cashAccountId });
      await invalid(url, { ...body, cashAccountId });
    }
    await invalid(previewUrl, { ...input, sourceId: targetId, cashAccountId: sourceId });
    const fresh = await preview(input);
    await close('2025-02');
    await invalid(url, fresh.body);
    expect(await db.expense.findUnique({ where: { id: bill.id } })).toEqual(bill);
    expect((await books()).corrections).toEqual([]);
    expect((await books(other.owner)).corrections).toEqual([]);
  });

  it('requires fresh balances before moving an expense, and rejects an old preview after the move', async () => {
    const bill = await expense();
    const input = move('expense', bill.id);
    const stale = await preview(input);
    await expense(targetId);
    await invalid(url, stale.body);
    const { body, review } = await preview(input);
    expect(review).toMatchObject({ amount: -75, source: { before: 925, after: 1000 }, target: { before: 825, after: 750 } });
    await save(body);
    await invalid(url, { ...body, requestId: randomUUID() });
    expect(await books()).toMatchObject({ cash: 1750, difference: 0, corrections: [{ amount: -75 }],
      accounts: [{ book: { balance: 1000 } }, { book: { balance: 750 } }] });
  });

  it('rechecks bank matches at confirmation and blocks moving a transfer fee independently', async () => {
    const bill = await expense();
    const input = move('expense', bill.id);
    const { body } = await preview(input);
    const statement = { businessId, account: 'BCA', accountKey: 'bca', currencyCode: 'IDR', currencyMinorUnit: 0,
      date: midnight, description: 'Mutasi' };
    await db.bankStatementEntry.create({ data: { ...statement, reference: 'A', direction: 'outgoing', amount: 75,
      recordKind: 'expense', recordId: bill.id } });
    await invalid(url, body);
    await invalid(previewUrl, input);
    const direct = await invoice();
    const split = await invoice();
    await db.bankStatementEntry.create({ data: { ...statement, reference: 'B', amount: 300,
      invoiceId: direct.id, paymentId: direct.payments[0].id } });
    await db.bankStatementEntry.create({ data: { ...statement, reference: 'C', amount: 300, allocations: { create: {
      invoiceId: split.id, invoiceNumber: split.invoiceNumber, paymentId: split.payments[0].id, amount: 300,
    } } } });
    for (const doc of [direct, split]) await invalid(previewUrl, move('payment', doc.payments[0].id));
    const transfer = await call('/reports/internal-transfers', { sourceId, targetId, date, amount: 100, fee: 5, requestId: randomUUID() });
    expect(transfer.status).toBe(201);
    const { feeExpenseId } = await db.internalTransfer.findUniqueOrThrow({ where: { id: transfer.data.id } });
    expect(feeExpenseId).toBeTruthy();
    await invalid(previewUrl, move('expense', feeExpenseId!));
    expect(await books()).toMatchObject({ cash: 2420, difference: 0, corrections: [],
      accounts: [{ book: { balance: 1420 } }, { book: { balance: 1000 } }] });
  });

  it('moves the net supplier payout with its signed corrections, a separate refund and a legacy purchase', async () => {
    const order = await db.purchaseOrder.create({ data: { businessId, vendorName: 'Satu', orderNumber: 'PO-1', orderDate: midnight } });
    const supplier = (kind: string, amount: number, correctsPaymentId?: string) => db.supplierPayment.create({ data: {
      purchaseOrderId: order.id, requestId: randomUUID(), kind, amount, correctsPaymentId,
      date: midnight, actorId: 'owner', actorName: 'Demo', cashAccountId: correctsPaymentId ? null : sourceId,
    } });
    const original = await supplier('installment', 500);
    const input = move('supplierPayment', original.id);
    const stale = await preview(input);
    const correction = await supplier('installment_correction', -50, original.id);
    await invalid(url, stale.body);
    await invalid(previewUrl, move('supplierPayment', correction.id));
    const { review, body } = await preview(input);
    expect(review).toMatchObject({ amount: -450, source: { before: 550, after: 1000 }, target: { before: 900, after: 450 } });
    await save(body);
    expect(await books()).toMatchObject({ cash: 1450, difference: 0, accounts: [
      { book: { balance: 1000, entries: [] } },
      { book: { balance: 450, entries: expect.arrayContaining([
        expect.objectContaining({ id: original.id, amount: -500 }), expect.objectContaining({ id: correction.id, amount: 50 }),
      ]) } },
    ] });
    const refund = await supplier('supplier_refund', -100);
    const legacy = await db.purchaseOrder.create({ data: { businessId, vendorName: 'Dua', orderNumber: 'PO-2',
      orderDate: midnight, paidAmount: 60, legacyCashAccountId: sourceId } });
    for (const [kind, id, amount] of [['supplierRefund', refund.id, 100], ['legacyPurchase', legacy.id, -60]] as const) {
      const part = await preview(move(kind, id));
      expect(part.review.amount).toBe(amount);
      await save(part.body);
    }
    expect(await books()).toMatchObject({ cash: 1490, difference: 0, unassigned: { balance: 0 },
      accounts: [{ book: { balance: 1000 } }, { book: { balance: 490 } }] });
    expect(await db.supplierPayment.findUnique({ where: { id: correction.id } })).toEqual(correction);
  });

  it('keeps the remaining customer credit intact when a refund was paid from a different account', async () => {
    const doc = await invoice(700);
    const refund = await db.customerBalanceUse.create({ data: {
      businessId, sourceInvoiceId: doc.id, kind: 'refund', method: 'transfer', requestId: randomUUID(), payloadHash: 'hash',
      amount: 150, date: midnight, cashAccountId: sourceId, currencyCode: 'IDR', reason: 'Pengembalian', actorName: 'Demo',
    } });
    const { review, body } = await preview(move('balanceRefund', refund.id));
    expect(review).toMatchObject({ amount: -150, source: { before: 1550, after: 1700 }, target: { before: 900, after: 750 } });
    await save(body);
    await save(body);
    expect(await balance(doc.id)).toMatchObject({ overpaid: 50n, remaining: 0n });
    expect(await sheet()).toMatchObject({ assets: { cash: 2450 }, liabilities: { customerBalances: 50 }, customerRefunds: 150 });
    expect(await db.customerBalanceUse.findUnique({ where: { id: refund.id } })).toEqual({ ...refund, cashAccountId: targetId });
    expect(await books()).toMatchObject({ cash: 2450, difference: 0, corrections: [{ kind: 'balanceRefund', amount: -150 }],
      accounts: [{ book: { balance: 1700 } }, { book: { balance: 750 } }] });
  });

  it('moves only the active portion of a corrected sales return', async () => {
    const doc = await invoice(500);
    const refund = (amount: number, cashAccountId?: string) => db.salesReturn.create({ data: {
      businessId, cashAccountId, invoiceId: doc.id, returnNumber: randomUUID(), requestId: randomUUID(), publicId: randomUUID(),
      actorId: 'owner', reason: 'Retur', createdAt: midnight, payloadHash: 'h', currencyCode: 'IDR',
      total: amount, refundAmount: amount, creditAmount: 0, remainingAfter: 0,
    } });
    const initial = await refund(120, sourceId);
    const replacement = await refund(80);
    await db.salesReturn.update({ where: { id: initial.id }, data: { reversedAt: midnight, replacementId: replacement.id } });
    const { review, body } = await preview(move('saleRefund', initial.id));
    expect(review).toMatchObject({ amount: -80, source: { before: 1420, after: 1500 }, target: { before: 900, after: 820 } });
    await save(body);
    expect(await books()).toMatchObject({ cash: 2320, difference: 0, unassigned: { balance: 0 },
      accounts: [{ book: { balance: 1500 } }, { book: { balance: 820 } }] });
    expect(await sheet()).toMatchObject({ customerRefunds: 80 });
  });
});
