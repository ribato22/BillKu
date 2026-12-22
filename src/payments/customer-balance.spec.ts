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
import { ReceivablesService } from '../receivables/receivables.service';
import { ReportsService } from '../reports/reports.service';
import { PaymentsModule } from './payments.module';
import { CreditNotesService } from '../credit-notes/credit-notes.service';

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
  const lookup = (key: string) => base + '/requests/' + key + '?sourceInvoiceId=' + source;
  const reviewed = async (data: object) => {
    const review = await preview(data);
    expect(review.status).toBe(201);
    return { ...data, reviewVersion: review.data.reviewVersion };
  };

  it('checks a refund by owner and reference without posting, including after a period lock', async () => {
    const input = refund(150000);
    const path = lookup(input.requestId.toUpperCase());
    expect((await call(path, undefined, '')).status).toBe(401);
    expect((await call(lookup('invalid'))).status).toBe(400);
    const request = { ...await reviewed(input), confirmed: true };
    expect(await call(path)).toEqual({ status: 200, data: { status: 'missing' } });
    expect((await summary(source)).data.overpaid).toBe(400000);
    const posted = await post(request);
    expect(posted.status).toBe(201);
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
    const response = await fetch(url + path, { headers: { Authorization: 'Bearer ' + owner } });
    expect(response.headers.get('cache-control')).toContain('no-store');
    const saved = { status: 'saved', useId: posted.data.id, sourceInvoiceId: source, result: posted.data };
    expect(await response.json()).toEqual({ data: saved });
    expect((await call(path)).data).toEqual(saved);
    expect((await call(path.replace(source, target))).status).toBe(409);
    expect((await call(path + '&useId=' + posted.data.id)).status).toBe(409);
    expect((await call(path + '&targetInvoiceId=' + target)).status).toBe(409);
    expect((await call(path, undefined, (await business()).owner)).data).toEqual({ status: 'missing' });
    expect((await summary(source)).data.overpaid).toBe(250000);
    expect(await db.customerBalanceUse.count({ where: { businessId } })).toBe(1);
    expect(await db.auditLog.count({ where: { businessId, resource: 'customer-balance' } })).toBe(1);
  });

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
      expect((await call(lookup(input.requestId), undefined, token)).status).toBe(403);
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

  describe('correcting and cancelling an existing balance use', () => {
    async function saved(input: ReturnType<typeof apply> | (ReturnType<typeof refund> & { cashAccountId?: string })) {
      const response = await post({ ...await reviewed(input), ...(input.kind === 'refund' && { confirmed: true }) });
      expect(response.status).toBe(201);
      return response.data;
    }
    const change = (id: string) => base + '/' + source + '/uses/' + id + '/change';
    const cancel = () => ({ requestId: randomUUID(), action: 'cancel', reason: 'Salah catat' });
    const correct = (amount: number, targetInvoiceId = target) =>
      ({ requestId: randomUUID(), action: 'correct', reason: 'Revisi alokasi', amount, targetInvoiceId });
    async function checked<T extends object>(id: string, body: T) {
      const review = await call(change(id) + '/preview', body);
      expect(review.status).toBe(201);
      expect(review.data.reviewVersion).toMatch(/^[a-f0-9]{64}$/);
      return { preview: review.data, body: { ...body, confirmed: true, reviewVersion: review.data.reviewVersion } };
    }
    const receipt = async (publicId: string) => call('/receipts/public/' + publicId, undefined, '');
    async function checkCash(refunded = 0) {
      const reports = new ReportsService(db, new ReceivablesService(db));
      expect(await reports.getCashFlowStatement(businessId, { from: '2025-01-01', to: '2025-02-28' })).toMatchObject({
        netCashFlow: 1400000 - refunded,
        operatingActivities: { inflows: { total: 1400000, transactionCount: 2 },
          outflows: { total: refunded, transactionCount: refunded ? 1 : 0 } },
      });
    }

    it('recovers an allocation, correction and cancellation without returning withdrawn receipts', async () => {
      const input = apply(120000);
      const original = await saved(input);
      const path = lookup(input.requestId) + '&targetInvoiceId=' + target;
      expect((await call(path)).data).toEqual({ status: 'saved', sourceInvoiceId: source, useId: original.id, result: original });
      const next = await invoice('INV-3');
      const move = correct(90000, next);
      const movedPath = lookup(move.requestId) + '&useId=' + original.id + '&targetInvoiceId=' + next;
      const edit = await checked(original.id, move);
      expect((await call(movedPath)).data).toEqual({ status: 'missing' });
      const moved = await call(change(original.id), edit.body);
      expect((await call(path)).data).toEqual({ status: 'deleted', sourceInvoiceId: source, useId: original.id });
      expect((await call(movedPath)).data).toEqual({ status: 'saved', sourceInvoiceId: source, useId: original.id, result: moved.data });
      expect((await call(movedPath.replace(next, target))).status).toBe(409);
      expect((await call(movedPath.replace(original.id, target))).status).toBe(409);
      const replacement = moved.data.replacement;
      await db.payment.updateMany({ where: { invoiceId: next }, data: { accessRevokedAt: new Date() } });
      expect((await call(movedPath)).data.result.replacement.receiptPublicId).toBeNull();
      const undo = cancel();
      const cancelled = await call(change(replacement.id), (await checked(replacement.id, undo)).body);
      expect((await call(lookup(undo.requestId) + '&useId=' + replacement.id)).data).toEqual({
        status: 'saved', sourceInvoiceId: source, useId: replacement.id, result: cancelled.data,
      });
      expect((await call(movedPath)).data).toEqual({ status: 'deleted', sourceInvoiceId: source, useId: original.id });
      expect((await summary(source)).data.overpaid).toBe(400000);
      expect(await db.customerBalanceUse.count({ where: { businessId } })).toBe(0);
      expect(await db.auditLog.count({ where: { businessId, resource: 'customer-balance' } })).toBe(3);
    });

    const fund = (account: string, kind: 'bank' | 'cash', amount: number) =>
      db.openingBalance.create({ data: { account, accountKey: account, businessId, kind, amount, date: paidAt,
        currencyCode: 'IDR', currencyMinorUnit: 0 } });
    const payCash = (cashAccountId: string, amount = 100000) => ({
      requestId: randomUUID(), action: 'correct', method: 'cash', cashAccountId, amount, reason: 'Koreksi sumber refund',
    });

    it('moves the full refund between bank and cash, verifies both balances and replays only the reviewed source', async () => {
      const bank = await fund('utama', 'bank', 500000);
      const cash = await fund('tunai', 'cash', 120000);
      const { id } = await saved({ ...refund(100000), cashAccountId: bank.id });
      const correction = payCash(cash.id);
      const { preview, body } = await checked(id, correction);
      expect(preview).toMatchObject({ availableBefore: 300000, availableAfter: 300000, cashAccountId: cash.id,
        accountImpacts: expect.arrayContaining([
          expect.objectContaining({ id: bank.id, account: 'utama', kind: 'bank', currencyMinorUnit: 0, before: 400000, after: 500000 }),
          expect.objectContaining({ id: cash.id, account: 'tunai', kind: 'cash', currencyMinorUnit: 0, before: 120000, after: 20000 }),
        ]),
      });
      const other = await fund('lain', 'cash', 120000);
      expect((await call(change(id), { ...body, cashAccountId: other.id })).status).toBe(409);
      const updated = await call(change(id), body);
      expect(updated.status).toBe(201);
      expect(await call(change(id), body)).toEqual(updated);
      expect((await call(change(id), { ...body, cashAccountId: other.id })).status).toBe(409);
      expect((await call(lookup(correction.requestId) + '&useId=' + id)).data).toMatchObject({ status: 'saved', result: updated.data });
      expect(await db.customerBalanceUse.findMany({ where: { businessId } })).toMatchObject([
        { id: updated.data.replacement.id, method: 'cash', cashAccountId: cash.id, amount: 100000n },
      ]);
      expect((await summary(source)).data.overpaid).toBe(300000);
      await checkCash(100000);
    });

    it('keeps a newer physical count when correcting an earlier refund to bank', async () => {
      const cash = await fund('laci', 'cash', 180000);
      const bank = await fund('bank', 'bank', 120000);
      const { id } = await saved({ ...refund(100000), method: 'cash', cashAccountId: cash.id });
      await db.cashCount.create({ data: { accountId: cash.id, businessId, requestId: randomUUID(), payloadHash: 'count',
        action: 'count', currencyCode: 'IDR', currencyMinorUnit: 0, originalBook: 80000, originalExpected: 80000,
        before: 80000, after: 80000, delta: 0, physicalDelta: 0, reason: 'Telah dihitung', actorName: 'A' } });
      const { preview, body } = await checked(id, { ...payCash(bank.id), method: 'transfer' });
      expect(preview.accountImpacts).toContainEqual(expect.objectContaining({
        id: cash.id, before: 80000, after: 80000, alreadyCounted: true,
      }));
      expect((await call(change(id), body)).status).toBe(201);
    });

    it('guards cash account changes even when the refund amount stays constant or decreases', async () => {
      const first = await fund('satu', 'cash', 110000);
      const second = await fund('dua', 'cash', 70000);
      const { id } = await saved({ ...refund(100000), method: 'cash', cashAccountId: first.id });
      for (const amount of [100000, 90000]) {
        const move = await checked(id, payCash(second.id, amount));
        expect((await call(change(id), move.body)).status).toBe(409);
      }
      expect(await db.customerBalanceUse.findUnique({ where: { id } })).toMatchObject({ cashAccountId: first.id, amount: 100000n });
      const exact = await checked(id, payCash(second.id, 70000));
      expect((await call(change(id), exact.body)).status).toBe(201);
      await checkCash(70000);
    });

    it('rejects a changed cash balance, active drawer or period lock after reviewing a refund correction', async () => {
      const bank = await fund('bank', 'bank', 300000);
      const cash = await fund('kas', 'cash', 200000);
      const { id } = await saved({ ...refund(100000), cashAccountId: bank.id });
      const changeAccount = () => checked(id, payCash(cash.id));
      const stale = await changeAccount();
      await db.openingBalance.update({ where: { id: cash.id }, data: { amount: 190000 } });
      expect((await call(change(id), stale.body)).status).toBe(409);
      const blocked = await changeAccount();
      const shift = await db.pOSSession.create({ data: { businessId, drawerAccountId: cash.id, cashierId: 'kasir', cashierName: 'A' } });
      expect((await call(change(id), blocked.body)).status).toBe(409);
      await db.pOSSession.update({ where: { id: shift.id }, data: { closedAt: new Date(), closingCash: 190000 } });
      const locked = await changeAccount();
      await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
      expect((await call(change(id), locked.body)).status).toBe(409);
      expect(await db.customerBalanceUse.findUnique({ where: { id } })).toMatchObject({ method: 'transfer', cashAccountId: bank.id });
    });

    it('guards cash refunds and increases against drawer funds without blocking retries or reversal', async () => {
      const { id: cashAccountId } = await db.openingBalance.create({ data: {
        businessId, kind: 'cash', account: 'Kas', accountKey: 'kas', currencyCode: 'IDR',
        currencyMinorUnit: 0, amount: 120000, date: paidAt,
      } });
      const tooMuch = await reviewed({ ...refund(120001), method: 'cash', cashAccountId });
      expect((await post({ ...tooMuch, confirmed: true })).status).toBe(409);
      expect((await summary(source)).data.overpaid).toBe(400000);
      const input = { ...await reviewed({ ...refund(100000), method: 'cash', cashAccountId }), confirmed: true };
      const use = await post(input);
      expect(use.status).toBe(201);
      expect(await post(input)).toEqual(use);
      const id = use.data.id;
      const revise = (amount: number) => checked(id, {
        requestId: randomUUID(), action: 'correct', method: 'cash', amount, reason: 'Koreksi',
      });
      expect((await call(change(id), (await revise(120001)).body)).status).toBe(409);
      expect((await summary(source)).data.overpaid).toBe(300000);
      const exact = await revise(120000);
      expect(exact.preview.cashAccountId).toBe(cashAccountId);
      const updated = await call(change(id), exact.body);
      expect(updated.status).toBe(201);
      expect(await call(change(id), exact.body)).toEqual(updated);
      await checkCash(120000);
      const replacement = updated.data.replacement.id;
      expect((await call(change(replacement), (await checked(replacement, cancel())).body)).status).toBe(201);
      await checkCash(0);
      expect((await summary(source)).data.overpaid).toBe(400000);
    });

    it('validates refund accounts, binds them to review and keeps them through correction', async () => {
      const account = (accountKey: string, overrides: { date?: Date; currencyCode?: string; businessId?: string } = {}) =>
        db.openingBalance.create({ data: { businessId, kind: 'bank', account: accountKey, accountKey, currencyCode: 'IDR',
          currencyMinorUnit: 0, amount: 900000, date: paidAt, ...overrides } });
      const first = await account('utama'), second = await account('cadangan');
      const input = { ...refund(100000), cashAccountId: first.id };
      expect((await preview({ ...apply(200000), cashAccountId: first.id })).status).toBe(400);
      const foreign = await account('lain', { businessId: (await business()).businessId });
      const usd = await account('dolar', { currencyCode: 'USD' });
      const future = await account('baru', { date: new Date('2025-02-01T17:00:00Z') });
      for (const cashAccountId of [foreign.id, usd.id, future.id, null, 123, '']) {
        expect((await preview({ ...input, cashAccountId })).status).toBe(400);
      }
      const body = { ...await reviewed(input), confirmed: true };
      expect((await post({ ...body, cashAccountId: second.id })).status).toBe(409);
      const posted = await post(body);
      expect(posted.status).toBe(201);
      expect(await post(body)).toEqual(posted);
      expect((await post({ ...body, cashAccountId: second.id })).status).toBe(409);
      const id = posted.data.id;
      const correction = { requestId: randomUUID(), action: 'correct', amount: 120000, method: 'transfer', reason: 'Koreksi' };
      const stale = await checked(id, correction);
      await db.customerBalanceUse.update({ where: { id }, data: { cashAccountId: second.id } });
      expect((await call(change(id), stale.body)).status).toBe(409);
      const corrected = await call(change(id), (await checked(id, correction)).body);
      expect(corrected.status).toBe(201);
      const replacement = corrected.data.replacement.id;
      expect(await db.customerBalanceUse.findUnique({ where: { id: replacement } }))
        .toMatchObject({ amount: 120000n, cashAccountId: second.id });
      expect((await call(change(replacement), (await checked(replacement, cancel())).body)).status).toBe(201);
      expect(await db.customerBalanceUse.count({ where: { businessId } })).toBe(0);
    });

    async function withAppliedCredit(amount: number) {
      await db.payment.update({ where: { id: paidId }, data: { amount: 1000000 - amount } });
      const note = await db.creditNote.create({ data: { businessId, customerId, invoiceId: source, issueDate: issuedAt,
        status: 'applied', creditNoteNumber: 'CN-REOPEN', currencyCode: 'IDR', appliedAmount: amount, total: amount, appliedAt: issuedAt } });
      return () => new CreditNotesService(db).update(businessId, note.id, { status: 'cancelled' });
    }

    it('restores the source debt first when cancelling an allocation after its supporting note was cancelled', async () => {
      const withdraw = await withAppliedCredit(400000);
      const use = await saved(apply(300000));
      const stale = await checked(use.id, cancel());
      await withdraw();
      expect((await summary(source)).data).toMatchObject({ remaining: 300000, overpaid: 0 });
      expect((await call(change(use.id), stale.body)).status).toBe(409);
      expect((await call(change(use.id) + '/preview', correct(1))).status).toBe(409);
      const undo = await checked(use.id, cancel());
      expect(undo.preview).toMatchObject({ availableBefore: 0, availableAfter: 0,
        sourceRemainingBefore: 300000, sourceRemainingAfter: 0, oldTargetBefore: 0, oldTargetAfter: 300000 });
      expect((await call(change(use.id), undo.body)).status).toBe(201);
      expect((await summary(source)).data).toMatchObject({ remaining: 0, overpaid: 0 });
      expect(await db.invoice.findUnique({ where: { id: source } })).toMatchObject({ status: 'paid' });
      expect((await summary(target)).data).toMatchObject({ remaining: 300000, paymentCount: 0 });
      expect((await receipt(use.receiptPublicId)).data.status).toBe('cancelled');
    });

    it('limits a replacement refund to real credit after the source reopens and shows only the net amount returned', async () => {
      const withdraw = await withAppliedCredit(200000);
      const use = await saved(refund(300000));
      await withdraw();
      const edit = { requestId: randomUUID(), action: 'correct', reason: 'Revisi', amount: 150000, method: 'cash' };
      expect((await call(base)).data[0]).toMatchObject({ sourceRemaining: 100000, available: 0 });
      expect((await call(change(use.id) + '/preview', { ...edit, amount: 200001 })).status).toBe(409);
      const update = await checked(use.id, edit);
      expect(update.preview).toMatchObject({ availableBefore: 0, availableAfter: 50000,
        sourceRemainingBefore: 100000, sourceRemainingAfter: 0 });
      expect((await call(change(use.id), update.body)).status).toBe(201);
      expect((await summary(source)).data).toMatchObject({ remaining: 0, overpaid: 50000 });
      expect(await db.invoice.findUnique({ where: { id: source } })).toMatchObject({ status: 'paid' });
    });

    it('moves an allocation once, reopens the old invoice, then cancels its replacement without touching cash', async () => {
      const next = await invoice('INV-3');
      const initial = await reviewed(apply(300000));
      const original = (await post(initial)).data;
      const move = correct(250000, next);
      const review = await checked(original.id, move);
      expect(review.preview).toMatchObject({ availableBefore: 100000, availableAfter: 150000,
        oldTargetBefore: 0, oldTargetAfter: 300000, oldTargetInvoiceNumber: 'INV-2', oldTargetMinorUnit: 0,
        targetBefore: 300000, targetAfter: 50000, targetInvoiceNumber: 'INV-3', targetMinorUnit: 0 });
      expect((await summary(target)).data).toMatchObject({ remaining: 0, paymentCount: 1 });
      const submit = () => call(change(original.id), review.body);
      const [first, replay] = await Promise.all([submit(), submit()]);
      expect(first.status).toBe(201);
      expect(replay).toEqual(first);
      expect(first.data).toMatchObject({ action: 'correct', originalProofNumber: original.proofNumber,
        replacement: { kind: 'apply', amount: 250000, targetInvoiceId: next, date: day, receiptPublicId: expect.any(String) } });
      const replacement = first.data.replacement;
      expect(replacement.proofNumber).not.toBe(original.proofNumber);
      expect((await receipt(original.receiptPublicId)).data).toMatchObject({
        status: 'cancelled', receiptNumber: original.receiptNumber, currentRemaining: 300000,
      });
      expect((await receipt(replacement.receiptPublicId)).data).toMatchObject({
        fromCustomerBalance: true, currentRemaining: 50000, amount: 250000,
      });
      expect((await summary(source)).data).toMatchObject({ overpaid: 150000 });
      expect((await summary(target)).data).toMatchObject({ remaining: 300000, paymentCount: 0 });
      expect((await summary(next)).data).toMatchObject({ remaining: 50000, paymentCount: 1 });
      const [row] = (await call(base)).data;
      expect(row.history).toHaveLength(2);
      expect(row.history).toContainEqual(expect.objectContaining({ id: original.id, receiptPublicId: null, reversal: expect.objectContaining({
        action: 'correct', reason: move.reason, actorName: expect.any(String), createdAt: expect.any(String),
        replacementProofNumber: replacement.proofNumber,
      }) }));
      expect((await call(change(original.id), { ...review.body, amount: 1 })).status).toBe(409);
      expect((await post(initial)).status).toBe(409);
      await checkCash();
      const undo = await checked(replacement.id, cancel());
      expect(undo.preview).toMatchObject({ availableBefore: 150000, availableAfter: 400000,
        oldTargetBefore: 50000, oldTargetAfter: 300000, targetBefore: null, targetAfter: null });
      const cancelled = await call(change(replacement.id), undo.body);
      expect(cancelled.status).toBe(201);
      expect(cancelled.data).toMatchObject({ action: 'cancel', originalProofNumber: replacement.proofNumber, replacement: null });
      expect(await call(change(replacement.id), undo.body)).toEqual(cancelled);
      expect((await receipt(replacement.receiptPublicId)).data).toMatchObject({ status: 'cancelled', currentRemaining: 300000 });
      expect((await summary(next)).data).toMatchObject({ remaining: 300000, paymentCount: 0 });
      expect((await summary(source)).data.overpaid).toBe(400000);
      expect((await call(base)).data[0].history).toContainEqual(expect.objectContaining({
        id: replacement.id, reversal: expect.objectContaining({ action: 'cancel', reason: undo.body.reason }),
      }));
      await checkCash();
    });

    it('changes only the difference on the same invoice and respects a revoked receipt and prior installments', async () => {
      await db.payment.create({ data: { invoiceId: target, date: paidAt, method: 'cash', amount: 50000, currencyCode: 'IDR' } });
      const original = await saved(apply(250000));
      await db.payment.update({ where: { receiptPublicId: original.receiptPublicId }, data: { accessRevokedAt: paidAt } });
      const review = await checked(original.id, correct(125000));
      expect(review.preview).toMatchObject({ availableBefore: 150000, availableAfter: 275000,
        targetBefore: 0, targetAfter: 125000, targetInvoiceNumber: 'INV-2' });
      expect((await call(change(original.id), review.body)).status).toBe(201);
      expect((await receipt(original.receiptPublicId)).status).toBe(404);
      expect((await summary(target)).data).toMatchObject({ totalPaid: 175000, remaining: 125000, paymentCount: 2 });
      expect((await call(base)).data[0].available).toBe(275000);
    });

    it('converts each corrected allocation using its invoice precision and rejects rounding or overspending', async () => {
      await db.invoice.update({ where: { id: source }, data: { currencyMinorUnit: 2 } });
      const next = await invoice('INV-3', { currencyMinorUnit: 1 });
      const original = await saved(apply(300000));
      const path = change(original.id);
      expect((await call(path + '/preview', correct(150001, next))).status).toBe(400);
      expect((await call(path + '/preview', correct(400010, next))).status).toBe(409);
      const review = await checked(original.id, correct(150010, next));
      expect(review.preview).toMatchObject({ availableBefore: 100000, availableAfter: 249990,
        oldTargetBefore: 297000, oldTargetAfter: 300000, oldTargetMinorUnit: 0,
        targetBefore: 300000, targetAfter: 284999, targetMinorUnit: 1 });
      const update = await call(path, review.body);
      expect(update.status).toBe(201);
      expect(update.data.replacement.amount).toBe(150010);
      expect((await receipt(update.data.replacement.receiptPublicId)).data).toMatchObject({
        currencyMinorUnit: 1, amount: 15001, remainingAfter: 284999,
      });
      expect((await summary(source)).data.overpaid).toBe(249990);
    });

    it('changes the method and amount of a refund, counts cash once, and blocks reversal while bank-linked', async () => {
      const original = await saved(refund(250000));
      const revise = { requestId: randomUUID(), action: 'correct', reason: 'Tunai, bukan transfer', amount: 150000, method: 'cash' };
      const review = await checked(original.id, revise);
      expect(review.preview).toMatchObject({ availableBefore: 150000, availableAfter: 250000, oldTargetBefore: null,
        oldTargetAfter: null, targetBefore: null, targetAfter: null });
      const linked = await db.bankStatementEntry.create({ data: { businessId, account: 'Bank', accountKey: 'bank',
        reference: randomUUID(), description: 'Refund', date: paidAt, direction: 'outgoing', amount: 250000,
        currencyCode: 'IDR', currencyMinorUnit: 0, recordKind: 'customerRefund', recordId: original.id } });
      expect((await call(change(original.id), review.body)).status).toBe(409);
      expect((await call(change(original.id) + '/preview', cancel())).status).toBe(409);
      await checkCash(250000);
      await db.bankStatementEntry.update({ where: { id: linked.id }, data: { recordKind: null, recordId: null } });
      const ready = await checked(original.id, revise);
      const updated = await call(change(original.id), ready.body);
      expect(updated.status).toBe(201);
      expect(updated.data.replacement).toMatchObject({ kind: 'refund', amount: 150000, method: 'cash', date: day, receiptPublicId: null });
      expect((await summary(source)).data.overpaid).toBe(250000);
      await checkCash(150000);
      const replacement = updated.data.replacement.id;
      const undo = await checked(replacement, cancel());
      expect((await call(change(replacement), undo.body)).status).toBe(201);
      expect((await summary(source)).data.overpaid).toBe(400000);
      await checkCash();
    });

    it('requires an owner, the original transaction, valid same-kind fields, a reason and explicit confirmation', async () => {
      const original = await saved(apply(80000));
      const path = change(original.id);
      const other = await business();
      const foreign = await invoice('OTHER-SHOP', { businessId: other.businessId, customerId: other.customerId });
      const customer = await db.customer.create({ data: { businessId, name: 'Other customer' } });
      const proposal = correct(50000);
      const review = await checked(original.id, proposal);
      expect((await call(path, review.body, '')).status).toBe(401);
      expect((await call(path, review.body, other.owner)).status).toBe(404);
      expect((await call(path.replace(source, target), review.body)).status).toBe(404);
      for (const role of ['staff', 'admin'] as const) {
        const member = await db.businessMember.create({ data: { business: { connect: { id: businessId } }, role, acceptedAt: issuedAt,
          user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
        const token = jwt.sign({ sub: member.userId, membershipId: member.id, businessId, sessionVersion: 0, type: 'access' });
        expect((await call(path + '/preview', proposal, token)).status).toBe(403);
        expect((await call(path, review.body, token)).status).toBe(403);
      }
      for (const id of [foreign, await invoice('OTHER-BUYER', { customerId: customer.id }),
        await invoice('OTHER-CURRENCY', { currencyCode: 'USD', currencyMinorUnit: 2 })]) {
        expect((await call(path + '/preview', correct(50000, id))).status).toBe(404);
      }
      for (const invalid of [{ ...cancel(), reason: '   ' }, { ...cancel(), amount: 1 },
        { ...proposal, amount: 0 }, { ...proposal, amount: '2' }, { ...proposal, method: 'cash' },
        { ...proposal, date: day }, { ...proposal, targetInvoiceId: undefined }]) {
        expect((await call(path + '/preview', invalid)).status).toBe(400);
      }
      for (const confirmed of [false, 'true', 'false', 1, undefined]) {
        expect((await call(path, { ...review.body, confirmed })).status).toBe(400);
      }
      expect((await call(path, { ...proposal, confirmed: true })).status).toBe(400);
      expect((await summary(target)).data).toMatchObject({ totalPaid: 80000, paymentCount: 1 });
      expect((await call(base)).data[0].history).toHaveLength(1);
    });

    it('rejects a stale preview, competing changes, and a subsequent attempt to reverse the same use', async () => {
      const original = await saved(apply(100000));
      const path = change(original.id);
      const next = await invoice('INV-3');
      const stale = await checked(original.id, correct(100000, next));
      await db.payment.create({ data: { invoiceId: next, date: paidAt, method: 'cash', amount: 10000, currencyCode: 'IDR' } });
      expect((await call(path, stale.body)).status).toBe(409);
      expect((await summary(target)).data.totalPaid).toBe(100000);
      expect((await summary(next)).data.totalPaid).toBe(10000);
      const one = await checked(original.id, correct(150000, next));
      const two = await checked(original.id, cancel());
      const outcomes = await Promise.all([call(path, one.body), call(path, two.body)]);
      expect(outcomes.map(row => row.status).sort()).toEqual([201, 409]);
      expect((await call(path + '/preview', cancel())).status).toBe(409);
      const moved = outcomes[0].status === 201;
      expect((await summary(source)).data.overpaid).toBe(moved ? 250000 : 400000);
      expect((await summary(target)).data).toMatchObject({ remaining: 300000, paymentCount: 0 });
      expect((await summary(next)).data.totalPaid).toBe(moved ? 160000 : 10000);
      expect((await call(base)).data[0].history).toHaveLength(moved ? 2 : 1);
    });

    it('rechecks pending payments on both targets and the source, and the original posting period at commit time', async () => {
      const original = await saved(apply(100000));
      const next = await invoice('INV-3');
      const path = change(original.id);
      const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
      for (const invoiceId of [source, target, next]) {
        const review = await checked(original.id, correct(150000, next));
        const externalId = randomUUID();
        const link = await db.paymentLink.create({ data: { invoiceId, configId: config.id, externalId, amount: 1, paidAt,
          expiresAt: paidAt, status: 'PAID', paymentUrl: 'fixture', pendingPayment: { create: { amount: 1, externalId, paidAt, isSandbox: true } } } });
        expect((await call(path, review.body)).status).toBe(409);
        await db.paymentLink.delete({ where: { id: link.id } });
      }
      const undo = await checked(original.id, cancel());
      await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
      expect((await call(path, undo.body)).status).toBe(409);
      expect((await call(path + '/preview', cancel())).status).toBe(409);
      expect((await summary(target)).data).toMatchObject({ totalPaid: 100000, paymentCount: 1 });
      expect((await summary(next)).data.paymentCount).toBe(0);
      expect((await summary(source)).data.overpaid).toBe(300000);
      expect((await receipt(original.receiptPublicId)).data.amount).toBe(100000);
      expect((await call(base)).data[0].history).toHaveLength(1);
    });
  });
});
