import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AuditService } from '../audit/audit.service';
import { CreditNotesService } from '../credit-notes/credit-notes.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { MidtransAdapter, PaymentAdapterFactory } from '../payment-gateway/adapters';
import { PaymentGatewayService } from '../payment-gateway/payment-gateway.service';
import { BankReconciliationService } from '../payments/bank-reconciliation.service';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { QuotationsService } from '../quotations/quotations.service';
import { RecurringService } from '../recurring/recurring.service';
import { HistoricalCostService } from './historical-cost.service';
import { InvoicesService } from './invoices.service';
import { SalesReturnsService } from './sales-returns.service';

jest.mock('../whatsapp/whatsapp.service', () => ({ WhatsAppService: class {} }));

describe('closed sales periods', () => {
  let dir: string, db: PrismaService, invoices: InvoicesService, payments: PaymentsService;
  let businessId: string, customerId: string, userId: string, email: string;
  const january = '2020-01-31T16:59:59.999Z';
  const february = '2020-01-31T17:00:00.000Z';
  const item = { qty: 2, unitPrice: 100, description: 'Buku' };
  const close = (closedThrough: string | null = '2020-01') =>
    db.business.update({ where: { id: businessId }, data: { closedThrough } });
  const draft = (issueDate = january) => invoices.create(businessId,
    { customerId, issueDate, dueDate: february, items: [item] });
  async function issue() {
    const { id } = await draft();
    await invoices.updateStatus(businessId, id, 'sent');
    return id;
  }
  const locked = { status: 409, message: expect.stringContaining('sudah ditutup') };
  const transfer = (date = january) => ({ date, amount: 50, method: 'transfer' as const, idempotencyKey: randomUUID() });

  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-sales-period-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
    invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    payments = new PaymentsService(db);
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    email = randomUUID() + '@example.test';
    const business = await db.business.create({ data: {
      name: 'Toko', user: { create: { email, passwordHash: 'test' } },
    } });
    businessId = business.id;
    userId = business.userId;
    customerId = (await db.customer.create({ data: { name: 'Pelanggan', businessId } })).id;
  });

  it('blocks backdated issuance directly, through payment and through credit until a draft is re-dated', async () => {
    const { id } = await draft();
    const credits = new CreditNotesService(db);
    const note = await credits.create(businessId, { invoiceId: id, customerId, issueDate: january,
      items: [{ ...item, qty: 1 }] });
    await close();
    await expect(invoices.updateStatus(businessId, id, 'sent')).rejects.toMatchObject(locked);
    await expect(payments.create(businessId, id, transfer(february))).rejects.toMatchObject(locked);
    await expect(credits.applyToInvoice(businessId, note.id, id)).rejects.toMatchObject(locked);
    expect(await db.invoiceCostSnapshot.count({ where: { invoiceId: id } })).toBe(0);
    expect(await payments.getSummary(businessId, id)).toMatchObject({ totalCredited: 0, totalPaid: 0 });
    await invoices.update(businessId, id, { issueDate: february });
    await invoices.updateStatus(businessId, id, 'sent');
    await credits.applyToInvoice(businessId, note.id, id);
    expect(await payments.getSummary(businessId, id)).toMatchObject({ totalCredited: 100 });
    await expect(invoices.update(businessId, id, { items: [{ ...item, unitPrice: 1 }] })).rejects.toMatchObject({ status: 400 });
    await expect(invoices.remove(businessId, id)).rejects.toMatchObject({ status: 400 });
  });

  it('checks the final date of recurring and quotation drafts, preserving generation retries', async () => {
    const audit = new AuditService(db);
    const recurring = new RecurringService(db, invoices, audit);
    const schedule = await recurring.create(businessId, { nextDueDate: '2020-01-20', customerId, frequency: 'monthly', items: [item] });
    const generate = () => recurring.generateInvoice(schedule.id, businessId, '2020-01-20', userId, new Date(february));
    const generated = await generate();
    const quotes = new QuotationsService(db, null!, null!, null!, invoices, audit);
    const quote = await quotes.create(businessId, { customerId, issueDate: january, validUntil: '2099-01-01', items: [item] });
    const converted = await quotes.convertToInvoice(businessId, quote.id);
    await invoices.update(businessId, converted.id, { issueDate: january });
    await close();
    expect((await generate()).id).toBe(generated.id);
    expect((await quotes.convertToInvoice(businessId, quote.id)).id).toBe(converted.id);
    for (const id of [generated.id, converted.id]) {
      await expect(invoices.updateStatus(businessId, id, 'sent')).rejects.toMatchObject(locked);
    }
  });

  it('protects receipts on legacy drafts and preserves dated credit application on cancellation', async () => {
    const issued = await issue();
    const credits = new CreditNotesService(db);
    const credit = await credits.create(businessId, { invoiceId: issued, customerId, issueDate: january,
      items: [{ ...item, qty: 1 }] });
    const applied = await credits.applyToInvoice(businessId, credit.id, issued);
    await db.creditNote.update({ where: { id: credit.id }, data: { appliedAt: new Date(january) } });
    const { id } = await draft(february);
    await db.payment.create({ data: { invoiceId: id, date: new Date(january), currencyCode: 'IDR', amount: 50, method: 'cash' } });
    await close();
    await expect(invoices.update(businessId, id, { items: [{ ...item, unitPrice: 1 }] })).rejects.toMatchObject(locked);
    await expect(invoices.updateStatus(businessId, id, 'sent')).rejects.toMatchObject(locked);
    await expect(invoices.remove(businessId, id)).rejects.toMatchObject({ status: 400 });
    expect(await credits.applyToInvoice(businessId, credit.id, issued)).toEqual(applied);
    expect(await credits.update(businessId, credit.id, { status: 'cancelled' }))
      .toMatchObject({ appliedAmount: 100, appliedAt: new Date(january), cancelledAt: expect.any(Date) });
    expect(await payments.getSummary(businessId, issued)).toMatchObject({ totalCredited: 0, remaining: 200 });
  });

  it('protects payments through the last millisecond WIB, preserves retries, and permits new installments', async () => {
    const id = await issue();
    const body = transfer();
    const saved = await payments.create(businessId, id, body);
    const cancel = (paymentId: string) => payments.cancel(businessId, id, paymentId, { userId, email }, { reason: 'Koreksi' });
    const older = await payments.create(businessId, id, transfer('2019-12-31'));
    await cancel(older.id);
    await close();
    expect(await cancel(older.id)).toEqual({ success: true });
    expect(await payments.create(businessId, id, body)).toEqual(saved);
    await expect(payments.create(businessId, id, transfer('2019-12-31'))).rejects.toMatchObject(locked);
    await expect(payments.create(businessId, id, transfer())).rejects.toMatchObject(locked);
    await expect(cancel(saved.id)).rejects.toMatchObject(locked);
    await expect(payments.cancel(businessId, id, saved.id, { userId, email }, null)).rejects.toMatchObject(locked);
    const current = await payments.create(businessId, id, transfer(february));
    await cancel(current.id);
    expect(await payments.getSummary(businessId, id)).toMatchObject({ remaining: 150, paymentCount: 1 });
    await close(null);
    await cancel(saved.id);
    expect(await payments.getSummary(businessId, id)).toMatchObject({ remaining: 200, paymentCount: 0 });
  });

  it('rolls back bank moves and new postings, while still allowing matches to existing payments', async () => {
    const source = await issue(), target = await issue();
    const bank = new BankReconciliationService(db, payments);
    const actor = { userId, email, businessId };
    await bank.importCsv(businessId, userId, 'Rekening', [
      'date,reference,description,amount,currency', '2020-01-23,A,Transfer,50,IDR', '2020-01-24,B,Transfer,50,IDR',
    ].join('\n'));
    const [a, b] = await db.bankStatementEntry.findMany({ where: { businessId }, orderBy: { reference: 'asc' } });
    const initial = await bank.confirm(businessId, userId, a.id, source);
    const existing = await payments.create(businessId, target, transfer('2020-01-24'));
    const move = { mode: 'move' as const, invoiceId: target, expectedVersion: initial.version };
    const preview = await bank.correct(actor, a.id, move, false);
    if (!('reviewVersion' in preview)) throw new Error('Missing bank preview');
    await close();
    await expect(bank.correct(actor, a.id, { ...move, reason: 'Tujuan salah', reviewVersion: preview.reviewVersion }, true))
      .rejects.toMatchObject(locked);
    expect(await bank.confirm(businessId, userId, a.id, source)).toEqual(initial);
    await expect(bank.confirm(businessId, userId, b.id, source)).rejects.toMatchObject(locked);
    expect(await bank.confirm(businessId, userId, b.id, target, existing.id)).toMatchObject({ createdPayment: false });
    expect(await db.payment.count({ where: { invoice: { businessId } } })).toBe(2);
    expect(await db.cancelledPayment.count({ where: { invoice: { businessId } } })).toBe(0);
  });

  it('checks provider settlement time inside the claim and prevents paying locked drafts', async () => {
    const adapter = new MidtransAdapter();
    const gateway = new PaymentGatewayService(db, new PaymentAdapterFactory(adapter));
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
    const link = (invoiceId: string) => db.paymentLink.create({ data: { invoiceId, externalId: randomUUID(), configId: config.id,
      expiresAt: new Date(Date.now() + 60000), amount: 200, paymentUrl: 'https://example.test/checkout' } });
    const draftId = (await draft()).id;
    const oldDraft = await link(draftId);
    const issued = await link(await issue());
    jest.spyOn(adapter, 'validateWebhook').mockReturnValue(true);
    const status = jest.spyOn(adapter, 'getPaymentStatus').mockImplementation(async externalId => ({
      status: 'paid', externalId, currency: 'IDR', paidAmount: 200, paidAt: new Date(january),
    }));
    const receive = () => gateway.processWebhook('MIDTRANS', { order_id: issued.externalId, gross_amount: '200.00' });
    await close();
    await expect(gateway.createPaymentLink(businessId, draftId, {})).rejects.toMatchObject(locked);
    expect(await gateway.getPaymentLink(businessId, draftId)).toBeNull();
    expect(await gateway.getPaymentLinkById(oldDraft.id)).toMatchObject({ status: 'CANCELLED', paymentUrl: null });
    await expect(receive()).rejects.toMatchObject(locked);
    expect(await db.paymentLink.findUniqueOrThrow({ where: { id: issued.id } })).toMatchObject({ status: 'ACTIVE', paidAt: null });
    status.mockImplementation(async externalId => ({
      status: 'paid', externalId, currency: 'IDR', paidAmount: 200, paidAt: new Date(february),
    }));
    expect(await receive()).toMatchObject({ status: 'PAID' });
    await close('2020-02');
    expect(await receive()).toMatchObject({ status: 'PAID' });
    expect(await db.payment.count({ where: { invoiceId: issued.invoiceId } })).toBe(1);
  });

  it('allows unlinking a legacy UTC match without moving cash across the WIB boundary', async () => {
    const source = await issue(), target = await issue();
    const bank = new BankReconciliationService(db, payments);
    const actor = { userId, email, businessId };
    const existing = await payments.create(businessId, source, transfer(february));
    await bank.importCsv(businessId, userId, 'Rekening',
      'date,reference,description,amount,currency\n2020-01-31,UTC,Transfer,50,IDR');
    const row = await db.bankStatementEntry.findFirstOrThrow({ where: { businessId } });
    await db.bankStatementEntry.update({ where: { id: row.id }, data: { invoiceId: source, paymentId: existing.id } });
    const [linked] = (await bank.list(businessId, 1, 1)).data;
    await close();
    await expect(bank.correct(actor, row.id, { expectedVersion: linked.version, mode: 'move', invoiceId: target }, false))
      .rejects.toMatchObject({ status: 409 });
    const input = { expectedVersion: linked.version, mode: 'unlink' as const };
    const preview = await bank.correct(actor, row.id, input, false);
    if (!('reviewVersion' in preview)) throw new Error('Missing bank preview');
    await bank.correct(actor, row.id, { ...input, reviewVersion: preview.reviewVersion, reason: 'Tanggal berbeda' }, true);
    expect(await db.bankStatementEntry.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ paymentId: null, invoiceId: null });
    expect(await payments.getSummary(businessId, source)).toMatchObject({ totalPaid: 50, remaining: 150 });
  });

  it('blocks HPP backfill and correction on closed cash activity, but not an old unpaid invoice', async () => {
    const costs = new HistoricalCostService(db, new AuditService(db));
    const input = async (id: string, correction = false) => {
      const view = await costs.detail(businessId, id, userId);
      return { requestId: randomUUID(), expectedVersion: view.version, reason: 'Nota beli', correction,
        items: [{ invoiceItemId: view.items[0].invoiceItemId, unitCost: correction ? 42 : 40 }] };
    };
    const paid = await issue(), missing = await issue(), open = await issue();
    for (const id of [paid, missing]) await payments.create(businessId, id, transfer());
    const initial = await input(paid);
    const saved = await costs.save(businessId, paid, userId, initial);
    await close();
    expect(await costs.save(businessId, paid, userId, initial)).toEqual(saved);
    await expect(costs.save(businessId, paid, userId, await input(paid, true))).rejects.toMatchObject(locked);
    await expect(costs.save(businessId, missing, userId, await input(missing))).rejects.toMatchObject(locked);
    expect(await costs.save(businessId, open, userId, await input(open))).toMatchObject({ after: { totalCost: 80 } });
  });

  it('keeps a return in the closed month and allows its reversal only as a new event', async () => {
    const id = await issue();
    const audit = new AuditService(db);
    const returns = new SalesReturnsService(db, audit);
    const costs = new HistoricalCostService(db, audit);
    const view = () => returns.list(businessId, id, userId);
    const first = await view();
    const invoiceItemId = first.items[0].invoiceItemId;
    const row = await returns.create(businessId, id, userId, { requestId: randomUUID(), expectedVersion: first.version,
      reason: 'Rusak', confirmedRefundAmount: 0, items: [{ invoiceItemId, qty: 1, restock: false }] });
    await db.salesReturn.update({ where: { id: row.id }, data: { createdAt: new Date(january) } });
    await db.creditNote.updateMany({ where: { invoiceId: id }, data: { issueDate: new Date(january), appliedAt: new Date(january) } });
    await close();
    await returns.revise(businessId, id, row.id, userId, { requestId: randomUUID(), expectedVersion: (await view()).version,
      reason: 'Koreksi', confirmedRefundDelta: 0, items: [] });
    expect(await db.creditNote.findFirstOrThrow({ where: { invoiceId: id } }))
      .toMatchObject({ appliedAt: new Date(january), cancelledAt: expect.any(Date), appliedAmount: 100n });
    const state = await costs.detail(businessId, id, userId);
    await expect(costs.save(businessId, id, userId, { expectedVersion: state.version, requestId: randomUUID(), reason: 'Nota beli',
      items: [{ invoiceItemId, unitCost: 40 }] })).rejects.toMatchObject(locked);
  });
});
