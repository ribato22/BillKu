import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { PaymentsController } from './payments.controller';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from './payments.service';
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
    const module = await Test.createTestingModule({ controllers: [PaymentsController], providers: [
      JwtStrategy, { provide: PrismaService, useValue: db }, { provide: PaymentsService, useValue: payments },
    ] }).compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true } }));
    return app;
  }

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
