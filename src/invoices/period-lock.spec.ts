import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AuditService } from '../audit/audit.service';
import { ReceivablesService } from '../receivables/receivables.service';
import { ReportsService } from '../reports/reports.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { CreditNotesService } from '../credit-notes/credit-notes.service';
import { CustomerStatementsService } from '../customers/customer-statements.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { MidtransAdapter, PaymentAdapterFactory } from '../payment-gateway/adapters';
import { PaymentGatewayController, PublicPaymentController, WebhookController } from '../payment-gateway/payment-gateway.controller';
import { PaymentGatewayService } from '../payment-gateway/payment-gateway.service';
import { BankReconciliationService } from '../payments/bank-reconciliation.service';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { QuotationsService } from '../quotations/quotations.service';
import { RecurringService } from '../recurring/recurring.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';
import { PosService } from '../pos/pos.service';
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

  it('protects against archived items from a stale catalog without breaking old promises or retries', async () => {
    const audit = new AuditService(db);
    const recurring = new RecurringService(db, invoices, audit);
    const quotes = new QuotationsService(db, null!, null!, null!, invoices, audit);
    const sales = new SalesOrdersService(db, new InvoiceNumberingService(db));
    const product = await db.product.create({ data: { businessId, name: 'Buku', price: 100 } });
    const items = [{ ...item, productId: product.id }];
    const body = { customerId, issueDate: january, dueDate: february, items, clientRequestId: randomUUID() };
    const original = await invoices.create(businessId, body);
    const quote = () => quotes.create(businessId, { customerId, issueDate: january, validUntil: '2099-01-01', items });
    const schedule = () => recurring.create(businessId, { nextDueDate: '2020-01-20', customerId, frequency: 'monthly', items });
    const promised = await quote();
    const template = await schedule();
    const order = await sales.create(businessId, { customerId, orderDate: january, items: [item] });
    await db.$executeRaw`UPDATE products SET archived_at=CURRENT_TIMESTAMP WHERE id=${product.id}`;
    expect((await invoices.create(businessId, body)).id).toBe(original.id);
    await expect(invoices.create(businessId, { ...body, clientRequestId: randomUUID() })).rejects.toMatchObject({ status: 400 });
    await expect(invoices.update(businessId, (await draft()).id, { items })).rejects.toMatchObject({ status: 400 });
    await expect(quote()).rejects.toMatchObject({ status: 400 });
    await expect(schedule()).rejects.toMatchObject({ status: 400 });
    await expect(sales.create(businessId, { customerId, orderDate: january, items })).rejects.toMatchObject({ status: 400 });
    await expect(sales.update(businessId, order.id, { items })).rejects.toMatchObject({ status: 400 });
    expect(await db.salesOrderItem.count({ where: { salesOrderId: order.id, productId: null } })).toBe(1);
    expect(await new PosService(db).searchProducts(businessId, 'Buku')).toEqual([]);
    expect((await quotes.convertToInvoice(businessId, promised.id)).id).toBeTruthy();
    expect((await recurring.generateInvoice(template.id, businessId, '2020-01-20', userId, new Date(february))).id).toBeTruthy();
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
    const moveRequest = { mode: 'move' as const, invoiceId: target, expectedVersion: initial.version };
    // The 24 January payment may be the same deposit. The new payment must
    // first pass confirmation of that warning, then still obey period locking.
    await expect(bank.correct(actor, a.id, moveRequest, false)).rejects.toMatchObject({ status: 409 });
    const candidates = await bank.candidates(businessId, a.id, '', 1, 20, 'move');
    const separate = candidates.data.find(c => c.id === target && c.kind === 'invoice');
    expect(separate?.nearbyVersion).toEqual(expect.any(String));
    const move = { ...moveRequest, nearbyVersion: separate!.nearbyVersion };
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
    jest.spyOn(adapter, 'createPaymentLink').mockRejectedValue(new Error('Unexpected provider call'));
    jest.spyOn(adapter, 'cancelPaymentLink').mockRejectedValue(new Error('Unexpected provider call'));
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
    expect(await receive()).toMatchObject({ status: 'PAID', pendingPosting: true });
    expect(await db.paymentLink.findUniqueOrThrow({ where: { id: issued.id } }))
      .toMatchObject({ status: 'PAID', paidAt: new Date(january) });
    expect(await gateway.getPaymentLinkById(issued.id)).toMatchObject({ pendingPosting: true, paymentUrl: null, receiptPublicId: null });
    expect(await db.payment.count({ where: { invoiceId: issued.invoiceId } })).toBe(0);
    // A different link paid one millisecond later belongs to the next WIB month.
    await close(null);
    const next = await link(await issue());
    await close();
    status.mockImplementation(async externalId => ({
      status: 'paid', externalId, currency: 'IDR', paidAmount: 200, paidAt: new Date(february),
    }));
    const receiveNext = () => gateway.processWebhook('MIDTRANS', { order_id: next.externalId, gross_amount: '200.00' });
    expect(await receiveNext()).toMatchObject({ status: 'PAID' });
    await close('2020-02');
    expect(await receiveNext()).toMatchObject({ status: 'PAID' });
    expect(await db.payment.count({ where: { invoiceId: next.invoiceId } })).toBe(1);
  });

  async function checkout(invoiceId: string, amount = 200, paidAt = january) {
    const adapter = new MidtransAdapter();
    jest.spyOn(adapter, 'createPaymentLink').mockRejectedValue(new Error('Unexpected provider call'));
    jest.spyOn(adapter, 'cancelPaymentLink').mockRejectedValue(new Error('Unexpected provider call'));
    const gateway = new PaymentGatewayService(db, new PaymentAdapterFactory(adapter));
    const config = await db.paymentGatewayConfig.create({ data: {
      businessId, provider: 'MIDTRANS', serverKey: 'fixture-key', isSandbox: true,
    } });
    const externalId = randomUUID();
    const { id: linkId } = await db.paymentLink.create({ data: { invoiceId, externalId, configId: config.id,
      amount, expiresAt: new Date(Date.now() + 60000), paymentUrl: 'https://example.test/pay' } });
    const signature = jest.spyOn(adapter, 'validateWebhook').mockReturnValue(true);
    const evidence = { status: 'paid' as const, externalId, currency: 'IDR', paidAmount: amount,
      paidAt: new Date(paidAt), paymentMethod: 'qris' };
    const verify = jest.spyOn(adapter, 'getPaymentStatus').mockResolvedValue(evidence);
    const receive = () => gateway.processWebhook('MIDTRANS', { order_id: externalId, gross_amount: amount + '.00' });
    const list = () => gateway.listPending(businessId, userId);
    const retry = () => gateway.retryPending(businessId, userId, linkId);
    return { gateway, signature, verify, evidence, receive, list, retry, linkId, configId: config.id };
  }

  it('recovers a missed notification from the owner panel, validates public access and posts once despite a late webhook', async () => {
    const id = await issue();
    const { gateway, linkId, verify, evidence, receive } = await checkout(id);
    const module = await Test.createTestingModule({
      controllers: [PaymentGatewayController, PublicPaymentController],
      providers: [JwtStrategy, { provide: PrismaService, useValue: db }, { provide: PaymentGatewayService, useValue: gateway }],
    }).compile();
    const app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    try {
      const base = await app.getUrl();
      const jwt = new JwtService({ secret: getJwtSecret() });
      const session = (sub: string, membershipId?: string) =>
        jwt.sign({ sub, membershipId, businessId, sessionVersion: 0, type: 'access' });
      const headers = { Authorization: 'Bearer ' + session(userId) };
      const queue = base + '/payment-gateway/recovery';
      const ownerCheck = queue + '/' + linkId + '/check';
      const guestCheck = base + '/pay/' + linkId + '/check';
      expect((await fetch(base + '/pay/' + randomUUID() + '/check', { method: 'POST' })).status).toBe(404);
      const check = () => fetch(ownerCheck, { method: 'POST', headers });
      expect((await fetch(queue)).status).toBe(401);
      expect((await fetch(ownerCheck, { method: 'POST' })).status).toBe(401);
      const member = await db.businessMember.create({ data: { business: { connect: { id: businessId } }, role: 'admin',
        acceptedAt: new Date(), user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
      const staff = { Authorization: 'Bearer ' + session(member.userId, member.id) };
      expect((await fetch(ownerCheck, { method: 'POST', headers: staff })).status).toBe(403);
      expect((await fetch(queue, { headers: staff })).status).toBe(403);
      await expect(gateway.checkSettlement(linkId, { type: 'owner', userId: randomUUID(), businessId })).rejects.toMatchObject({ status: 404 });
      const response = await fetch(queue, { headers });
      expect(response.headers.get('cache-control')).toContain('no-store');
      const body = await response.json();
      expect(body).toMatchObject({ data: [{ linkId, invoiceId: id, amount: 200, lastCheckedAt: null, isSandbox: true }] });
      expect(JSON.stringify(body)).not.toMatch(/serverKey|fixture-key|webhookData|paymentUrl|externalId/);
      await db.paymentLink.update({ where: { id: linkId }, data: { accessRevokedAt: new Date() } });
      expect((await fetch(guestCheck, { method: 'POST' })).status).toBe(404);
      await db.paymentLink.update({ where: { id: linkId }, data: { accessRevokedAt: null, accessExpiresAt: new Date(0) } });
      expect((await fetch(guestCheck, { method: 'POST' })).status).toBe(404);
      expect(verify).not.toHaveBeenCalled();
      verify.mockResolvedValueOnce({ ...evidence, status: 'pending', paidAt: undefined });
      expect(await (await check()).json()).toMatchObject({ data: { status: 'PENDING' } });
      expect(await (await check()).json()).toMatchObject({ data: { status: 'WAIT' } });
      expect(verify).toHaveBeenCalledTimes(1);
      expect((await payments.getSummary(businessId, id)).paymentCount).toBe(0);
      await db.paymentLink.update({ where: { id: linkId }, data: { accessExpiresAt: null, lastCheckedAt: null } });
      const [owner, guest] = await Promise.all([check(), fetch(guestCheck, { method: 'POST' })]);
      const results = await Promise.all([owner.json(), guest.json()]);
      expect(results.map(r => r.data.status)).toContain('PAID');
      expect(verify).toHaveBeenCalledTimes(2);
      await receive();
      expect(await (await fetch(queue, { headers })).json()).toEqual({ data: [] });
      expect(await payments.getSummary(businessId, id)).toMatchObject({ totalPaid: 200, remaining: 0, paymentCount: 1 });
      const stored = await db.payment.findFirstOrThrow({ where: { invoiceId: id } });
      expect((await gateway.getPaymentLinkById(linkId)).receiptPublicId).toBe(stored.receiptPublicId);
    } finally { await app.close(); }
  });

  it('ignores unverified redirect data, keeps recovered money in the closed-period queue and checks only one settlement', async () => {
    const id = await issue();
    const { gateway, linkId, verify, evidence, receive, retry } = await checkout(id);
    const check = () => gateway.checkSettlement(linkId, { type: 'customer' });
    const reset = () => db.paymentLink.update({ where: { id: linkId }, data: { lastCheckedAt: null } });
    verify.mockResolvedValueOnce(null);
    expect(await check()).toEqual({ status: 'UNAVAILABLE' });
    for (const mismatch of [{ paidAmount: 1 }, { currency: 'USD' }, { externalId: 'unrelated' }]) {
      await reset();
      verify.mockResolvedValueOnce({ ...evidence, ...mismatch });
      await expect(check()).rejects.toMatchObject({ status: 400 });
    }
    expect(await payments.getSummary(businessId, id)).toMatchObject({ totalPaid: 0, paymentCount: 0 });
    await reset();
    await close();
    expect(await check()).toEqual({ status: 'PAID', pendingPosting: true });
    await receive();
    expect(await check()).toEqual({ status: 'PAID', pendingPosting: true });
    expect(await payments.getSummary(businessId, id)).toMatchObject({ pendingPosting: true, paymentCount: 0 });
    expect(await db.pendingGatewayPayment.count({ where: { linkId } })).toBe(1);
    await close(null);
    await retry();
    await receive();
    expect(await payments.getSummary(businessId, id)).toMatchObject({ remaining: 0, paymentCount: 1 });
  });

  it('keeps one verified settlement outside the books until owner rechecks it, including retries and installments', async () => {
    const id = await issue();
    const statements = new CustomerStatementsService(db);
    const shared = await statements.publish(businessId, customerId, userId);
    const statement = () => statements.publicStatement(shared.publicId);
    const initial = transfer('2020-01-01');
    const part = await payments.create(businessId, id, initial);
    const before = await invoices.findOne(businessId, id);
    const { gateway, verify, receive, list, retry, linkId } = await checkout(id, 150);
    await close();
    const [received, duplicate] = await Promise.all([receive(), receive()]);
    expect(received).toMatchObject({ status: 'PAID', pendingPosting: true });
    expect(duplicate).toEqual(received);
    const queue = await list();
    expect(queue).toMatchObject([{ invoiceId: id, linkId, invoiceNumber: before.invoiceNumber, customerName: 'Pelanggan',
      lockedMonth: '2020-01', canRetry: false, amount: 150, isSandbox: true, currencyCode: 'IDR' }]);
    expect(JSON.stringify(queue)).not.toMatch(/fixture-key|webhookData|serverKey|paymentUrl/);
    expect(await invoices.findByPublicId(before.publicId))
      .toMatchObject({ pendingPosting: true, remaining: 150, totalPaid: 50, paymentLinkId: null, bankTransfer: null });
    expect(await invoices.findOne(businessId, id)).toMatchObject({ pendingPosting: true, status: 'partial' });
    expect((await invoices.findAll(businessId)).data).toMatchObject([{ pendingPosting: true }]);
    expect(await payments.getSummary(businessId, id)).toMatchObject({ pendingPosting: true, remaining: 150 });
    expect(await payments.findPublicReceipt(part.receiptPublicId)).toMatchObject({ pendingPosting: true, remainingAfter: 150 });
    expect((await statement()).groups).toMatchObject([{ remaining: 0, invoices: [
      { pendingPosting: true, invoiceNumber: before.invoiceNumber, totalPaid: 50, remaining: 150 },
    ] }]);
    expect(await payments.create(businessId, id, initial)).toEqual(part);
    await expect(payments.create(businessId, id, transfer(february))).rejects.toMatchObject({ status: 409 });
    await expect(gateway.createPaymentLink(businessId, id, {})).rejects.toMatchObject({ status: 409 });
    verify.mockClear();
    await expect(retry()).rejects.toMatchObject(locked);
    expect(verify).not.toHaveBeenCalled();
    await close(null);
    // Another webhook does not bypass the owner's explicit review.
    expect(await receive()).toMatchObject({ pendingPosting: true });
    const credits = new CreditNotesService(db);
    const note = await credits.create(businessId, { invoiceId: id, customerId, issueDate: january, items: [{ ...item, qty: 1 }] });
    await expect(credits.applyToInvoice(businessId, note.id, id)).rejects.toMatchObject({ status: 409 });
    await expect(payments.cancel(businessId, id, part.id, { userId, email }, null)).rejects.toMatchObject({ status: 409 });
    const returns = new SalesReturnsService(db, new AuditService(db));
    const state = await returns.list(businessId, id, userId);
    await expect(returns.create(businessId, id, userId, { requestId: randomUUID(), expectedVersion: state.version,
      reason: 'Rusak', confirmedRefundAmount: 0, items: [{ invoiceItemId: state.items[0].invoiceItemId, qty: 1, restock: false }] }))
      .rejects.toMatchObject({ status: 409 });
    expect(await list()).toMatchObject([{ lockedMonth: null, canRetry: true }]);
    expect(await db.payment.count({ where: { gatewayLinkId: linkId } })).toBe(0);
    const [first, second] = await Promise.all([retry(), retry()]);
    expect(first).toMatchObject({ invoiceId: id, linkId, status: 'PAID', pendingPosting: false });
    expect(second).toEqual(first);
    expect(await list()).toEqual([]);
    expect((await statement()).groups).toEqual([]);
    const payment = await db.payment.findUniqueOrThrow({ where: { gatewayLinkId: linkId } });
    expect(payment).toMatchObject({ method: 'qris', date: new Date(january), amount: 150n, receiptRemainingAfter: 0n });
    expect(await gateway.getPaymentLinkById(linkId)).toMatchObject({ status: 'PAID', receiptPublicId: payment.receiptPublicId });
    expect(await payments.findPublicReceipt(part.receiptPublicId)).toMatchObject({ currentRemaining: 0, remainingAfter: 150 });
    expect(await payments.findPublicReceipt(part.receiptPublicId)).not.toHaveProperty('pendingPosting');
    expect(await payments.getSummary(businessId, id)).toMatchObject({ totalPaid: 200, remaining: 0, paymentCount: 2 });
    await close();
    verify.mockClear();
    expect(await retry()).toEqual(first);
    expect(verify).not.toHaveBeenCalled();
    expect(await db.auditLog.count({ where: { businessId, resourceId: linkId, userId } })).toBe(1);
  });

  it('retains verified evidence on changed provider details, configuration changes and a concurrent new close', async () => {
    const id = await issue();
    const { gateway, verify, signature, receive, evidence, retry, list, linkId, configId } = await checkout(id);
    const other = await db.business.create({ data: { name: 'Lain',
      user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
    await close();
    signature.mockReturnValueOnce(false);
    await expect(receive()).rejects.toMatchObject({ status: 401 });
    expect(verify).not.toHaveBeenCalled();
    verify.mockResolvedValueOnce({ ...evidence, paidAmount: 201 });
    await expect(receive()).rejects.toMatchObject({ status: 400 });
    expect(await list()).toEqual([]);
    await receive();
    await close(null);
    const snapshot = await list();
    verify.mockClear();
    await expect(gateway.retryPending(other.id, other.userId, linkId)).rejects.toMatchObject({ status: 404 });
    expect(await gateway.listPending(other.id, other.userId)).toEqual([]);
    expect(verify).not.toHaveBeenCalled();
    await db.paymentGatewayConfig.update({ where: { id: configId }, data: { isSandbox: false } });
    await expect(retry()).rejects.toMatchObject({ status: 409 });
    expect(verify).not.toHaveBeenCalled();
    await db.paymentGatewayConfig.update({ where: { id: configId }, data: { isSandbox: true } });
    verify.mockResolvedValueOnce(null);
    await expect(retry()).rejects.toMatchObject({ status: 503 });
    for (const changed of [{ externalId: 'other' }, { paidAmount: 201 }, { currency: 'USD' },
      { paidAt: new Date(february) }, { paidAt: undefined }, { status: 'pending' as const }]) {
      verify.mockResolvedValueOnce({ ...evidence, ...changed });
      await expect(retry()).rejects.toMatchObject({ status: 409 });
    }
    expect(await list()).toEqual(snapshot);
    verify.mockImplementationOnce(async () => { await close(); return evidence; });
    await expect(retry()).rejects.toMatchObject(locked);
    expect(await db.payment.count({ where: { invoiceId: id } })).toBe(0);
    expect(await list()).toMatchObject([{ linkId, lockedMonth: '2020-01' }]);
  });

  it('keeps a paid draft locked until both the issue and the payment months are open', async () => {
    const { id } = await draft();
    const { receive, list, retry } = await checkout(id, 200, february);
    await close('2020-02');
    await receive();
    await close();
    expect(await list()).toMatchObject([{ lockedMonth: '2020-01', canRetry: false }]);
    await expect(retry()).rejects.toMatchObject(locked);
    await expect(invoices.update(businessId, id, { issueDate: february })).rejects.toMatchObject({ status: 409 });
    expect(await db.invoiceCostSnapshot.count({ where: { invoiceId: id } })).toBe(0);
    await close(null);
    await retry();
    expect(await invoices.findOne(businessId, id)).toMatchObject({ status: 'paid', totalPaid: 200 });
    expect(await db.invoiceCostSnapshot.count({ where: { invoiceId: id } })).toBe(1);
  });

  it('requires owner access over HTTP and records a late partial payment once on its original date', async () => {
    const id = await issue();
    await issue();
    const statements = new CustomerStatementsService(db);
    const shared = await statements.publish(businessId, customerId, userId);
    const statement = () => statements.publicStatement(shared.publicId);
    const { gateway, evidence, linkId, verify, configId } = await checkout(id, 75);
    const oldLink = await db.paymentLink.create({ data: { invoiceId: id, configId, externalId: randomUUID(),
      amount: 200, expiresAt: new Date(0), paymentUrl: 'https://example.test/expired' } });
    const module = await Test.createTestingModule({
      controllers: [PaymentGatewayController, WebhookController],
      providers: [JwtStrategy, { provide: PrismaService, useValue: db }, { provide: PaymentGatewayService, useValue: gateway }],
    }).compile();
    const app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    try {
      const base = await app.getUrl();
      const jwt = new JwtService({ secret: getJwtSecret() });
      const session = (sub: string, membershipId?: string) =>
        jwt.sign({ sub, membershipId, businessId, sessionVersion: 0, type: 'access' });
      const owner = session(userId);
      const pending = base + '/payment-gateway/pending';
      const post = (token: string) => fetch(pending + '/' + linkId + '/retry', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token },
      });
      await close();
      const callback = await fetch(base + '/webhooks/midtrans', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: evidence.externalId, gross_amount: '75.00' }),
      });
      expect(callback.status).toBe(200);
      expect(await callback.json()).toMatchObject({ success: true, pendingPosting: true });
      expect((await statement()).groups).toMatchObject([{ remaining: 200, invoices: [
        { pendingPosting: true, remaining: 200 }, { remaining: 200 },
      ] }]);
      const debts = new ReceivablesService(db);
      const reports = new ReportsService(db, debts);
      const checkTotals = async (amount: number, count: number) => {
        expect(await debts.getSummary(businessId)).toMatchObject({ totalOutstanding: amount, totalOverdue: amount,
          overdueCount: count, invoiceCount: count, topDebtors: [{ remainingAmount: amount, invoiceCount: count }] });
        const groups = await debts.getAging(businessId, 'IDR', true);
        expect(groups.groups!.flatMap(g => g.invoices)).toHaveLength(count);
        expect((await reports.getDashboard(businessId))).toMatchObject({ revenue: { outstanding: amount }, invoices: { overdue: count } });
        expect((await reports.getChartData(businessId)).topDebtors).toMatchObject([{ total: amount }]);
      };
      await checkTotals(200, 1);
      expect(await gateway.getPaymentLinkById(oldLink.id)).toMatchObject({
        status: 'EXPIRED', paymentUrl: null, invoice: { pendingPosting: true },
      });
      expect((await debts.getSummary(businessId)).pendingPosting).toEqual({ invoiceCount: 1, amount: 75 });
      expect(await debts.getOpenInvoices(businessId, 'IDR', 0)).not.toContainEqual(expect.objectContaining({ id }));
      expect((await reports.getRecentInvoices(businessId)).find(i => i.id === id)).toMatchObject({ pendingPosting: true });
      expect((await fetch(pending)).status).toBe(401);
      for (const role of ['admin', 'staff'] as const) {
        const member = await db.businessMember.create({ data: { business: { connect: { id: businessId } }, role,
          acceptedAt: new Date(), user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
        const token = session(member.userId, member.id);
        expect((await fetch(pending, { headers: { Authorization: 'Bearer ' + token } })).status).toBe(403);
        expect((await post(token)).status).toBe(403);
      }
      const response = await fetch(pending, { headers: { Authorization: 'Bearer ' + owner } });
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.json()).toMatchObject({ data: [{ invoiceId: id, linkId, amount: 75, canRetry: false }] });
      expect((await post(owner)).status).toBe(409);
      expect(verify).toHaveBeenCalledTimes(1);
      await close(null);
      expect(await (await post(owner)).json()).toMatchObject({ data: { status: 'PAID', linkId, pendingPosting: false } });
      expect((await post(owner)).status).toBe(200);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(await payments.getSummary(businessId, id)).toMatchObject({ totalPaid: 75, remaining: 125, paymentCount: 1 });
      await checkTotals(325, 2);
      expect((await gateway.getPaymentLinkById(oldLink.id)).invoice).not.toHaveProperty('pendingPosting');
      expect((await debts.getSummary(businessId)).pendingPosting).toBeUndefined();
      expect((await reports.getRecentInvoices(businessId)).find(i => i.id === id)).not.toHaveProperty('pendingPosting');
      expect((await statement()).groups).toMatchObject([{ remaining: 325, invoices: [
        { totalPaid: 75, remaining: 125 }, { remaining: 200 },
      ] }]);
      expect(await invoices.findOne(businessId, id)).toMatchObject({ status: 'partial' });
      expect(await db.payment.findUniqueOrThrow({ where: { gatewayLinkId: linkId } }))
        .toMatchObject({ date: new Date(january), receiptRemainingAfter: 125n });
    } finally { await app.close(); }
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
