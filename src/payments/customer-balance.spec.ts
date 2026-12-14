import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsModule } from './payments.module';

describe('customer overpayment settlement over HTTP', () => {
  const jwt = new JwtService({ secret: getJwtSecret() });
  const base = '/customer-balances';
  const day = '2025-02-01';
  const paidAt = new Date('2025-01-31T17:00:00Z');
  const issuedAt = new Date('2025-01-03');
  let directory: string, db: PrismaService, app: INestApplication, url: string;
  let owner: string, businessId: string, customerId: string, source: string, target: string, paidId: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-balances-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const module = await Test.createTestingModule({
      imports: [PrismaModule, PaymentsModule], providers: [JwtStrategy],
    }).overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true,
      transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  async function business() {
    const shop = await db.business.create({ data: { name: 'Shop',
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
    } });
    const customer = await db.customer.create({ data: { name: 'Dian', businessId: shop.id } });
    return { customerId: customer.id, businessId: shop.id, owner: jwt.sign({
      sub: shop.userId, businessId: shop.id, sessionVersion: 0, type: 'access',
    }) };
  }
  async function invoice(invoiceNumber: string, extra: {
    total?: number; status?: 'sent' | 'draft' | 'paid'; customerId?: string; businessId?: string;
    currencyCode?: string; currencyMinorUnit?: number;
  } = {}) {
    return (await db.invoice.create({ data: {
      businessId, customerId, invoiceNumber, publicId: randomUUID(), status: 'sent', issueDate: issuedAt,
      dueDate: issuedAt, total: 300000, currencyCode: 'IDR', currencyMinorUnit: 0, ...extra,
    } })).id;
  }
  beforeEach(async () => {
    ({ customerId, businessId, owner } = await business());
    source = await invoice('INV-1', { total: 1000000, status: 'paid' });
    target = await invoice('INV-2');
    paidId = (await db.payment.create({ data: { invoiceId: source, amount: 1000000, date: issuedAt, currencyCode: 'IDR', method: 'transfer' } })).id;
    await db.payment.create({ data: { invoiceId: source, amount: 400000, date: paidAt, currencyCode: 'IDR', method: 'qris' } });
  });
  async function call(path: string, body?: object, token = owner) {
    const response = await fetch(url + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    });
    return { status: response.status, ...await response.json() };
  }
  const preview = (data: object, token = owner) => call(base + '/' + source + '/preview', data, token);
  const post = (data: object, token = owner) => call(base + '/' + source, data, token);
  const summary = (id: string) => call('/invoices/' + id + '/payments/summary');
  const apply = (amount: number) => ({ requestId: randomUUID(), kind: 'apply', targetInvoiceId: target, amount, date: day, reason: 'Invoice' });
  const refund = (amount: number) => ({ requestId: randomUUID(), kind: 'refund', method: 'transfer', amount, date: day, reason: 'Returned' });
  const reviewed = async (data: object) => {
    const review = await preview(data);
    expect(review.status).toBe(201);
    return { ...data, reviewVersion: review.data.reviewVersion };
  };

  it('applies part, refunds the rest once, retains proof, honors access revocation and blocks individual reversals', async () => {
    expect((await call(base)).data).toMatchObject([{ invoiceId: source, earliestDate: day, available: 400000,
      targets: [{ invoiceId: target, remaining: 300000 }], history: [] }]);
    const input = apply(250000);
    const check = await preview(input);
    expect(check.data).toMatchObject({ availableBefore: 400000, availableAfter: 150000, targetBefore: 300000, targetAfter: 50000 });
    expect(await db.customerBalanceUse.count({ where: { businessId } })).toBe(0);
    const save = () => post({ ...input, reviewVersion: check.data.reviewVersion });
    const [first, second] = await Promise.all([save(), save()]);
    expect(first.status).toBe(201);
    expect(second).toEqual(first);
    expect(first.data).toMatchObject({ kind: 'apply', amount: 250000, targetInvoiceNumber: 'INV-2',
      receiptPublicId: expect.any(String), receiptNumber: expect.any(String), proofNumber: expect.stringMatching(/^SB-/) });
    const receipt = await call('/receipts/public/' + first.data.receiptPublicId, undefined, '');
    expect(receipt.data).toMatchObject({ fromCustomerBalance: true, currentRemaining: 50000, amount: 250000 });
    expect((await summary(source)).data).toMatchObject({ overpaid: 150000, remaining: 0 });
    expect((await summary(target)).data).toMatchObject({ remaining: 50000, totalPaid: 250000 });
    const posted = await db.payment.findFirstOrThrow({ where: { invoiceId: target } });
    for (const [invoiceId, id] of [[source, paidId], [target, posted.id]]) {
      expect((await call('/invoices/' + invoiceId + '/payments/' + id + '/cancel', { reason: 'Test' })).status).toBe(409);
    }
    const request = { ...await reviewed(refund(150000)), confirmed: true };
    const paid = await post(request);
    expect(paid.data).toMatchObject({ kind: 'refund', method: 'transfer', date: day, amount: 150000, receiptPublicId: null, reason: 'Returned' });
    expect(paid.data.proofNumber).not.toBe(first.data.proofNumber);
    expect((await summary(source)).data).toMatchObject({ totalPaid: 1000000, overpaid: 0, remaining: 0 });
    expect(await db.payment.count({ where: { invoiceId: source } })).toBe(2);
    expect(await db.auditLog.count({ where: { businessId, resource: 'customer-balance' } })).toBe(2);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    expect(await post(request)).toEqual(paid);
    expect((await post({ ...request, reason: 'Other' })).status).toBe(409);
    await db.payment.update({ where: { id: posted.id }, data: { accessRevokedAt: new Date() } });
    expect((await save()).data.receiptPublicId).toBeNull();
    const [row] = (await call(base)).data;
    expect(row.available).toBe(0);
    expect(row.history).toHaveLength(2);
    expect(row.history).toContainEqual(expect.objectContaining({ kind: 'apply', receiptPublicId: null }));
  });

  it('requires owner, valid dates, precise positive amounts and actual refund confirmation', async () => {
    expect((await call(base, undefined, '')).status).toBe(401);
    const input = refund(1);
    const verified = await reviewed(input);
    for (const role of ['staff', 'admin'] as const) {
      const member = await db.businessMember.create({ data: { business: { connect: { id: businessId } }, role, acceptedAt: issuedAt,
        user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
      const token = jwt.sign({ sub: member.userId, membershipId: member.id, businessId, sessionVersion: 0, type: 'access' });
      expect((await call(base, undefined, token)).status).toBe(403);
      expect((await preview(input, token)).status).toBe(403);
      expect((await post({ ...verified, confirmed: true }, token)).status).toBe(403);
    }
    for (const change of [{ amount: 0 }, { amount: true }, { amount: '1' }, { amount: 0.1 }, { amount: Number.MAX_SAFE_INTEGER + 1 },
      { reason: '   ' }, { reason: true }, { method: 'qris' }, { targetInvoiceId: target }, { date: '2025-02-29' }, { date: '2999-01-01' }]) {
      expect((await preview({ ...input, ...change })).status).toBe(400);
    }
    for (const confirmed of [undefined, false, 'true', 'false', 1, null]) {
      expect((await post({ ...verified, confirmed })).status).toBe(400);
    }
    expect((await post({ ...input, confirmed: true })).status).toBe(400);
    expect((await preview(refund(400001))).status).toBe(409);
    expect((await preview(apply(300001))).status).toBe(409);
    expect((await preview({ ...input, date: '2025-01-31' })).status).toBe(409);
    expect(await db.customerBalanceUse.count({ where: { businessId } })).toBe(0);
  });

  it('limits eligible targets to open invoices for the same customer, business and currency and rechecks pending payments', async () => {
    const other = await business();
    const otherCustomer = await db.customer.create({ data: { businessId, name: 'Different' } });
    const foreign = await invoice('PRIVATE', { businessId: other.businessId, customerId: other.customerId });
    for (const targetInvoiceId of [source, foreign, await invoice('Different', { customerId: otherCustomer.id }),
      await invoice('USD', { currencyCode: 'USD' }), await invoice('Draft', { status: 'draft' }), await invoice('Paid', { status: 'paid' })]) {
      expect((await preview({ ...apply(1), targetInvoiceId })).status).toBe(404);
    }
    expect((await call(base, undefined, other.owner)).data).toEqual([]);
    expect((await preview(apply(1), other.owner)).status).toBe(404);
    expect((await call(base)).data[0].targets).toHaveLength(1);
    const draft = await reviewed(apply(1));
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
    for (const invoiceId of [target, source]) {
      const externalId = randomUUID();
      await db.paymentLink.create({ data: { invoiceId, configId: config.id, externalId, amount: 1, paidAt,
        expiresAt: paidAt, status: 'PAID', paymentUrl: 'fixture', pendingPayment: { create: { amount: 1, externalId, paidAt, isSandbox: true } } } });
    }
    expect((await post(draft)).status).toBe(409);
    expect((await preview(refund(1))).status).toBe(409);
    expect((await call(base)).data).toMatchObject([{ pendingPosting: true, targets: [] }]);
  });

  it('rejects stale previews and allows only one competing use despite sufficient residual funds', async () => {
    const input = await reviewed(apply(100000));
    const returned = await reviewed(refund(50000));
    const responses = await Promise.all([post(input), post({ ...returned, confirmed: true })]);
    expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
    expect(await db.customerBalanceUse.count({ where: { businessId } })).toBe(1);
    const stale = await reviewed(apply(50000));
    await db.payment.create({ data: { invoiceId: target, amount: 1, date: paidAt, currencyCode: 'IDR', method: 'cash' } });
    expect((await post(stale)).status).toBe(409);
    const closing = await reviewed(apply(1));
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    expect((await post(closing)).status).toBe(409);
    expect((await call(base)).data[0].earliestDate).toBe('2025-03-01');
    expect((await post(await reviewed({ ...apply(1), date: '2025-03-01' }))).status).toBe(201);
  });

  it('uses exact source minor units when historical currency precision differs', async () => {
    await db.invoice.update({ where: { id: source }, data: { currencyMinorUnit: 2 } });
    expect((await preview(apply(101))).status).toBe(400);
    const input = apply(400000);
    expect((await preview(input)).data).toMatchObject({ targetAmount: 4000, targetAfter: 296000, targetMinorUnit: 0 });
    expect((await post(await reviewed(input))).status).toBe(201);
    expect((await summary(target)).data).toMatchObject({ totalPaid: 4000 });
    expect((await summary(source)).data).toMatchObject({ overpaid: 0 });
  });

  it('does not backdate against a newly applied credit or an invoice issued later', async () => {
    await db.creditNote.create({ data: { businessId, customerId, invoiceId: source, issueDate: issuedAt,
      status: 'applied', creditNoteNumber: 'CN-01', currencyCode: 'IDR', appliedAmount: 200, total: 200,
      appliedAt: new Date('2025-02-01T17:00:00Z') } });
    expect((await call(base)).data[0]).toMatchObject({ earliestDate: '2025-02-02', available: 400200 });
    expect((await preview(refund(200))).status).toBe(409);
    await db.invoice.update({ where: { id: target }, data: { issueDate: new Date('2025-02-03') } });
    expect((await preview({ ...apply(1), date: '2025-02-02' })).status).toBe(400);
    const input = { ...apply(300000), date: '2025-02-03' };
    expect((await post(await reviewed(input))).status).toBe(201);
    expect((await summary(target)).data).toMatchObject({ remaining: 0 });
    expect((await call(base)).data[0].targets).toHaveLength(0);
    expect((await preview({ ...refund(1), date: '2025-02-02' })).status).toBe(409);
  });
});
