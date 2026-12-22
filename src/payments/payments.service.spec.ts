import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { PaymentsController, PaymentsListController } from './payments.controller';
import { ReportsService } from '../reports/reports.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { cashBook } from '../reports/cash-book';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from './payments.service';
import { digest } from './bank-match';
import { BankReconciliationService } from './bank-reconciliation.service';
import { CreditNotesService } from '../credit-notes/credit-notes.service';
import { InvoiceTemplateService } from '../invoices/invoice-template.service';
import { RemindersService } from '../reminders/reminders.service';
import { renderInvoiceReminder } from '../whatsapp/invoice-reminder';

describe('invoice payments', () => {
  let directory: string;
  let db: PrismaService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let businessId: string;
  let actor: {userId: string; email: string};
  let customerId: string;
  const date = '2026-12-02';

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-payments-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
    const business = await db.business.create({ data: {
      name: 'Usaha Uji', user: { create: { email: 'sales@example.test', passwordHash: 'fixture' } },
    } });
    businessId = business.id;
    actor = { userId: business.userId, email: 'sales@example.test' };
    customerId = (await db.customer.create({ data: { businessId, name: 'Pelanggan Uji' } })).id;
    invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    payments = new PaymentsService(db);
  }, 30000);

  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function draft(total = 1000000): Promise<string> {
    const invoice = await invoices.create(businessId, {
      customerId, issueDate: date, dueDate: date,
      items: [{ qty: 1, unitPrice: total, description: 'Jasa' }],
    });
    return invoice.id;
  }

  function transfer(invoiceId: string, amount: number) {
    return payments.create(businessId, invoiceId, { date, amount, method: 'transfer' });
  }

  async function paymentApp() {
    const module = await Test.createTestingModule({ controllers: [PaymentsController, PaymentsListController], providers: [
      JwtStrategy, { provide: PrismaService, useValue: db }, { provide: PaymentsService, useValue: payments },
    ] }).compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true } }));
    return app;
  }

  async function correction(source = 700000, originalAmount = 300000) {
    const app = await paymentApp();
    const first = await draft(source), second = await draft(500000);
    await invoices.updateStatus(businessId, first, 'sent');
    await invoices.updateStatus(businessId, second, 'sent');
    const original = await payments.create(businessId, first, { date, amount: originalAmount, method: 'transfer',
      note: 'Catatan internal', idempotencyKey: randomUUID() }, actor.userId);
    await app.listen(0, '127.0.0.1');
    const url = (await app.getUrl()) + '/invoices/' + first + '/payments/' + original.id + '/correction';
    const jwt = new JwtService({ secret: getJwtSecret() });
    const token = (sub = actor.userId, shop = businessId, membershipId?: string) =>
      jwt.sign({ sub, businessId: shop, membershipId, sessionVersion: 0, type: 'access' });
    async function request(path: string, data?: object, bearer = token()) {
      const response = await fetch(url + path, {
        method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
        headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }) },
      });
      return { status: response.status, ok: response.ok, body: (await response.json()).data, cache: response.headers.get('cache-control') };
    }
    const change = { targetInvoiceId: second, amount: 250000 };
    const confirm = { requestId: randomUUID(), reason: 'Bukti salah faktur' };
    return { app, first, second, original, request, token, change, confirm };
  }

  it('corrects a manual payment atomically and looks up the saved result without creating a second receipt', async () => {
    const { app, first, second, original, request, change, confirm } = await correction();
    try {
      const path = '/requests/' + confirm.requestId;
      expect((await request(path)).body).toEqual({ status: 'missing' });
      const list = await request('/candidates');
      expect(list.body).toContainEqual(expect.objectContaining({ id: second, remaining: 500000 }));
      const review = await request('/preview', change);
      expect(review.body).toMatchObject({ originalAmount: 300000, amount: 250000,
        source: { id: first, before: 400000, after: 700000 }, target: { id: second, before: 500000, after: 250000 } });
      expect(await payments.getSummary(businessId, first)).toMatchObject({ paymentCount: 1, remaining: 400000 });
      const input = { ...change, ...confirm, reviewVersion: review.body.reviewVersion };
      const saved = await request('', input);
      expect(saved.body).toMatchObject({ status: 'saved', invoiceId: second });
      // A response lost before the upgrade must still match the original v2.32 request.
      const audit = await db.auditLog.findFirstOrThrow({ where: { businessId, resourceId: original.id, action: 'correct' } });
      expect(JSON.parse(audit.changes!).signature).toBe(digest([first, original.id, second, change.amount, confirm.reason, input.reviewVersion]));
      expect(saved.body.receiptPublicId).not.toBe(original.receiptPublicId);
      expect((await request('', input)).body).toEqual(saved.body);
      expect((await request('', { ...input, amount: 190000 })).ok).toBe(false);
      expect((await request('', { ...input, requestId: randomUUID() })).ok).toBe(false);
      const status = await request(path);
      expect(status.cache).toContain('no-store');
      expect(status.body).toEqual(saved.body);
      expect(await payments.getSummary(businessId, first)).toMatchObject({ paymentCount: 0, remaining: 700000 });
      expect(await payments.getSummary(businessId, second)).toMatchObject({ paymentCount: 1, remaining: 250000 });
      expect(await payments.findPublicReceipt(original.receiptPublicId)).toMatchObject({ status: 'cancelled' });
      const active = await payments.findPublicReceipt(saved.body.receiptPublicId);
      expect(active).toMatchObject({ amount: 250000, method: 'transfer', currentRemaining: 250000 });
      expect(JSON.stringify(active)).not.toContain(confirm.reason);
      expect(await payments.findAll(businessId, true)).toContainEqual(expect.objectContaining({
        id: original.id, status: 'cancelled', cancellationReason: confirm.reason,
        correctedTo: expect.objectContaining({ invoiceNumber: saved.body.invoiceNumber, receiptNumber: saved.body.receiptNumber }),
      }));
      await payments.cancel(businessId, second, saved.body.paymentId, actor, { reason: 'Dikembalikan' });
      expect((await request(path)).body.status).toBe('deleted');
      expect((await request('', input)).body?.status).not.toBe('saved');
      expect(await payments.getSummary(businessId, second)).toMatchObject({ paymentCount: 0 });
    } finally { await app.close(); }
  });

  it('rechecks the target and source balances before replacing the original payment', async () => {
    const { app, first, second, original, request, change, confirm } = await correction();
    try {
      for (const id of [second, first]) {
        const review = await request('/preview', change);
        expect(review.ok).toBe(true);
        await transfer(id, 10000);
        expect((await request('', { ...change, ...confirm, reviewVersion: review.body.reviewVersion })).status).toBe(409);
        expect(await payments.findPublicReceipt(original.receiptPublicId)).toMatchObject({ amount: 300000 });
      }
      expect(await payments.getSummary(businessId, first)).toMatchObject({ paymentCount: 2, remaining: 390000 });
      expect(await payments.getSummary(businessId, second)).toMatchObject({ paymentCount: 1, remaining: 490000 });
    } finally { await app.close(); }
  });

  describe('manual correction', () => {
    const account = (kind: 'cash' | 'bank', start: string, tenant = businessId, currencyCode = 'IDR') =>
      db.openingBalance.create({ data: {
        businessId: tenant, currencyCode, currencyMinorUnit: 0, account: kind === 'bank' ? 'Bank Uji' : 'Kas Uji',
        accountKey: randomUUID(), kind, date: new Date(start), amount: 0,
      } });

    it('protects spent cash on manual cancellation and verifies the net correction only', async () => {
      const { app, first, original, request, confirm } = await correction();
      try {
        const cash = await account('cash', date);
        await db.payment.update({ where: { id: original.id }, data: { method: 'cash', cashAccountId: cash.id } });
        await db.expense.create({ data: { businessId, currencyCode: 'IDR', date: new Date(date), amount: 200000,
          cashAccountId: cash.id, categoryType: 'operational', description: 'Barang' } });
        await expect(payments.cancel(businessId, first, original.id, actor, { reason: 'Salah' })).rejects.toMatchObject({ status: 409 });
        for (const amount of [199999, 200000]) {
          const payload = { targetInvoiceId: first, method: 'cash', amount };
          const preview = await request('/preview', payload);
          const result = await request('', { ...payload, ...confirm, reviewVersion: preview.body.reviewVersion });
          expect(result.status).toBe(amount === 200000 ? 201 : 409);
        }
      } finally { await app.close(); }
    });

    it('moves a manual receipt between WIB months and accounts without changing the paid balance', async () => {
      const { app, first, original, request, confirm, token } = await correction(300000);
      try {
        const bank = await account('bank', '2025-02-01');
        const cash = await account('cash', '2025-01-31');
        await db.payment.update({ where: { id: original.id }, data: {
          date: new Date('2025-01-31T17:00:00Z'), cashAccountId: bank.id,
        } });
        const list = async (bearer: string) => fetch((await app.getUrl()) + '/payments?includeCancelled=true',
          { headers: { Authorization: 'Bearer ' + bearer } });
        const member = await db.user.create({ data: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } });
        const staff = await db.businessMember.create({ data: { businessId, userId: member.id, role: 'staff', acceptedAt: new Date() } });
        expect((await list(token(member.id, businessId, staff.id))).status).toBe(403);
        expect((await (await list(token())).json()).data).toContainEqual(expect.objectContaining({
          id: original.id, status: 'active', cashAccountId: bank.id,
        }));
        const reports = new ReportsService(db, new ReceivablesService(db));
        const inflows = async (day: string) =>
          (await reports.getCashFlowStatement(businessId, { from: day, to: day })).operatingActivities.inflows;
        expect(await inflows('2025-02-01')).toMatchObject({ total: 300000, byMethod: { transfer: 300000 } });
        const change = { targetInvoiceId: first, amount: 300000, date: '2025-01-31', method: 'cash', cashAccountId: cash.id };
        const review = await request('/preview', change);
        expect(review.ok).toBe(true);
        const cashBefore = { date: '2025-02-01', method: 'transfer', cashAccountId: bank.id, kind: 'bank', account: bank.account, delta: -300000 };
        const cashAfter = { date: change.date, method: change.method, cashAccountId: cash.id, kind: 'cash', account: cash.account, delta: 300000 };
        expect(review.body).toMatchObject({ cashBefore, cashAfter, source: { before: 0, after: 0 } });
        const input = { ...change, ...confirm, reviewVersion: review.body.reviewVersion };
        for (const modified of [{ date: '2025-02-01' }, { method: 'other' }, { cashAccountId: null }]) {
          expect((await request('', { ...input, ...modified })).status).toBe(409);
        }
        const result = await request('', input);
        expect(result.body).toMatchObject({ status: 'saved', invoiceId: first });
        expect(await payments.getSummary(businessId, first)).toMatchObject({ paymentCount: 1, remaining: 0, isPaid: true });
        expect(await inflows('2025-01-31')).toMatchObject({ total: 300000, byMethod: { cash: 300000 } });
        expect(await inflows('2025-02-01')).toMatchObject({ total: 0 });
        const ledger = await cashBook(db, businessId, { currencyCode: 'IDR', currencyMinorUnit: 0, catalogMinorUnit: 0,
          assets: { cash: 300000 } }, new Date('2025-02-01T17:00:00Z'));
        expect(ledger.difference).toBe(0);
        expect(ledger.accounts.find(a => a.id === cash.id)?.book).toMatchObject({ balance: 300000, entries: [{ date: change.date }] });
        expect(ledger.accounts.find(a => a.id === bank.id)?.book).toMatchObject({ balance: 0, entries: [] });
        const audit = await db.auditLog.findFirstOrThrow({ where: { businessId, resourceId: original.id, action: 'correct' } });
        expect(JSON.parse(audit.changes!)).toMatchObject({ cashBefore, cashAfter });
        const receipt = await payments.findPublicReceipt(result.body.receiptPublicId);
        expect(receipt).toMatchObject({ amount: 300000, currentRemaining: 0, method: 'cash', date: new Date(change.date) });
        expect(await payments.findPublicReceipt(original.receiptPublicId)).toMatchObject({ status: 'cancelled' });
        for (const value of [cash.account, cash.id, bank.account, bank.id, confirm.reason]) {
          expect(JSON.stringify(receipt)).not.toContain(value);
        }
        await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-02' } });
        expect((await request('', input)).body).toEqual(result.body);
        for (const modified of [{ date: '2025-02-01' }, { method: 'other' }, { cashAccountId: null }]) {
          expect((await request('', { ...input, ...modified })).status).toBe(409);
        }
      } finally {
        await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
        await app.close();
      }
    });

    it.each([{ method: 'ewallet' }, { date: '2024-02-29' }])('accepts a standalone edit %j, keeping omitted fields', async edit => {
      const { app, first, original, request, confirm } = await correction();
      try {
        const change = { targetInvoiceId: first, amount: 300000, ...edit };
        const preview = await request('/preview', change);
        expect(preview.ok).toBe(true);
        expect(preview.body.cashAfter).toMatchObject({ date, method: 'transfer', cashAccountId: null, account: null, ...edit });
        const saved = await request('', { ...confirm, ...change, reviewVersion: preview.body.reviewVersion });
        expect(saved.ok).toBe(true);
        expect(await db.payment.findUniqueOrThrow({ where: { id: saved.body.paymentId } })).toMatchObject({
          method: preview.body.cashAfter.method, date: new Date(preview.body.cashAfter.date), cashAccountId: null,
        });
        expect(await payments.findPublicReceipt(original.receiptPublicId)).toMatchObject({ status: 'cancelled' });
      } finally { await app.close(); }
    });

    it('validates new dates, account ownership and currency, rechecking the target period and reviewed account', async () => {
      const { app, first, original, request, confirm } = await correction();
      try {
        const other = await db.business.create({ data: { name: 'Lain', user: { create: {
          email: randomUUID() + '@example.test', passwordHash: 'fixture',
        } } } });
        const cash = await account('cash', '2025-01-31');
        const foreign = await account('bank', '2025-01-01', other.id);
        const usd = await account('bank', '2025-01-01', businessId, 'USD');
        const change = { targetInvoiceId: first, amount: 300000, date: '2025-01-31', cashAccountId: cash.id };
        for (const invalid of [{ date: '2025-01-30' }, { date: '2025-02-29' }, { date: '2999-01-01' }, { date: null },
          { date: '2025-01-31T00:00:00Z' }, { method: null }, { method: 'gateway' }, { method: ['cash'] },
          { cashAccountId: '' }, { cashAccountId: usd.id }, { cashAccountId: foreign.id }]) {
          expect((await request('/preview', { ...change, ...invalid })).status).toBe(400);
        }
        const review = await request('/preview', change);
        expect(review.ok).toBe(true);
        const input = { ...change, ...confirm, reviewVersion: review.body.reviewVersion };
        await db.business.update({ where: { id: businessId }, data: { closedThrough: '2025-01' } });
        expect((await request('/preview', change)).status).toBe(409);
        expect((await request('', input)).status).toBe(409);
        await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
        await db.openingBalance.update({ where: { id: cash.id }, data: { account: 'Nama baru' } });
        expect((await request('', input)).status).toBe(409);
        expect(await payments.findPublicReceipt(original.receiptPublicId)).toMatchObject({ amount: 300000 });
      } finally {
        await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
        await app.close();
      }
    });

    it('distinguishes clearing the account from retaining it and preserves the timestamp within a WIB day', async () => {
      const { app, first, original, request, confirm } = await correction();
      try {
        const bank = await account('bank', '2025-02-01');
        const when = new Date('2025-01-31T18:15:26Z');
        await db.payment.update({ where: { id: original.id }, data: { date: when, cashAccountId: bank.id } });
        const current = { targetInvoiceId: first, amount: 300000, date: '2025-02-01' };
        expect((await request('/preview', current)).status).toBe(400);
        expect((await request('/preview', { ...current, date: '2025-01-31' })).status).toBe(400);
        const change = { ...current, method: 'cash', cashAccountId: null };
        const review = await request('/preview', change);
        expect(review.body.cashAfter).toMatchObject({ cashAccountId: null, account: null, kind: null });
        const input = { ...change, ...confirm, reviewVersion: review.body.reviewVersion };
        const saved = await request('', input);
        expect(saved.ok).toBe(true);
        expect((await request('', { ...input, cashAccountId: undefined })).status).toBe(409);
        expect(await db.payment.findUniqueOrThrow({ where: { id: saved.body.paymentId } })).toMatchObject({
          method: 'cash', date: when, cashAccountId: null,
        });
      } finally { await app.close(); }
    });

    it('keeps concurrent correction retries separate from an existing payment with the same request key', async () => {
      const { app, second, original, request, change, confirm } = await correction();
      try {
        const existing = await payments.create(businessId, second, {
          date, amount: change.amount, method: 'transfer', note: 'Catatan internal', idempotencyKey: confirm.requestId,
        }, actor.userId);
        const review = await request('/preview', change);
        const input = { ...change, ...confirm, reviewVersion: review.body.reviewVersion };
        const [first, retry] = await Promise.all([request('', input), request('', input)]);
        expect(first.body).toMatchObject({ status: 'saved', invoiceId: second });
        expect(first.body.paymentId).not.toBe(existing.id);
        expect(retry.body).toEqual(first.body);
        expect(await payments.getSummary(businessId, second)).toMatchObject({ paymentCount: 2, remaining: 0 });
        expect(await db.auditLog.count({ where: { resource: 'payment', resourceId: original.id, action: 'correct' } })).toBe(1);
      } finally { await app.close(); }
    });

    it('reopens a paid invoice for a smaller amount and replaces the public receipt exactly once', async () => {
      const { app, first, original, request, confirm } = await correction(300000);
      try {
        const change = { targetInvoiceId: first, amount: 220000 };
        const review = await request('/preview', change);
        expect(review.body).toMatchObject({ source: { id: first, before: 0, after: 80000 }, target: null });
        const saved = await request('', { ...confirm, ...change, reviewVersion: review.body.reviewVersion });
        expect(saved.body).toMatchObject({ status: 'saved', invoiceId: first });
        const invoice = await invoices.findOne(businessId, first);
        expect(invoice.status).toBe('partial');
        const guest = await invoices.findByPublicId(invoice.publicId);
        expect(guest).toMatchObject({ totalPaid: 220000, remaining: 80000, receipts: [{ publicId: saved.body.receiptPublicId }] });
        expect(await payments.findPublicReceipt(original.receiptPublicId)).toMatchObject({ status: 'cancelled', currentRemaining: 80000 });
        const receipt = await payments.findPublicReceipt(saved.body.receiptPublicId);
        expect(receipt).toMatchObject({ amount: 220000, date: new Date(date), method: 'transfer', remainingAfter: 80000 });
        expect(JSON.stringify(receipt)).not.toContain('Catatan internal');
        expect(await db.payment.findUniqueOrThrow({ where: { id: saved.body.paymentId } })).toMatchObject({ note: 'Catatan internal' });
      } finally { await app.close(); }
    });

    it('rejects no-op, malformed, excessive and cross-currency changes without issuing a receipt', async () => {
      const { app, first, second, request, change, confirm } = await correction();
      try {
        for (const amount of [0, -1, 0.5, true, '100', 500001]) {
          expect((await request('/preview', { ...change, amount })).status).toBe(400);
        }
        for (const amount of [300000, 700001]) {
          expect((await request('/preview', { targetInvoiceId: first, amount })).status).toBe(400);
        }
        const review = await request('/preview', change);
        const input = { ...change, ...confirm, reviewVersion: review.body.reviewVersion };
        expect((await request('', { ...input, reason: '   ' })).status).toBe(400);
        expect((await request('', { ...input, amount: 230000 })).status).toBe(409);
        await db.currency.create({ data: { code: 'EUR', name: 'Euro', minorUnit: 2, symbol: '€', symbolPosition: 'prefix' } });
        await db.invoice.update({ where: { id: second }, data: { currencyCode: 'EUR', currencyMinorUnit: 2 } });
        expect((await request('/preview', change)).status).toBe(404);
        expect((await request('', input)).status).toBe(409);
        expect(await payments.getSummary(businessId, first)).toMatchObject({ paymentCount: 1, remaining: 400000 });
        expect(await payments.getSummary(businessId, second)).toMatchObject({ paymentCount: 0 });
      } finally { await app.close(); }
    });

    it('isolates candidate, preview, confirmation and recovery from another business and non-owner staff', async () => {
      const { app, request, token, change, confirm } = await correction();
      try {
        const other = await db.business.create({ data: {
          name: 'Other', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } },
        } });
        const member = await db.businessMember.create({ data: { businessId, userId: other.userId, role: 'admin', acceptedAt: new Date() } });
        const customer = await db.customer.create({ data: { businessId: other.id, name: 'Pelanggan luar' } });
        const foreign = await invoices.create(other.id, { customerId: customer.id, issueDate: date, dueDate: date,
          items: [{ qty: 1, unitPrice: 500000, description: 'Jasa' }] });
        await invoices.updateStatus(other.id, foreign.id, 'sent');
        expect((await request('/candidates?q=Pelanggan%20luar')).body).toEqual([]);
        expect((await request('/preview', { ...change, targetInvoiceId: foreign.id })).status).toBe(404);
        const review = await request('/preview', change);
        const input = { ...change, ...confirm, reviewVersion: review.body.reviewVersion };
        const denied = [['', 401], [token(other.userId, businessId, member.id), 403], [token(other.userId, other.id), 404]] as const;
        for (const [bearer, status] of denied) {
          expect((await request('/candidates', undefined, bearer)).status).toBe(status);
          expect((await request('/preview', change, bearer)).status).toBe(status);
          expect((await request('', input, bearer)).status).toBe(status);
        }
        expect((await request('', input)).body.status).toBe('saved');
        for (const [bearer, status] of denied) {
          expect((await request('/requests/' + confirm.requestId, undefined, bearer)).status).toBe(status);
        }
      } finally { await app.close(); }
    });

    it('rechecks a period close or bank match made after preview and keeps the original payment', async () => {
      const { app, first, original, request, change, confirm } = await correction();
      try {
        const review = await request('/preview', change);
        const input = { ...change, ...confirm, reviewVersion: review.body.reviewVersion };
        await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-12' } });
        try {
          expect((await request('', input)).status).toBe(409);
        } finally {
          await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
        }
        await db.bankStatementEntry.create({ data: { businessId, account: 'Bank', accountKey: 'bank', date: new Date(date),
          reference: randomUUID(), amount: 300000, currencyCode: 'IDR', currencyMinorUnit: 0, description: 'Pelanggan',
          invoiceId: first, paymentId: original.id } });
        expect((await request('/preview', change)).status).toBe(409);
        expect((await request('', input)).status).toBe(409);
        expect((await request('/requests/' + confirm.requestId)).body.status).toBe('missing');
        expect(await payments.findPublicReceipt(original.receiptPublicId)).toMatchObject({ amount: 300000, currentRemaining: 400000 });
      } finally { await app.close(); }
    });

    it('keeps revoked receipts private through replacement and recovery', async () => {
      const { app, original, request, change, confirm } = await correction();
      try {
        await db.payment.update({ where: { id: original.id }, data: { accessRevokedAt: new Date() } });
        const review = await request('/preview', change);
        const saved = await request('', { ...change, ...confirm, reviewVersion: review.body.reviewVersion });
        expect(saved.body).toMatchObject({ status: 'saved', receiptPublicId: null });
        const replacement = await db.payment.findUniqueOrThrow({ where: { id: saved.body.paymentId } });
        await expect(payments.findPublicReceipt(original.receiptPublicId)).rejects.toMatchObject({ status: 404 });
        await expect(payments.findPublicReceipt(replacement.receiptPublicId)).rejects.toMatchObject({ status: 404 });
        expect((await request('/requests/' + confirm.requestId)).body).toEqual(saved.body);
        const audit = await db.auditLog.findFirstOrThrow({ where: { resourceId: original.id, action: 'correct' } });
        expect(audit.changes).not.toContain(original.receiptPublicId);
        expect(audit.changes).not.toContain(replacement.receiptPublicId);
      } finally { await app.close(); }
    });

    it('rolls back cancellation if recording fails and accepts the same request on retry', async () => {
      const { app, first, second, original, request, change, confirm } = await correction();
      try {
        const review = await request('/preview', change);
        const input = { ...change, ...confirm, reviewVersion: review.body.reviewVersion };
        const record = jest.spyOn(payments, 'recordInTransaction').mockRejectedValueOnce(new BadRequestException('interrupted'));
        try {
          expect((await request('', input)).status).toBe(400);
          expect(record).toHaveBeenCalledTimes(1);
        } finally { record.mockRestore(); }
        expect((await request('/requests/' + confirm.requestId)).body.status).toBe('missing');
        expect(await db.cancelledPayment.count({ where: { id: original.id } })).toBe(0);
        expect(await payments.getSummary(businessId, first)).toMatchObject({ paymentCount: 1, remaining: 400000 });
        expect(await payments.getSummary(businessId, second)).toMatchObject({ paymentCount: 0, remaining: 500000 });
        expect((await request('', input)).body.status).toBe('saved');
      } finally { await app.close(); }
    });
  });

  it('lets only the invoice owner check a missing, recorded or cancelled attempt without posting it again', async () => {
    const app = await paymentApp();
    try {
      await app.listen(0, '127.0.0.1');
      const id = await draft();
      const key = randomUUID();
      const endpoint = (await app.getUrl()) + '/invoices/' + id + '/payments/attempts/';
      const jwt = new JwtService({ secret: getJwtSecret() });
      const lookup = (attempt: string = key, sub = actor.userId, shop = businessId, membershipId?: string) =>
        fetch(endpoint + attempt, { headers: { Authorization: 'Bearer ' + jwt.sign({
          sub, businessId: shop, membershipId, sessionVersion: 0, type: 'access',
        }) } });
      expect((await fetch(endpoint + key)).status).toBe(401);
      expect((await lookup('invalid')).status).toBe(400);
      expect(await (await lookup()).json()).toEqual({ data: { state: 'missing' } });
      const paid = await payments.create(businessId, id, { idempotencyKey: key, amount: 1000000, date, method: 'cash' });
      const response = await lookup(key.toUpperCase());
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.json()).toEqual({ data: { state: 'recorded', payment: JSON.parse(JSON.stringify(paid)) } });
      expect(await (await lookup(randomUUID())).json()).toEqual({ data: { state: 'missing' } });
      const other = await db.business.create({ data: {
        name: 'Other', user: { create: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } },
      } });
      expect((await lookup(key, other.userId, other.id)).status).toBe(404);
      const member = await db.businessMember.create({ data: { businessId, userId: other.userId, role: 'admin', acceptedAt: new Date() } });
      expect((await lookup(key, other.userId, businessId, member.id)).status).toBe(403);
      expect(await payments.getSummary(businessId, id)).toMatchObject({ paymentCount: 1, remaining: 0 });
      await payments.cancel(businessId, id, paid.id, actor, { reason: 'Batal' });
      expect(await (await lookup()).json()).toEqual({ data: { state: 'cancelled' } });
      expect(await payments.getSummary(businessId, id)).toMatchObject({ paymentCount: 0, remaining: 1000000 });
    } finally {
      await app.close();
    }
  });

  it('rejects a different key at a stale balance but replays an existing installment even after settlement', async () => {
    const app = await paymentApp();
    try {
      await app.listen(0, '127.0.0.1');
      const id = await draft(1250000);
      const url = (await app.getUrl()) + '/invoices/' + id + '/payments';
      const token = new JwtService({ secret: getJwtSecret() }).sign({
        sub: actor.userId, businessId, sessionVersion: 0, type: 'access',
      });
      const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
      const post = (key: string) => fetch(url, { method: 'POST', headers, body: JSON.stringify({
        date, method: 'transfer', amount: 500000, expectedRemaining: 1250000, idempotencyKey: key,
      }) });
      const keys = [randomUUID(), randomUUID()];
      const responses = await Promise.all(keys.map(post));
      expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
      const winner = responses.findIndex(r => r.ok);
      const first = await responses[winner].json();
      expect(await responses[1 - winner].json()).toMatchObject({ code: 'PAYMENT_BALANCE_CHANGED' });
      expect(await payments.getSummary(businessId, id)).toMatchObject({ remaining: 750000, paymentCount: 1 });
      await transfer(id, 750000); // Legacy callers may omit the reviewed balance.
      expect((await post(keys[1 - winner])).status).toBe(409);
      expect(await (await post(keys[winner])).json()).toEqual(first);
      expect(await payments.getSummary(businessId, id)).toMatchObject({ remaining: 0, paymentCount: 2 });
    } finally { await app.close(); }
  });

  it('posts a payment to its selected account once, respecting WIB and keeping the account private', async () => {
    const id = await draft();
    const account = await db.openingBalance.create({ data: {
      businessId, currencyCode: 'IDR', currencyMinorUnit: 0, account: 'Toko', accountKey: 'toko',
      kind: 'bank', date: new Date(date), amount: 0,
    } });
    const request = { method: 'transfer' as const, amount: 100000, date: '2026-12-01T17:00:00Z',
      cashAccountId: account.id, idempotencyKey: randomUUID() };
    for (const change of [{ date: '2026-12-01T16:59:59.999Z' }, { cashAccountId: 'missing' }, { cashAccountId: '' }]) {
      await expect(payments.create(businessId, id, { ...request, ...change })).rejects.toMatchObject({ status: 400 });
    }
    const saved = await payments.create(businessId, id, request, actor.userId);
    expect(saved.cashAccountId).toBe(account.id);
    expect(await payments.create(businessId, id, request)).toEqual(saved);
    await expect(payments.create(businessId, id, { ...request, cashAccountId: undefined })).rejects.toMatchObject({ status: 409 });
    expect(await db.payment.count({ where: { invoiceId: id, cashAccountId: account.id } })).toBe(1);
    expect(await payments.findPublicReceipt(saved.receiptPublicId)).not.toHaveProperty('cashAccountId');
    const target = await db.openingBalance.create({ data: {
      businessId, currencyCode: 'IDR', currencyMinorUnit: 0, account: 'Kedua', accountKey: 'kedua',
      kind: 'bank', date: new Date(date), amount: 0,
    } });
    await db.payment.update({ where: { id: saved.id }, data: { cashAccountId: target.id } });
    await db.auditLog.create({ data: { resource: 'cash-account', resourceId: saved.id, action: 'correct',
      businessId, userId: actor.userId, changes: JSON.stringify({ source: { id: account.id }, target: { id: target.id } }) } });
    expect(await payments.create(businessId, id, request)).toMatchObject({ id: saved.id, cashAccountId: target.id });
    await expect(payments.create(businessId, id, { ...request, cashAccountId: target.id })).rejects.toMatchObject({ status: 409 });
    expect(await db.payment.count({ where: { invoiceId: id } })).toBe(1);
    await payments.cancel(businessId, id, saved.id, actor, { reason: 'Salah rekening' });
    expect(await payments.findPublicReceipt(saved.receiptPublicId)).toMatchObject({ status: 'cancelled' });
    expect(await db.payment.count({ where: { cashAccountId: target.id } })).toBe(0);
  });

  it('requires explicit excess allocation at the reviewed balance, preserves the split and replays once', async () => {
    const id = await draft();
    const data = { date, method: 'transfer' as const, amount: 1400000, idempotencyKey: randomUUID() };
    await expect(payments.create(businessId, id, data)).rejects.toMatchObject({ status: 400 });
    await expect(payments.create(businessId, id, { ...data, saveExcess: true, expectedRemaining: 950000 }))
      .rejects.toMatchObject({ status: 409 });
    const accepted = { ...data, saveExcess: true, expectedRemaining: 1000000 };
    await expect(payments.create(businessId, id, { ...accepted, idempotencyKey: undefined })).rejects.toMatchObject({ status: 400 });
    const [first, retry] = await Promise.all([payments.create(businessId, id, accepted), payments.create(businessId, id, accepted)]);
    expect(first).toEqual(retry);
    await expect(payments.create(businessId, id, data)).rejects.toMatchObject({ status: 409 });
    expect(first).toMatchObject({ amount: 1400000, excessAmount: 400000 });
    expect(await payments.findPublicReceipt(first.receiptPublicId)).toMatchObject({
      amount: 1400000, remainingAfter: 0, currentRemaining: 0, excessAmount: 400000,
    });
    expect(await payments.findByInvoice(businessId, id)).toMatchObject([{ excessAmount: 400000 }]);
    expect(await invoices.findOne(businessId, id)).toMatchObject({ status: 'paid', remaining: 0, overpaid: 400000 });
    expect(() => JSON.stringify(first)).not.toThrow();
    await payments.cancel(businessId, id, first.id, actor, { reason: 'Batal uji' });
    expect(await payments.findPublicReceipt(first.receiptPublicId)).toMatchObject({ status: 'cancelled', currentRemaining: 1000000 });
    await expect(payments.create(businessId, id, accepted)).rejects.toMatchObject({ status: 409 });
  });

  it('automatically issues a distinct public receipt for every installment', async () => {
    const id = await draft();
    const first = await transfer(id, 400000);
    const second = await transfer(id, 600000);
    expect(first).toHaveProperty('receiptPublicId', expect.stringMatching(/^[a-f0-9]{32}$/));
    expect(second).toHaveProperty('receiptPublicId', expect.stringMatching(/^[a-f0-9]{32}$/));
    expect(first.receiptPublicId).not.toBe(second.receiptPublicId);
    const invoice = await invoices.findOne(businessId, id);
    const guest = await invoices.findByPublicId(invoice.publicId);
    expect(guest).toHaveProperty('receipts', expect.arrayContaining([
      expect.objectContaining({ amount: 400000 }), expect.objectContaining({ amount: 600000 }),
    ]));
    expect(await payments.findPublicReceipt(first.receiptPublicId)).toEqual({
      publicId: first.receiptPublicId, receiptNumber: expect.stringMatching(/^KWT-[A-F0-9]+$/),
      invoicePublicId: invoice.publicId, invoiceNumber: invoice.invoiceNumber, businessName: 'Usaha Uji',
      customerName: 'Pelanggan Uji', amount: 400000, method: 'transfer', date: new Date(date),
      currencyCode: 'IDR', currencyMinorUnit: 0, invoiceTotal: 1000000, remainingAfter: 600000, currentRemaining: 0,
    });
    expect(await payments.findPublicReceipt(second.receiptPublicId)).toMatchObject({ remainingAfter: 0, currentRemaining: 0 });
    await payments.cancel(businessId, id, first.id, actor, { reason: 'Salah nominal' });
    expect(await payments.findPublicReceipt(first.receiptPublicId)).toEqual({
      publicId: first.receiptPublicId, receiptNumber: expect.stringMatching(/^KWT-[A-F0-9]+$/),
      invoicePublicId: invoice.publicId, invoiceNumber: invoice.invoiceNumber, businessName: 'Usaha Uji',
      customerName: 'Pelanggan Uji', currencyCode: 'IDR', currencyMinorUnit: 0, currentRemaining: 400000,
      status: 'cancelled', cancelledAt: expect.any(Date),
    });
    expect(await payments.findPublicReceipt(second.receiptPublicId)).toMatchObject({ remainingAfter: 0, currentRemaining: 400000 });
    expect((await invoices.findByPublicId(invoice.publicId)).receipts).toHaveLength(1);
  });

  const creditDraft = (invoiceId: string, amount: number) => new CreditNotesService(db).create(businessId, {
    invoiceId, customerId, issueDate: date, items: [{ description: 'Retur', qty: 1, unitPrice: amount }],
  });

  it('freezes the balance at booking after applied credit and shows the live balance after a credit reversal', async () => {
    const id = await draft();
    const creditNotes = new CreditNotesService(db);
    const credit = await creditDraft(id, 100000);
    await creditNotes.applyToInvoice(businessId, credit.id, id);
    const installment = await transfer(id, 400000);
    expect(await payments.findPublicReceipt(installment.receiptPublicId)).toMatchObject({ remainingAfter: 500000, currentRemaining: 500000 });
    await creditNotes.update(businessId, credit.id, { status: 'cancelled' });
    expect(await payments.findPublicReceipt(installment.receiptPublicId)).toMatchObject({ remainingAfter: 500000, currentRemaining: 600000 });
  });

  it('books concurrent retries once, preserves one audit entry, and rejects conflicting or reversed requests', async () => {
    const id = await draft();
    const owner = await db.business.findUniqueOrThrow({ where: { id: businessId }, select: { userId: true } });
    const input = { date, amount: 400000, method: 'transfer' as const, idempotencyKey: randomUUID(), note: 'internal' };
    const retry = () => payments.create(businessId, id, input, owner.userId);
    const [first, concurrent] = await Promise.all([retry(), retry()]);
    expect(concurrent).toEqual(first);
    expect(await db.payment.count({ where: { invoiceId: id } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: 'create', resourceId: first.id } })).toBe(1);
    await expect(payments.create(businessId, id, { ...input, amount: 100000 })).rejects.toMatchObject({ status: 409 });
    await transfer(id, 600000);
    expect(await retry()).toEqual(first);
    await payments.cancel(businessId, id, first.id, actor, null);
    await expect(retry()).rejects.toMatchObject({ status: 409 });
    expect(await payments.getSummary(businessId, id)).toMatchObject({ remaining: 400000, paymentCount: 1 });
  });

  it('exports actual line amounts, cash, credits and outstanding balances in invoice currency', async () => {
    const id = await draft();
    await transfer(id, 400000);
    const note = await creditDraft(id, 125000);
    await new CreditNotesService(db).applyToInvoice(businessId, note.id, id);
    const template = new InvoiceTemplateService();
    const invoice = await invoices.findOneForExport(businessId, id);
    const csv = template.generateCsv(invoice);
    expect(csv).toContain('"Jasa",1,1000000,1000000');
    expect(csv).toContain('Pembayaran diterima,400000');
    expect(csv).toContain('Nota kredit,125000');
    expect(csv).toContain('Sisa tagihan,475000');
    const html = template.generateHtml(invoice);
    expect(html).toContain('Rp475.000');
    expect(html).not.toMatch(/undefined|NaN/);
    await db.invoice.update({where: {id}, data: {dueDate: new Date(Date.now() + 3 * 86400000)}});
    const reminders = new RemindersService(db);
    await reminders.upsertTemplate(businessId, 'H_MINUS_3', {template: '{amount}'});
    expect(await reminders.getInvoicesDueForReminder(businessId)).toEqual(expect.arrayContaining([
      expect.objectContaining({id, remaining: 475000, totalPaid: 400000, totalCredited: 125000}),
    ]));
  });

  it('honors the currency and its minor units in cash, credit, CSV and WhatsApp', async () => {
    await db.currency.create({ data: { code: 'USD', name: 'Dollar', minorUnit: 2, symbol: '$', symbolPosition: 'prefix' } });
    const { id } = await invoices.create(businessId, {
      customerId, issueDate: date, dueDate: date, currencyCode: 'USD',
      items: [{ description: 'Pengembangan', qty: 1, unitPrice: 12345 }],
    });
    const notes = new CreditNotesService(db);
    const rupiah = await notes.create(businessId, {
      customerId, issueDate: date, items: [{ description: 'Retur', qty: 1, unitPrice: 1000 }],
    });
    await expect(notes.applyToInvoice(businessId, rupiah.id, id)).rejects.toThrow(/currency/);
    const installment = await transfer(id, 2000);
    const credit = await creditDraft(id, 3000);
    expect(credit.currencyCode).toBe('USD');
    await notes.applyToInvoice(businessId, credit.id, id);
    const invoice = await invoices.findOneForExport(businessId, id);
    expect(renderInvoiceReminder('Rp {amount} dan {amount}', invoice, invoice.remaining)).toBe('$73,45 dan $73,45');
    expect(new InvoiceTemplateService().generateCsv(invoice)).toContain('Sisa tagihan,73.45');
    expect(await payments.findPublicReceipt(installment.receiptPublicId)).toMatchObject({
      amount: 2000, currencyCode: 'USD', currencyMinorUnit: 2, invoiceTotal: 12345, remainingAfter: 10345, currentRemaining: 7345,
    });
    expect(await invoices.findOne(businessId, id)).toMatchObject({
      totalPaid: 2000, totalCredited: 3000, remaining: 7345, creditNotes: [{id: credit.id, status: 'applied'}],
    });
    expect(await invoices.findByPublicId(invoice.publicId)).not.toHaveProperty('creditNotes');
  });

  it('allows only one concurrent payment or credit against the last amount owed', async () => {
    const id = await draft(3000);
    const note = await creditDraft(id, 3000);
    const results = await Promise.allSettled([
      transfer(id, 3000), new CreditNotesService(db).applyToInvoice(businessId, note.id, id),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const {remaining, totalPaid, totalCredited} = await payments.getSummary(businessId, id);
    expect(remaining).toBe(0);
    expect(totalPaid + totalCredited).toBe(3000);
  });

  it('applies and reverses a noncash credit exactly once while preserving actual receipts', async () => {
    const notes = new CreditNotesService(db);
    const id = await draft();
    const cash = await transfer(id, 400000);
    const note = await creditDraft(id, 600000);
    const attempts = await Promise.all([notes.applyToInvoice(businessId, note.id, id), notes.applyToInvoice(businessId, note.id, id)]);
    expect(attempts.map(result => result.appliedAmount)).toEqual([600000, 600000]);
    expect(await payments.getSummary(businessId, id)).toMatchObject({ totalPaid: 400000, totalCredited: 600000, paymentCount: 1, remaining: 0 });
    expect((await invoices.findOne(businessId, id)).status).toBe('paid');
    await payments.cancel(businessId, id, cash.id, actor, null);
    expect((await invoices.findOne(businessId, id)).status).toBe('partial');
    expect(await payments.getSummary(businessId, id)).toMatchObject({ totalPaid: 0, totalCredited: 600000, remaining: 400000 });
    await notes.update(businessId, note.id, {status: 'cancelled'});
    await notes.update(businessId, note.id, {status: 'cancelled'});
    expect((await invoices.findOne(businessId, id)).status).toBe('sent');
    expect(await payments.getSummary(businessId, id)).toMatchObject({ totalCredited: 0, remaining: 1000000 });
    await expect(notes.remove(businessId, note.id)).rejects.toBeInstanceOf(BadRequestException);
    await expect(notes.applyToInvoice(businessId, note.id, id)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses excessive credit, status bypasses and a credit for a different customer', async () => {
    const notes = new CreditNotesService(db);
    const id = await draft(100000);
    const note = await creditDraft(id, 50000);
    await transfer(id, 60000);
    await expect(notes.applyToInvoice(businessId, note.id, id)).rejects.toBeInstanceOf(BadRequestException);
    await expect(notes.update(businessId, note.id, {status: 'applied'})).rejects.toBeInstanceOf(BadRequestException);
    const another = await db.customer.create({data:{businessId,name:'Another'}});
    await expect(notes.create(businessId, { invoiceId: id, customerId: another.id, issueDate: date,
      items:[{description:'Retur',qty:1,unitPrice:5000}] })).rejects.toBeInstanceOf(BadRequestException);
    expect(await payments.getSummary(businessId,id)).toMatchObject({ totalPaid: 60000, remaining: 40000 });
  });

  it('recalculates a draft after tax-only changes and rejects discounts beyond its subtotal', async () => {
    const id = await draft(10000);
    const updated = await invoices.update(businessId, id, { taxEnabled: true, taxRateBps: 1100 });
    expect(updated).toMatchObject({ total: 11100, taxAmount: 1100 });
    await expect(invoices.update(businessId, id, { discountType: 'amount', discountValue: 12000 })).rejects.toBeInstanceOf(BadRequestException);
    expect((await invoices.findOne(businessId, id)).total).toBe(11100);
  });

  it('records each installment and reopens the invoice when a receipt is removed', async () => {
    const id = await draft();
    await invoices.updateStatus(businessId, id, 'sent');
    const first = await transfer(id, 400000);
    expect(await payments.getSummary(businessId, id)).toMatchObject({ remaining: 600000, totalPaid: 400000, overpaid: 0 });
    const second = await transfer(id, 600000);
    expect((await invoices.findOne(businessId, id)).status).toBe('paid');
    await payments.cancel(businessId, id, second.id, actor, null);
    expect((await invoices.findOne(businessId, id)).status).toBe('partial');
    await payments.cancel(businessId, id, first.id, actor, null);
    expect((await invoices.findOne(businessId, id)).status).toBe('sent');
  });

  it('keeps the active payment, receipt and invoice balance when writing the cancellation audit fails', async () => {
    const id = await draft(100000);
    const payment = await transfer(id, 100000);
    await db.$executeRawUnsafe("CREATE TRIGGER interrupt_cancel BEFORE INSERT ON audit_logs WHEN NEW.action='cancel' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    try {
      await expect(payments.cancel(businessId, id, payment.id, actor, {reason:'wrong amount'})).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER interrupt_cancel');
    }
    expect(await db.cancelledPayment.count({where:{id:payment.id}})).toBe(0);
    expect(await payments.getSummary(businessId, id)).toMatchObject({remaining:0,totalPaid:100000,paymentCount:1});
    expect(await payments.findPublicReceipt(payment.receiptPublicId)).toMatchObject({amount:100000,currentRemaining:0});
  });

  it('requires a receipt to settle a nonzero invoice while allowing a zero-value invoice to close', async () => {
    const id = await draft();
    await expect(invoices.updateStatus(businessId, id, 'paid')).rejects.toBeInstanceOf(BadRequestException);
    expect((await invoices.findOne(businessId, id)).status).toBe('draft');
    const zero = await draft(0);
    expect((await invoices.updateStatus(businessId, zero, 'paid')).status).toBe('paid');
  });

  it('accepts only one of two simultaneous transfers for the same remaining balance', async () => {
    const id = await draft();
    const attempts = await Promise.allSettled([transfer(id, 1000000), transfer(id, 1000000)]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await payments.getSummary(businessId, id)).toMatchObject({ totalPaid: 1000000, remaining: 0, paymentCount: 1 });
  });

  it('shows excess receipts separately from the amount still due', async () => {
    const id = await draft();
    await transfer(id, 1000000);
    await db.payment.create({ data: { invoiceId: id, date: new Date(date), amount: 400000, currencyCode: 'IDR', method: 'qris' } });
    expect(await payments.getSummary(businessId, id)).toMatchObject({
      totalPaid: 1400000, remaining: 0, overpaid: 400000, paymentCount: 2,
    });
  });

  it('keeps original receipts, exposes only net excess and matches an actual balance refund once', async () => {
    const source = await draft();
    const target = await draft(300000);
    const original = await transfer(source, 1000000);
    await db.payment.create({ data: { invoiceId: source, date: new Date(date), amount: 400000, currencyCode: 'IDR', method: 'qris' } });
    const applied = await payments.create(businessId, target, { date, amount: 150000, method: 'other' });
    const data = { businessId, sourceInvoiceId: source, currencyCode: 'IDR', reason: 'internal reference',
      actorName: actor.email, date: new Date(date), payloadHash: 'fixture' };
    await db.customerBalanceUse.create({ data: { ...data, requestId: randomUUID(), amount: 150000, kind: 'apply', targetPaymentId: applied.id } });
    const refund = await db.customerBalanceUse.create({ data: { ...data, requestId: randomUUID(), amount: 75000, kind: 'refund', method: 'transfer' } });
    const origin = await invoices.findOne(businessId, source);
    expect(origin).toMatchObject({ totalPaid: 1175000, overpaid: 175000, remaining: 0 });
    expect(origin.payments.every((p: { canCancel?: boolean }) => p.canCancel === false)).toBe(true);
    expect(await invoices.findByPublicId(origin.publicId)).toMatchObject({ overpaid: 175000, remaining: 0 });
    expect(await payments.findPublicReceipt(original.receiptPublicId)).toMatchObject({ amount: 1000000, currentRemaining: 0 });
    const receipt = await payments.findPublicReceipt(applied.receiptPublicId);
    expect(receipt).toMatchObject({ fromCustomerBalance: true, amount: 150000, currentRemaining: 150000 });
    expect(JSON.stringify(receipt)).not.toContain('internal reference');
    expect((await payments.findAll(businessId)).find(p => p.id === applied.id))
      .toMatchObject({ fromCustomerBalance: true, canCancel: false });
    expect(await payments.findByInvoice(businessId, target)).toMatchObject([{ fromCustomerBalance: true, canCancel: false }]);
    await expect(payments.cancel(businessId, target, applied.id, actor, null)).rejects.toMatchObject({ status: 409 });
    await expect(payments.cancel(businessId, source, original.id, actor, null)).rejects.toMatchObject({ status: 409 });
    const row = await db.bankStatementEntry.create({ data: { businessId, account: 'Bank', accountKey: 'bank', date: new Date(date),
      reference: randomUUID(), amount: 75000, currencyCode: 'IDR', currencyMinorUnit: 0, direction: 'outgoing', description: 'Pelanggan' } });
    const bank = new BankReconciliationService(db, payments);
    const result = await bank.records(businessId, row.id, '', 1, 20);
    expect(result.data).toMatchObject([{ kind: 'customerRefund', id: refund.id, amount: 75000 }]);
    const version = (await bank.list(businessId, 1, 20)).data.find(item => item.id === row.id)!.version;
    await bank.record({ ...actor, businessId }, row.id, { kind: 'customerRefund', id: refund.id, expectedVersion: version });
    expect((await bank.records(businessId, row.id, '', 1, 20)).data).toEqual([]);
    expect((await payments.getSummary(businessId, source)).overpaid).toBe(175000);
  });

  it('retains a draft referenced by a checkout so delayed receipts can still be matched', async () => {
    const id = await draft();
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
    await db.paymentLink.create({ data: {
      configId: config.id, invoiceId: id, amount: 1000000, paymentUrl: 'https://example.test/checkout',
      expiresAt: new Date(date),
    } });
    await expect(invoices.remove(businessId, id)).rejects.toBeInstanceOf(BadRequestException);
    expect(await db.paymentLink.count({ where: { invoiceId: id } })).toBe(1);
    const unused = await draft();
    await expect(invoices.remove(businessId, unused)).resolves.toEqual({ success: true });
  });

  it('rolls back the receipt if saving its invoice status fails', async () => {
    const id = await draft();
    await db.$executeRawUnsafe("CREATE TRIGGER interrupt_status BEFORE UPDATE OF status ON invoices BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    try {
      await expect(transfer(id, 400000)).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER interrupt_status');
    }
    expect(await payments.getSummary(businessId, id)).toMatchObject({ totalPaid: 0, remaining: 1000000, paymentCount: 0 });
  });

  it('omits closed checkout and receipt links while counting both installments and masking retries', async () => {
    const id = await draft();
    const dto = { date, amount: 250000, method: 'transfer' as const, idempotencyKey: randomUUID() };
    const first = await payments.create(businessId, id, dto);
    const second = await transfer(id, 100000);
    const invoice = await invoices.findOne(businessId, id);
    const guest = () => invoices.findByPublicId(invoice.publicId);
    const config = await db.paymentGatewayConfig.upsert({
      where: { businessId_provider: { businessId, provider: 'MIDTRANS' } }, update: {},
      create: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' },
    });
    const checkout = await db.paymentLink.create({ data: {
      configId: config.id, invoiceId: id, amount: 650000, paymentUrl: 'https://example.test/pay',
      expiresAt: new Date(Date.now() + 86400000),
    } });
    expect((await guest()).paymentLinkId).toBe(checkout.id);
    for (const data of [{ accessExpiresAt: new Date(0) }, { accessExpiresAt: null, accessRevokedAt: new Date() }]) {
      await db.paymentLink.update({ where: { id: checkout.id }, data });
      await db.payment.update({ where: { id: first.id }, data });
      await expect(payments.findPublicReceipt(first.receiptPublicId)).rejects.toMatchObject({ status: 404 });
      expect(await guest()).toMatchObject({
        totalPaid: 350000, remaining: 650000, paymentLinkId: null, receipts: [{ publicId: second.receiptPublicId }],
      });
      const masked = { receiptPublicId: null, receiptNumber: first.receiptNumber };
      expect(await payments.create(businessId, id, dto)).toMatchObject(masked);
      expect((await payments.findByInvoice(businessId, id)).find(p => p.id === first.id)).toMatchObject(masked);
      expect((await payments.findAll(businessId)).find(p => p.id === first.id)).toMatchObject(masked);
      expect(JSON.stringify(await invoices.findOne(businessId, id))).not.toContain(first.receiptPublicId);
    }
    await payments.cancel(businessId, id, first.id, actor, { reason: 'Koreksi' });
    await expect(payments.findPublicReceipt(first.receiptPublicId)).rejects.toMatchObject({ status: 404 });
    expect((await payments.findAll(businessId, true)).find(p => p.id === first.id)).toMatchObject({
      receiptPublicId: null, receiptNumber: first.receiptNumber, status: 'cancelled',
    });
  });

  it('keeps a rotated receipt number through cancellation and hides the parent link independently', async () => {
    const id = await draft();
    const paid = await transfer(id, 250000);
    const invoice = await invoices.findOne(businessId, id);
    const newId = randomUUID().replace(/-/g, '');
    await db.payment.update({ where: { id: paid.id }, data: {
      originalReceiptNumber: paid.receiptNumber, receiptPublicId: newId,
    } });
    await expect(payments.findPublicReceipt(paid.receiptPublicId)).rejects.toMatchObject({ status: 404 });
    expect((await invoices.findByPublicId(invoice.publicId)).receipts).toMatchObject([{
      publicId: newId, receiptNumber: paid.receiptNumber,
    }]);
    for (const data of [{ accessExpiresAt: new Date(0) }, { accessExpiresAt: null, accessRevokedAt: new Date() }]) {
      await db.invoice.update({ where: { id }, data });
      await expect(invoices.findByPublicId(invoice.publicId)).rejects.toMatchObject({ status: 404 });
      expect((await invoices.findOne(businessId, id)).publicId).toBeNull();
      expect((await invoices.findOneForExport(businessId, id)).publicId).toBeNull();
      expect(await payments.findPublicReceipt(newId)).toMatchObject({
        invoicePublicId: null, receiptNumber: paid.receiptNumber, currentRemaining: 750000,
      });
    }
    await payments.cancel(businessId, id, paid.id, actor, null);
    expect(await payments.findPublicReceipt(newId)).toMatchObject({
      invoicePublicId: null, receiptNumber: paid.receiptNumber, status: 'cancelled', currentRemaining: 1000000,
    });
    await db.cancelledPayment.update({ where: { id: paid.id }, data: { accessExpiresAt: new Date(0) } });
    await expect(payments.findPublicReceipt(newId)).rejects.toMatchObject({ status: 404 });
  });
});
