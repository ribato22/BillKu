import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { RecurringService } from '../recurring/recurring.service';
import { AuditService } from '../audit/audit.service';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';
import { QuotationsService } from './quotations.service';
import { QuotationsController } from './quotations.controller';
import { readPublicQuotation, decidePublicQuotation, recordQuotationOpen } from './quotation-approval';
import { readInvoiceMargin } from '../invoices/invoice-margin';
import { PaymentsService } from '../payments/payments.service';
import { CreditNotesService } from '../credit-notes/credit-notes.service';
import { PdfService } from '../pdf/pdf.service';
import { ValidationPipe } from '@nestjs/common';
import { CreateQuotationDto, CreateQuotationRevisionDto, UpdateQuotationDto } from './dto';

jest.mock('../whatsapp/whatsapp.service', () => ({ WhatsAppService: class {} }));

describe('invoice issuance', () => {
  let db: PrismaService, numbering: InvoiceNumberingService, invoices: InvoicesService, quotes: QuotationsService;
  let dir: string, businessId: string, customerId: string;
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-numbering-'));
    const datasourceUrl = 'file:' + join(dir, 'data.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    for (const [code, minorUnit] of [['IDR', 0], ['USD', 2]] as const) {
      await db.currency.create({ data: { code, minorUnit, name: code, symbol: code, symbolPosition: 'prefix' } });
    }
    numbering = new InvoiceNumberingService(db);
    invoices = new InvoicesService(db, numbering);
    quotes = new QuotationsService(db, null!, null!, null!, invoices, new AuditService(db));
  }, 30000);
  beforeEach(async () => {
    const business = await db.business.create({ data: {
      name: 'Toko Ibu', user: { create: { email: crypto.randomUUID() + '@example.test', passwordHash: 'fixture' } },
    } });
    businessId = business.id;
    customerId = (await db.customer.create({ data: { businessId, name: 'Customer' } })).id;
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const item = { description: 'Invoice line', qty: 1.5, unitPrice: 2500 };
  const manual = (issueDate: string) => invoices.create(businessId, {
    customerId, issueDate, dueDate: issueDate, currencyCode: 'USD', items: [item],
  });
  const quote = () => quotes.create(businessId, {
    customerId, issueDate: '2025-12-03', validUntil: '2099-12-25', currencyCode: 'USD', items: [item],
  });

  const offerRequest = () => ({
    clientRequestId: crypto.randomUUID(), customerId, issueDate: '2026-12-01', validUntil: '2099-12-31',
    currencyCode: 'USD', items: [item], discountType: 'percent' as const, discountValue: 10, taxEnabled: true, taxRateBps: 1000,
  });

  it('replays a lost quotation response once across concurrent requests, then returns the latest version', async () => {
    const api = new QuotationsController(quotes, new AuditService(db), null!, null!);
    const userId = (await db.business.findUniqueOrThrow({ where: { id: businessId } })).userId;
    const user = { businessId, userId, email: 'test@example.test' };
    const body = offerRequest();
    const same = { ...body, clientRequestId: body.clientRequestId.toUpperCase(), issueDate: '2026-12-01T00:00:00Z' };
    const [first, replay] = await Promise.all([api.create(user, body), api.create(user, same)]);
    expect(replay.data.id).toEqual(first.data.id);
    expect(first.data.quotationNumber).toMatch(/-0001$/);
    expect(JSON.stringify(replay.data)).not.toContain(body.clientRequestId);
    expect(await db.auditLog.count({ where: { businessId, action: 'create', resource: 'quotation' } })).toBe(1);
    await quotes.update(businessId, first.data.id, { notes: 'Updated after saving' });
    expect((await api.create(user, body)).data).toMatchObject({ id: first.data.id, notes: 'Updated after saving' });
    for (const change of [{ taxRateBps: 900 }, { discountValue: 11 }, { notes: 'Other terms' }, { currencyCode: 'IDR' },
      { validUntil: '2099-11-30' }, { items: [{ ...item, qty: 2 }] }]) {
      await expect(api.create(user, { ...body, ...change })).rejects.toMatchObject({ status: 409 });
    }
    expect((await api.create(user, offerRequest())).data.quotationNumber).toMatch(/-0002$/);
    await quotes.remove(businessId, first.data.id);
    await expect(api.create(user, body)).rejects.toMatchObject({ status: 409 });
    expect(await db.quotation.count({ where: { businessId } })).toBe(1);
  });

  it('rolls back the quotation and request when its audit cannot be committed', async () => {
    const api = new QuotationsController(quotes, new AuditService(db), null!, null!);
    const body = offerRequest();
    await expect(api.create({ businessId, userId: 'missing', email: 'test@example.test' }, body)).rejects.toMatchObject({ code: 'P2003' });
    expect(await db.quotation.count({ where: { businessId } })).toBe(0);
    expect((await quotes.create(businessId, body)).quotationNumber).toMatch(/-0001$/);
  });

  it('reports only this business’s quotation for an attempt and never recreates a deleted one', async () => {
    const api = new QuotationsController(quotes, new AuditService(db), null!, null!);
    const body = offerRequest();
    const business = await db.business.create({ data: {
      name: 'Studio', user: { create: { email: crypto.randomUUID() + '@example.test', passwordHash: 'fixture' } },
    } });
    const otherBuyer = await db.customer.create({ data: { businessId: business.id, name: 'Other' } });
    const check = (tenant: string) => api.creationAttempt({ businessId: tenant, userId: 'viewer', email: 'test@example.test' }, body.clientRequestId);
    const first = await quotes.create(businessId, body);
    expect(await check(businessId)).toEqual({ data: { state: 'recorded', id: first.id } });
    expect(await check(business.id)).toEqual({ data: { state: 'missing' } });
    const other = await quotes.create(business.id, { ...body, customerId: otherBuyer.id });
    await quotes.remove(businessId, first.id);
    expect(await check(businessId)).toEqual({ data: { state: 'removed' } });
    expect(await check(business.id)).toEqual({ data: { state: 'recorded', id: other.id } });
    expect(await db.quotation.count({ where: { businessId } })).toBe(0);
  });

  it('allows only valid optional client references for new quotations and requires the separate revision key', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
    const { clientRequestId, ...legacy } = offerRequest();
    const create = (body: object) => pipe.transform(body, { type: 'body', metatype: CreateQuotationDto });
    const revise = (body: object) => pipe.transform(body, { type: 'body', metatype: CreateQuotationRevisionDto });
    await expect(create({ ...legacy, clientRequestId })).resolves.toMatchObject({ clientRequestId });
    for (const invalid of [null, '', 'broken']) {
      await expect(create({ ...legacy, clientRequestId: invalid })).rejects.toMatchObject({ status: 400 });
    }
    await expect(revise(legacy)).rejects.toMatchObject({ status: 400 });
    await expect(revise({ ...legacy, requestId: clientRequestId, clientRequestId })).rejects.toMatchObject({ status: 400 });
    await expect(revise({ ...legacy, requestId: clientRequestId })).resolves.toMatchObject({ requestId: clientRequestId });
    const request = await create(legacy);
    const one = await quotes.create(businessId, request);
    expect((await quotes.create(businessId, request)).id).not.toEqual(one.id);
  });

  it('locks the rounded discount and tax into shared quotation PDFs and the resulting invoice', async () => {
    const terms = {
      customerId, issueDate: '2026-12-01', validUntil: '2099-12-31', currencyCode: 'USD', items: [item],
      discountType: 'percent' as const, discountValue: 15, taxEnabled: true, taxRateBps: 1000,
    };
    const totals = { subtotal: 3750, discountAmount: 563, taxAmount: 319, total: 3506 };
    const offer = await quotes.create(businessId, terms);
    expect(offer).toMatchObject(totals);
    expect(await quotes.findAll(businessId)).toMatchObject([totals]);
    const exported = await quotes.findOneForExport(businessId, offer.id);
    const link = await quotes.publish(businessId, offer.id, 0);
    const approved = await decidePublicQuotation(db, link.publicId, 'accepted');
    expect(approved).toMatchObject({ subtotal: '3750', discountAmount: '563', taxRateBps: 1000, taxAmount: '319', total: '3506' });
    const pdf = new PdfService();
    const print = jest.spyOn(pdf, 'generatePdf').mockImplementation(async body => Buffer.from(body));
    const service = new QuotationsService(db, pdf, null!, null!, invoices, new AuditService(db));
    await service.publicPdf(link.publicId);
    for (const html of [quotes.getQuotationHtml(exported), print.mock.calls[0][0]]) {
      expect(html).toMatch(/Subtotal.*37,50/);
      expect(html).toMatch(/Diskon.*5,63/);
      expect(html).toMatch(/Pajak.*10%.*3,19/);
      expect(html).toMatch(/Total.*35,06/);
    }
    const template = { getDefault: async () => ({ htmlBody: '{{subtotal}} - {{discount}} + {{taxAmount}} = {{grandTotal}}' }) };
    const controller = new QuotationsController(service, null!, template as any, pdf);
    const send = jest.fn();
    await controller.downloadPdf({ businessId } as any, offer.id, undefined, { set: jest.fn(), send } as any);
    expect(send.mock.calls[0][0].toString()).toContain('37,50 - 5,63 + 3,19 = 35,06');
    await db.business.update({ where: { id: businessId }, data: { defaultTaxEnabled: true, defaultTaxRateBps: 2000 } });
    const changed = { discountValue: 5, expectedVersion: 0 };
    await expect(quotes.update(businessId, offer.id, changed)).rejects.toMatchObject({ status: 409 });
    const invoice = await quotes.convertToInvoice(businessId, offer.id);
    expect(invoice).toMatchObject({ ...totals, taxEnabled: true, taxRateBps: 1000, discountType: 'percent', discountValue: 15 });
    expect(await readPublicQuotation(db, link.publicId)).toMatchObject({ total: '3506' });
  });

  it('validates edits against the stored subtotal and retains the shared terms through revisions', async () => {
    const original = await quote();
    const update = { discountType: 'amount' as const, discountValue: 250, taxEnabled: true, taxRateBps: 1000, expectedVersion: 0 };
    expect(await quotes.update(businessId, original.id, update)).toMatchObject({
      subtotal: 3750, discountAmount: 250, taxAmount: 350, total: 3850, contentVersion: 1,
    });
    const { publicId } = await quotes.publish(businessId, original.id, 1);
    await expect(quotes.update(businessId, original.id, { items: [{ ...item, unitPrice: 10 }] })).rejects.toMatchObject({ status: 400 });
    await decidePublicQuotation(db, publicId, 'accepted');
    const revision = { sourceId: original.id, requestId: crypto.randomUUID() };
    const terms = { customerId, issueDate: '2026-12-01', validUntil: '2099-12-31', currencyCode: 'USD', items: [item] };
    const revised = await quotes.create(businessId, terms, revision);
    expect(revised).toMatchObject({ discountValue: 250, taxRateBps: 1000, total: 3850 });
    const modified = { ...terms, discountValue: 0 };
    await expect(quotes.create(businessId, modified, revision)).rejects.toMatchObject({ status: 409 });
    const reset = { discountValue: 0, taxEnabled: false, expectedVersion: 0 };
    expect(await quotes.update(businessId, revised.id, reset)).toMatchObject({ discountAmount: 0, taxAmount: 0, total: 3750 });
    expect(await readPublicQuotation(db, publicId)).toMatchObject({ state: 'archived', discountAmount: '250', total: '3850' });
    const invalid = { ...terms, discountType: 'percent' as const, discountValue: 101, items: [{ ...item, unitPrice: 1 }] };
    await expect(quotes.create(businessId, invalid)).rejects.toMatchObject({ status: 400 });
  });

  it('validates quotation pricing fields in HTTP requests and keeps an explicit false flag', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
    for (const metatype of [CreateQuotationDto, UpdateQuotationDto]) {
      const terms = { customerId, issueDate: '2026-12-01', validUntil: '2099-12-31', items: [item], taxEnabled: 'false', taxRateBps: 1000,
        discountType: 'percent', discountValue: 10 };
      const validate = (fields: object) => pipe.transform({ ...terms, ...fields }, { type: 'body', metatype });
      expect(await validate({})).toMatchObject({ taxEnabled: false, taxRateBps: 1000, discountType: 'percent', discountValue: 10 });
      for (const bad of [{ taxRateBps: 10001 }, { discountValue: -1 }, { discountType: 'unknown' }, { taxEnabled: 'not-a-boolean' }]) {
        await expect(validate(bad)).rejects.toMatchObject({ status: 400 });
      }
    }
  });

  it('prints the offer in the shared document layout and preserves placeholders in owner templates', async () => {
    const offer = await quotes.create(businessId, {
      customerId, issueDate: '2026-12-01', validUntil: '2026-12-31', currencyCode: 'USD',
      items: [{ description: 'Print <A5>', unitPrice: 1250, qty: 2.5 }], notes: 'A & B\nTanda tangan',
    });
    const exported = await quotes.findOneForExport(businessId, offer.id);
    const html = quotes.getQuotationHtml(exported);
    expect(html).toContain('<h1>Penawaran</h1>');
    expect(html).toContain('Print &lt;A5&gt;');
    expect(html).toContain('A &amp; B\nTanda tangan');
    expect(html).toMatch(/Berlaku sampai[\s\S]*31 Desember 2026/);
    expect(html).toContain('USD31,25');
    expect(html).not.toMatch(/Sisa tagihan|Jatuh tempo|Lunas/);

    const pdf = new PdfService();
    jest.spyOn(pdf, 'generatePdf').mockImplementation(async body => Buffer.from(body));
    const template = '<div class="invoice">{{businessLogo}}<h2>INVOICE</h2><p>{{invoiceNumber}} / Jatuh Tempo {{dueDate}}</p>' +
      '<p>{{notes}}</p>{{#items}}<b>{{description}} {{currencySymbol}} {{total}}</b>{{/items}}</div>';
    const templates = { getDefault: jest.fn().mockResolvedValue({ htmlBody: template }) };
    const controller = new QuotationsController(quotes, null!, templates as any, pdf);
    const send = jest.fn();
    await controller.downloadPdf({ businessId } as any, offer.id, undefined, { set: jest.fn(), send } as any);
    const custom = send.mock.calls[0][0].toString();
    expect(custom).toContain('<div class="invoice"><h2>PENAWARAN</h2>');
    expect(custom).toContain(exported.quotationNumber);
    expect(custom).toContain('Berlaku Sampai 31 Desember 2026');
    expect(custom).toContain('<b>Print &lt;A5&gt; USD31,25</b>');
    expect(custom).toContain('A &amp; B');
    expect(custom).not.toContain('{{');
  });

  it.each(['sent', 'accepted'] as const)('preserves the amount of a legacy %s quotation in exports and conversion', async status => {
    const date = new Date('2026-01-01');
    const offer = await db.quotation.create({ data: {
      businessId, customerId, quotationNumber: 'QUO-LEGACY', status, issueDate: date, validUntil: date, currencyCode: 'IDR',
      items: { create: [{ description: 'Fabric', qty: 1.15, unitPrice: 50 }] },
    } });
    expect((await quotes.findOne(businessId, offer.id)).items[0].total).toBe(57);
    const exported = await quotes.findOneForExport(businessId, offer.id);
    expect(exported.total).toBe(57n);
    expect(quotes.getQuotationHtml(exported)).toContain('IDR57');
    const converted = await quotes.convertToInvoice(businessId, offer.id);
    expect(converted).toMatchObject({ subtotal: 57, total: 57, items: [{ total: 57 }] });
    expect((await quotes.findOne(businessId, offer.id)).convertedWithApproval).toBe(status === 'accepted');
    expect((await quotes.convertToInvoice(businessId, offer.id)).id).toBe(converted.id);
  });

  it('rounds each new or replaced quotation line before totaling, exporting and converting it', async () => {
    const data = { customerId, issueDate: '2026-12-07', validUntil: '2026-12-13T17:00:00Z', currencyCode: 'IDR' };
    const line = { description: 'Fabric', qty: 1.15, unitPrice: 50 };
    const offer = await quotes.create(businessId, { ...data, items: [line] });
    expect(offer.items[0].total).toBe(58);
    const updated = await quotes.update(businessId, offer.id, { items: [line, line] });
    expect(updated.items).toMatchObject([{ total: 58 }, { total: 58 }]);
    const exported = await quotes.findOneForExport(businessId, offer.id);
    expect(exported.total).toBe(116n);
    const html = quotes.getQuotationHtml(exported);
    expect(html.match(/IDR58</g)).toHaveLength(2);
    expect(html).toContain('IDR116<');
    await db.customer.update({ where: { id: customerId }, data: { email: 'buyer@example.test', phone: '0000' } });
    const pdf = {
      generatePdf: jest.fn().mockResolvedValue(Buffer.from('pdf')),
      generateInvoicePdf: jest.fn().mockResolvedValue(Buffer.from('pdf')),
    };
    const email = { billingConfig: jest.fn().mockReturnValue({}), send: jest.fn().mockResolvedValue({ success: true }) };
    const whatsapp = { sendDocument: jest.fn().mockResolvedValue({ success: true }) };
    const delivery = new QuotationsService(db, pdf as any, email as any, whatsapp as any, invoices, new AuditService(db));
    const templates = { getDefault: jest.fn().mockResolvedValue({ htmlBody: '{{grandTotal}}' }) };
    const controller = new QuotationsController(delivery, null!, templates as any, pdf as any);
    await controller.downloadPdf({ businessId } as any, offer.id, undefined, { set: jest.fn(), send: jest.fn() } as any);
    const variables = pdf.generateInvoicePdf.mock.calls[0][1];
    expect(variables).toMatchObject({ subtotal: '116', grandTotal: '116' });
    expect(JSON.parse(variables.__items_json)).toMatchObject([{ total: 'IDR58' }, { total: 'IDR58' }]);
    expect(await delivery.sendViaBoth(businessId, offer.id)).toMatchObject({ email: { success: true }, whatsapp: { success: true } });
    expect(email.send.mock.calls[0][0].html).toContain('IDR116<');
    const caption: string = whatsapp.sendDocument.mock.calls[0][4];
    for (const body of [html, email.send.mock.calls[0][0].html, caption]) {
      expect(body).toContain('14 Desember 2026');
    }
    expect(caption.match(/= \*IDR58\*/g)).toHaveLength(2);
    expect(caption).toContain('Total: IDR116');
    await expect(quotes.update(businessId, offer.id, { items: [line, { ...line, qty: 1, unitPrice: Number.MAX_SAFE_INTEGER }] }))
      .rejects.toMatchObject({ status: 400 });
    const converted = await quotes.convertToInvoice(businessId, offer.id);
    expect(converted).toMatchObject({ subtotal: 116, total: 116, items: [{ total: 58 }, { total: 58 }] });
  });

  it('bills fractional recurring items in cents and carries the rounded balance into a customer receipt', async () => {
    const recurring = new RecurringService(db, invoices, new AuditService(db));
    const template = await recurring.create(businessId, {
      customerId, frequency: 'monthly', currencyCode: 'USD', nextDueDate: '2026-12-07',
      items: [{ description: 'Fabric', qty: 1.15, unitPrice: 50 }, { description: 'Thread', qty: 1.15, unitPrice: 50 }],
    });
    const invoice = await recurring.generateInvoice(template.id, businessId);
    expect(invoice).toMatchObject({ currencyMinorUnit: 2, subtotal: 116, total: 116 });
    const payments = new PaymentsService(db);
    await payments.create(businessId, invoice.id, { date: '2026-12-07', amount: 50, method: 'cash' });
    const guest = await invoices.findByPublicId(invoice.publicId);
    expect(guest).toMatchObject({ currencyCode: 'USD', status: 'partial', total: 116, remaining: 66, items: [{ total: 58 }, { total: 58 }] });
    expect(await payments.findPublicReceipt(guest.receipts[0].publicId)).toMatchObject({ invoiceTotal: 116, amount: 50, remainingAfter: 66, currentRemaining: 66 });
  });

  it('freezes product costs when issued, rounds each line, and uses discounted sales before tax and payments', async () => {
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const product = await db.product.create({ data: {
      businessId, name: 'Consultation', price: 2000, unitCost: 800, unitCostCurrencyCode: 'USD',
    } });
    const invoice = await invoices.create(businessId, {
      customerId, currencyCode: 'USD', issueDate: '2026-12-04', dueDate: '2026-12-04',
      items: [{ ...item, productId: product.id, qty: 1.5, unitPrice: 2000 }],
      discountType: 'amount', discountValue: 300, taxEnabled: true, taxRateBps: 1000,
    });
    const read = () => readInvoiceMargin(db, invoice.id, businessId, userId);
    expect(await read()).toMatchObject({ status: 'draft', totalCost: null });
    await db.product.update({ where: { id: product.id }, data: { unitCost: 1001 } });
    await invoices.updateStatus(businessId, invoice.id, 'sent');
    expect(await read()).toEqual({
      status: 'complete', netSales: 2700, totalCost: 1502, grossProfit: 1198, marginPercent: 44.37,
      itemCount: 1, missingCostCount: 0, currencyCode: 'USD', currencyMinorUnit: 2,
    });
    await db.product.update({ where: { id: product.id }, data: { unitCost: 9999 } });
    await new PaymentsService(db).create(businessId, invoice.id, { amount: 100, date: '2026-12-04', method: 'cash' });
    expect(await read()).toMatchObject({ totalCost: 1502, grossProfit: 1198, marginPercent: 44.37 });
    expect((await invoices.findOne(businessId, invoice.id)).items[0].product).not.toHaveProperty('unitCost');
    const guest = await invoices.findByPublicId(invoice.publicId);
    expect(guest).toMatchObject({ total: 2970, remaining: 2870 });
    expect(guest).not.toHaveProperty('costSnapshot');
    expect(guest.items[0]).not.toHaveProperty('issuedCost');
    await expect(readInvoiceMargin(db, invoice.id, businessId, 'other-user')).rejects.toMatchObject({ status: 404 });
    await expect(readInvoiceMargin(db, invoice.id, 'other-business', userId)).rejects.toMatchObject({ status: 404 });
  });

  it('distinguishes historical, incomplete and zero costs; issuing implicitly from a payment or credit captures costs', async () => {
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const product = await db.product.create({ data: { businessId, name: 'Gift', price: 50, unitCost: 0, unitCostCurrencyCode: 'USD' } });
    const make = (items: { description: string; productId?: string; qty: number; unitPrice: number }[]) =>
      invoices.create(businessId, { customerId, issueDate: '2026-12-04', dueDate: '2026-12-04', currencyCode: 'USD', items });
    const read = (id: string) => readInvoiceMargin(db, id, businessId, userId);
    const line = { productId: product.id, description: 'Gift', qty: 1, unitPrice: 50 };
    const free = await make([{ ...line, unitPrice: 0 }]);
    await invoices.updateStatus(businessId, free.id, 'paid');
    expect(await read(free.id)).toMatchObject({ status: 'complete', totalCost: 0, grossProfit: 0, marginPercent: null });
    const settled = await make([line]);
    await new PaymentsService(db).create(businessId, settled.id, { amount: 10, date: '2026-12-04', method: 'cash' });
    expect(await read(settled.id)).toMatchObject({ status: 'complete', grossProfit: 50, marginPercent: 100 });
    const credited = await make([line]);
    const credits = new CreditNotesService(db);
    const note = await credits.create(businessId, { customerId, invoiceId: credited.id, issueDate: '2026-12-04',
      items: [{ description: 'Credit', qty: 1, unitPrice: 10 }] });
    await credits.applyToInvoice(businessId, note.id, credited.id);
    expect(await read(credited.id)).toMatchObject({
      status: 'complete', manualCreditAmount: 10, netSales: 40, totalCost: 0, grossProfit: 40, marginPercent: 100,
    });
    await db.product.update({ where: { id: product.id }, data: { unitCostCurrencyCode: 'IDR' } });
    const mixed = await make([line, item]);
    await invoices.updateStatus(businessId, mixed.id, 'sent');
    await db.product.update({ where: { id: product.id }, data: { unitCostCurrencyCode: 'USD' } });
    expect(await read(mixed.id)).toMatchObject({ status: 'incomplete', totalCost: null, grossProfit: null, missingCostCount: 2 });
    const historical = await make([line]);
    await db.invoice.update({ where: { id: historical.id }, data: { status: 'sent' } });
    await new PaymentsService(db).create(businessId, historical.id, { amount: 10, date: '2026-12-04', method: 'cash' });
    expect(await read(historical.id)).toMatchObject({ status: 'historical', grossProfit: null });
    await db.invoice.update({ where: { id: historical.id }, data: { subtotal: 9007199254740993n } });
    expect(await read(historical.id)).toMatchObject({ status: 'historical', netSales: null });
    await db.product.update({ where: { id: product.id }, data: { unitCost: 90 } });
    const loss = await make([line]);
    await invoices.updateStatus(businessId, loss.id, 'sent');
    expect(await read(loss.id)).toMatchObject({ status: 'complete', grossProfit: -40, marginPercent: -80 });
    await db.product.update({ where: { id: product.id }, data: { unitCost: BigInt(Number.MAX_SAFE_INTEGER) } });
    const outOfRange = await make([{ ...line, qty: 2 }]);
    await invoices.updateStatus(businessId, outOfRange.id, 'sent');
    expect(await read(outOfRange.id)).toMatchObject({ status: 'out_of_range', totalCost: null, grossProfit: null });
    await db.product.update({ where: { id: product.id }, data: { unitCost: 8500000000000001n } });
    const fractional = await make([{ ...line, qty: 0.999999999999999 }]);
    await invoices.updateStatus(businessId, fractional.id, 'sent');
    expect(await read(fractional.id)).toMatchObject({ totalCost: 8499999999999992 });
  });

  it('converts once under simultaneous requests and uses the normal numbering rule and currency', async () => {
    await numbering.upsertRule(businessId, 'B-{YYYY}-{SEQ:3}', 'yearly');
    const offer = await quote();
    const [a, b] = await Promise.all([quotes.convertToInvoice(businessId, offer.id), quotes.convertToInvoice(businessId, offer.id)]);
    expect(a).toEqual(b);
    const date = new Date(a.issueDate).toISOString().slice(0, 10);
    expect(a).toMatchObject({ invoiceNumber: 'B-' + date.slice(0, 4) + '-001', currencyCode: 'USD', currencyMinorUnit: 2 });
    expect(Number(a.total)).toBe(3750);
    expect((await manual(date)).invoiceNumber).toBe('B-' + date.slice(0, 4) + '-002');
    expect(await db.invoice.count({ where: { businessId } })).toBe(2);
    await expect(quotes.update(businessId, offer.id, { status: 'draft' })).rejects.toThrow();
  });

  it('keeps accepted legacy terms and bills only the newly approved revision', async () => {
    const legacy = await db.quotation.create({ data: {
      businessId, customerId, quotationNumber: 'LEGACY-REVIEW', status: 'accepted', currencyCode: 'IDR',
      issueDate: new Date('2026-01-01'), validUntil: new Date('2026-02-01'), notes: 'Original',
      items: { create: [{ description: 'Jasa', unitPrice: 500000 }] },
    } });
    const userId = (await db.business.findUniqueOrThrow({ where: { id: businessId } })).userId;
    const terms = { customerId, issueDate: '2026-01-01', validUntil: '2099-02-10', currencyCode: 'IDR',
      notes: 'Revisi', items: [{ description: 'Jasa revisi', qty: 1, unitPrice: 550000 }] };
    const revision = { sourceId: legacy.id, requestId: crypto.randomUUID(), userId };
    for (const change of [{ items: terms.items }, { status: 'draft' }, { notes: 'Changed' }, { customerId }]) {
      await expect(quotes.update(businessId, legacy.id, change)).rejects.toMatchObject({ status: 409 });
    }
    await expect(quotes.remove(businessId, legacy.id)).rejects.toMatchObject({ status: 409 });
    await expect(quotes.create('other-business', terms, revision)).rejects.toMatchObject({ status: 404 });
    const [draft, retried] = await Promise.all([quotes.create(businessId, terms, revision), quotes.create(businessId, terms, revision)]);
    expect(draft).toMatchObject({ id: retried.id, status: 'draft', revisionOfId: legacy.id, acceptedAt: null });
    await expect(quotes.create(businessId, terms, { ...revision, requestId: crypto.randomUUID() })).rejects.toMatchObject({ status: 409 });
    await expect(quotes.create(businessId, { ...terms, items: [{ ...terms.items[0], unitPrice: 600000 }] }, revision)).rejects.toMatchObject({ status: 409 });
    expect(await db.auditLog.count({ where: { resourceId: draft.id, action: 'revise' } })).toBe(1);
    const original = await quotes.findOneForExport(businessId, legacy.id);
    expect(original).toMatchObject({ status: 'accepted', acceptedAt: null, total: 500000n, notes: 'Original' });
    for (const id of [draft.id, legacy.id]) {
      await expect(quotes.convertToInvoice(businessId, id)).rejects.toMatchObject({ status: 409 });
      await expect(quotes.remove(businessId, id)).rejects.toMatchObject({ status: 409 });
    }
    await expect(quotes.update(businessId, legacy.id, { status: 'accepted' })).rejects.toMatchObject({ status: 409 });
    await expect(quotes.update(businessId, draft.id, { status: 'accepted' })).rejects.toMatchObject({ status: 409 });
    await expect(quotes.update(businessId, draft.id, { expectedVersion: 0, items: terms.items, status: 'accepted' })).rejects.toMatchObject({ status: 409 });
    const edit = await quotes.update(businessId, draft.id, { expectedVersion: 0, notes: 'Jaminan 14 hari' });
    expect((await quotes.create(businessId, terms, revision)).notes).toBe('Jaminan 14 hari');
    await expect(quotes.update(businessId, draft.id, { expectedVersion: 0, status: 'accepted' })).rejects.toMatchObject({ status: 409 });
    const approve = () => quotes.update(businessId, draft.id, { status: 'accepted', expectedVersion: edit.contentVersion }, userId);
    const [approved, repeat] = await Promise.all([approve(), approve()]);
    expect(approved.acceptedAt).toBeInstanceOf(Date);
    expect(repeat.acceptedAt).toEqual(approved.acceptedAt);
    expect(await db.auditLog.count({ where: { resourceId: draft.id, action: 'update' } })).toBe(1);
    const [invoice, again] = await Promise.all([quotes.convertToInvoice(businessId, draft.id), quotes.convertToInvoice(businessId, draft.id)]);
    expect(invoice).toMatchObject({ id: again.id, customerId, notes: 'Jaminan 14 hari', currencyCode: 'IDR', total: 550000 });
    expect(await db.invoice.count({ where: { businessId } })).toBe(1);
    await expect(quotes.remove(businessId, draft.id)).rejects.toMatchObject({ status: 409 });
  });

  it('never approves edited terms from a stale staff screen during simultaneous requests', async () => {
    const offer = await quote();
    const results = await Promise.allSettled([
      quotes.update(businessId, offer.id, { expectedVersion: 0, status: 'accepted' }),
      quotes.update(businessId, offer.id, { expectedVersion: 0, items: [{ ...item, unitPrice: 4500 }] }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const latest = await quotes.findOneForExport(businessId, offer.id);
    if (latest.status === 'accepted') expect(latest.total).toBe(3750n);
    else expect(latest).toMatchObject({ status: 'draft', total: 6750n });
  });

  it('publishes one limited snapshot per version and preserves the old price after a draft edit', async () => {
    const draft = await quote();
    await expect(quotes.publish('another-business', draft.id, 0)).rejects.toMatchObject({ status: 404 });
    const [first, repeat] = await Promise.all([quotes.publish(businessId, draft.id, 0), quotes.publish(businessId, draft.id, 0)]);
    expect(repeat).toEqual(first);
    expect(first.publicId).toMatch(/^[\w-]{43}$/);
    const initial = await readPublicQuotation(db, first.publicId);
    expect(initial).toMatchObject({ state: 'open', decision: null, total: '3750', currencyCode: 'USD', currencyMinorUnit: 2 });
    expect(Object.keys(initial).sort()).toEqual(['businessName','currencyCode','currencyMinorUnit','customerName','decidedAt','decision',
      'issueDate','items','notes','quotationNumber','state','total','validUntil'].sort());
    expect(Object.keys(initial.items[0]).sort()).toEqual(['description', 'qty', 'total', 'unitPrice'].sort());
    expect((await quotes.findOne(businessId, draft.id)).status).toBe('draft');
    await expect(quotes.remove(businessId, draft.id)).rejects.toMatchObject({ status: 409 });
    const edited = await quotes.update(businessId, draft.id, { items: [{ ...item, unitPrice: 3000 }] });
    await expect(quotes.publish(businessId, draft.id, 0)).rejects.toMatchObject({ status: 409 });
    const second = await quotes.publish(businessId, draft.id, edited.contentVersion);
    expect(second.publicId).not.toEqual(first.publicId);
    expect(await readPublicQuotation(db, first.publicId)).toMatchObject({ state: 'archived', total: '3750' });
    await expect(decidePublicQuotation(db, first.publicId, 'accepted')).rejects.toMatchObject({ status: 409 });
    const [accepted, retry] = await Promise.all([decidePublicQuotation(db, second.publicId, 'accepted'), decidePublicQuotation(db, second.publicId, 'accepted')]);
    expect(retry).toEqual(accepted);
    expect(accepted).toMatchObject({ total: '4500', decision: 'accepted', state: 'accepted', decidedAt: expect.any(Date) });
    expect((await quotes.findOne(businessId, draft.id)).approvalLinks[0]).toMatchObject({ decisionSource: 'customer_link', decidedAt: accepted.decidedAt });
    await expect(decidePublicQuotation(db, second.publicId, 'rejected')).rejects.toMatchObject({ status: 409 });
    await quotes.create(businessId, { customerId, issueDate: '2026-12-07', validUntil: '2099-10-10', items: [item] },
      { sourceId: draft.id, requestId: crypto.randomUUID() });
    expect(await readPublicQuotation(db, second.publicId)).toMatchObject({ state: 'archived', decision: 'accepted', decidedAt: accepted.decidedAt });
    const staff = await quote();
    const staffLink = await quotes.publish(businessId, staff.id, 0);
    await quotes.update(businessId, staff.id, { status: 'accepted', expectedVersion: 0 });
    expect((await quotes.findOne(businessId, staff.id)).approvalLinks[0]).toMatchObject({ decisionSource: 'staff', decidedAt: expect.any(Date) });
    expect(await readPublicQuotation(db, staffLink.publicId)).toMatchObject({ state: 'accepted' });
    await expect(readPublicQuotation(db, 'missing')).rejects.toMatchObject({ status: 404 });
  });

  it('revokes every public operation and guards replacement links against stale owner screens', async () => {
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const { id } = await quote();
    const { publicId } = await quotes.publish(businessId, id, 0);
    const list = () => quotes.listLinks(businessId, id);
    const manage = (action: 'revoke' | 'regenerate', expectedGeneration: number, tenant = businessId) =>
      quotes.manageLink(tenant, id, userId, { expectedVersion: 0, expectedGeneration }, action);
    await expect(quotes.listLinks('other', id)).rejects.toMatchObject({ status: 404 });
    await expect(manage('revoke', 1, 'other')).rejects.toMatchObject({ status: 404 });
    await readPublicQuotation(db, publicId);
    expect(await list()).toMatchObject([{ state: 'open', generation: 1, firstOpenedAt: null, lastOpenedAt: null }]);
    const first = new Date('2026-12-14T01:00:00Z');
    const last = new Date('2026-12-14T02:00:00Z');
    await recordQuotationOpen(db, publicId, last);
    await recordQuotationOpen(db, publicId, first);
    await manage('revoke', 1);
    await manage('revoke', 1);
    expect(await list()).toMatchObject([{ state: 'revoked', generation: 2, firstOpenedAt: first, lastOpenedAt: last }]);
    await expect(readPublicQuotation(db, publicId)).rejects.toMatchObject({ status: 404 });
    await expect(recordQuotationOpen(db, publicId)).rejects.toMatchObject({ status: 404 });
    await expect(decidePublicQuotation(db, publicId, 'accepted')).rejects.toMatchObject({ status: 404 });
    await expect(quotes.publish(businessId, id, 0)).rejects.toMatchObject({ status: 409 });
    await expect(manage('regenerate', 1)).rejects.toMatchObject({ status: 409 });
    await manage('regenerate', 2);
    const replacement = await quotes.publish(businessId, id, 0);
    expect(replacement.publicId).not.toBe(publicId);
    await expect(manage('revoke', 1)).rejects.toMatchObject({ status: 409 });
    expect(await list()).toMatchObject([{ state: 'open', generation: 3, firstOpenedAt: null, lastOpenedAt: null }]);
    const accepted = await decidePublicQuotation(db, replacement.publicId, 'accepted');
    await manage('regenerate', 3);
    const current = await quotes.publish(businessId, id, 0);
    await expect(readPublicQuotation(db, replacement.publicId)).rejects.toMatchObject({ status: 404 });
    expect(await readPublicQuotation(db, current.publicId)).toMatchObject({ state: 'accepted', decidedAt: accepted.decidedAt });
    await expect(decidePublicQuotation(db, current.publicId, 'rejected')).rejects.toMatchObject({ status: 409 });
    const audit = await db.auditLog.findMany({ where: { businessId, resourceId: id, action: { in: ['revoke', 'regenerate'] } } });
    expect(audit).toHaveLength(3);
    for (const secret of [publicId, replacement.publicId, current.publicId]) {
      expect(JSON.stringify([await list(), audit])).not.toContain(secret);
    }
  });

  it('blocks publication for an archived customer until the customer is restored', async () => {
    const { id } = await quote();
    await db.customer.update({ where: { id: customerId }, data: { deletedAt: new Date() } });
    await expect(quotes.publish(businessId, id, 0)).rejects.toMatchObject({ status: 409 });
    expect(await quotes.listLinks(businessId, id)).toEqual([]);
    await db.customer.update({ where: { id: customerId }, data: { deletedAt: null } });
    await expect(quotes.publish(businessId, id, 0)).resolves.toMatchObject({ publicId: expect.any(String) });
  });

  it('keeps retained links readable and revocable but blocks regeneration while the customer is archived', async () => {
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const { id } = await quote();
    const { publicId } = await quotes.publish(businessId, id, 0);
    const manage = (action: 'revoke' | 'regenerate', expectedGeneration: number) =>
      quotes.manageLink(businessId, id, userId, { expectedVersion: 0, expectedGeneration }, action);
    await db.customer.update({ where: { id: customerId }, data: { deletedAt: new Date() } });
    await expect(manage('regenerate', 1)).rejects.toMatchObject({ status: 409 });
    expect(await readPublicQuotation(db, publicId)).toMatchObject({ state: 'open' });
    await manage('revoke', 1);
    await expect(manage('regenerate', 2)).rejects.toMatchObject({ status: 409 });
    await db.customer.update({ where: { id: customerId }, data: { deletedAt: null } });
    expect(await quotes.listLinks(businessId, id)).toMatchObject([{ state: 'revoked', generation: 2 }]);
    await expect(readPublicQuotation(db, publicId)).rejects.toMatchObject({ status: 404 });
  });

  it('lets owners revoke archived versions without affecting the current offer', async () => {
    const { userId } = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const { id } = await quote();
    const old = await quotes.publish(businessId, id, 0);
    const edited = await quotes.update(businessId, id, { notes: 'New terms', expectedVersion: 0 });
    const current = await quotes.publish(businessId, id, edited.contentVersion);
    const previous = { expectedVersion: 0, expectedGeneration: 1 };
    await expect(quotes.manageLink(businessId, id, userId, previous, 'regenerate')).rejects.toMatchObject({ status: 409 });
    await quotes.manageLink(businessId, id, userId, previous, 'revoke');
    await expect(readPublicQuotation(db, old.publicId)).rejects.toMatchObject({ status: 404 });
    expect(await readPublicQuotation(db, current.publicId)).toMatchObject({ state: 'open', notes: 'New terms' });
    expect(await quotes.listLinks(businessId, id)).toMatchObject([
      { state: 'open', archived: false }, { state: 'revoked', archived: true },
    ]);
  });

  it('puts the same version-specific customer link into billing email and WhatsApp', async () => {
    const environment = jest.replaceProperty(process, 'env', { ...process.env, FRONTEND_URL: 'https://studio.example.test' });
    try {
      const quoteData = await quote();
      await db.customer.update({ where: { id: customerId }, data: { email: 'buyer@example.test', phone: '0000' } });
      const pdf = { generatePdf: jest.fn().mockResolvedValue(Buffer.from('fixture')) };
      const email = { billingConfig: () => ({}), send: jest.fn().mockResolvedValue({ success: true }) };
      const whatsApp = { sendDocument: jest.fn().mockResolvedValue({ success: true }) };
      const delivery = new QuotationsService(db, pdf as any, email as any, whatsApp as any, invoices, new AuditService(db));
      expect(await delivery.sendViaBoth(businessId, quoteData.id, 0)).toMatchObject({ email: { success: true }, whatsapp: { success: true } });
      const link = await db.quotationApprovalLink.findUniqueOrThrow({ where: { quotationId_contentVersion: { quotationId: quoteData.id, contentVersion: 0 } } });
      const url = 'https://studio.example.test/q/' + link.publicId;
      expect(email.send.mock.calls[0][0].html).toContain('href="' + url + '"');
      expect(whatsApp.sendDocument.mock.calls[0][4]).toContain(url);
      expect(await readPublicQuotation(db, link.publicId)).toMatchObject({ total: '3750', state: 'open' });
      await quotes.update(businessId, quoteData.id, { notes: 'Updated terms' });
      await expect(delivery.sendViaEmail(businessId, quoteData.id, 0)).rejects.toMatchObject({ status: 409 });
      expect(email.send).toHaveBeenCalledTimes(1);
      expect(await readPublicQuotation(db, link.publicId)).toMatchObject({ state: 'archived' });
    } finally { environment.restore(); }
  });

  it('accepts an explicit decline through 23:59:59 WIB and blocks both decisions at midnight', async () => {
    const create = async () => {
      const quoted = await quotes.create(businessId, { customerId, issueDate: '2026-12-01', validUntil: '2026-12-10', items: [item] });
      return (await quotes.publish(businessId, quoted.id, 0)).publicId;
    };
    const beforeMidnight = new Date('2026-12-10T16:59:59.999Z');
    const midnight = new Date('2026-12-10T17:00:00.000Z');
    const open = await create();
    expect(await readPublicQuotation(db, open, beforeMidnight)).toMatchObject({ state: 'open' });
    expect(await decidePublicQuotation(db, open, 'rejected', beforeMidnight)).toMatchObject({ state: 'rejected', decidedAt: beforeMidnight });
    expect(await decidePublicQuotation(db, open, 'rejected', midnight)).toMatchObject({ state: 'rejected', decidedAt: beforeMidnight });
    const expired = await create();
    expect(await readPublicQuotation(db, expired, midnight)).toMatchObject({ state: 'expired', decision: null });
    for (const action of ['accepted','rejected'] as const) {
      await expect(decidePublicQuotation(db, expired, action, midnight)).rejects.toMatchObject({ status: 409 });
    }
  });

  it('shares a sequence across order and invoice entry points and snapshots the default currency', async () => {
    const now = new Date().toISOString();
    const { userId } = await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
    const product = await db.product.create({ data: { businessId, name: 'Service', price: 2500, unitCost: 75, unitCostCurrencyCode: 'USD' } });
    const catalogLine = { ...item, productId: product.id };
    await numbering.upsertRule(businessId, 'BOOK-{SEQ:2}', 'none');
    const q = await quotes.create(businessId, { customerId, issueDate: now, validUntil: now, items: [catalogLine] });
    expect(q.currencyCode).toBe('USD');
    const html = quotes.getQuotationHtml(await quotes.findOneForExport(businessId, q.id));
    expect(html).toContain('USD37,50');
    expect(html.split('<body>')[1]).not.toContain('Rp');
    const recurringService = new RecurringService(db, invoices, new AuditService(db));
    const recurring = await recurringService.create(businessId, {
      customerId, frequency: 'monthly', nextDueDate: now, items: [catalogLine],
    });
    expect(recurring.currencyCode).toBe('USD');
    const sales = new SalesOrdersService(db, numbering);
    const so = await sales.create(businessId, { customerId, orderDate: now, items: [{ ...catalogLine, qty: 2 }] });
    const marketplace = new MarketplaceService(db, numbering);
    const connection = await db.marketplaceConnection.create({ data: { businessId, platform: 'shopee', shopName: 'Pilot' } });
    const sync = await marketplace.syncOrders(businessId, connection.id, [{
      externalOrderId: '001', buyerName: 'Buyer', subtotal: 400, shippingCost: 100, total: 500,
    }]);
    const manualInvoice = await invoices.create(businessId, { customerId, issueDate: now, dueDate: now, items: [item] });
    expect(manualInvoice).toMatchObject({ invoiceNumber: 'BOOK-01', currencyCode: 'USD', currencyMinorUnit: 2 });
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'IDR', defaultTaxEnabled: true, defaultTaxRateBps: 925 } });
    const order = await sales.convertToInvoice(businessId, so.id);
    expect(order.invoiceNumber).toBe('BOOK-02');
    const mp = await marketplace.convertOrderToInvoice(businessId, sync.orders[0].id);
    expect(mp.invoiceNumber).toBe('BOOK-03');
    const drafts = await db.invoice.findMany({ where: { businessId }, orderBy: { invoiceNumber: 'asc' } });
    expect(drafts.map(row => [row.currencyCode, row.currencyMinorUnit, row.total])).toEqual([
      ['USD', 2, 3750n], ['USD', 2, 5000n], ['USD', 2, 500n],
    ]);
    const generated = await recurringService.generateInvoice(recurring.id, businessId);
    const converted = await quotes.convertToInvoice(businessId, q.id);
    const carried = await db.invoice.findMany({ where: { id: { in: [generated.id, converted.id] } } });
    expect(carried).toHaveLength(2);
    for (const invoice of carried) expect(invoice).toMatchObject({ taxEnabled: false, taxAmount: 0n, total: 3750n });
    await db.product.update({ where: { id: product.id }, data: { unitCost: 100 } });
    for (const [id, totalCost] of [[order.invoiceId, 200], [converted.id, 150], [generated.id, 150], [mp.invoiceId, null]] as const) {
      await invoices.updateStatus(businessId, id, 'sent');
      expect(await readInvoiceMargin(db, id, businessId, userId)).toMatchObject({
        status: totalCost === null ? 'incomplete' : 'complete', currencyCode: 'USD', totalCost,
      });
    }
  });

  it('continues each issue-date period and previews numbers around old converted invoices', async () => {
    await db.invoice.create({ data: {
      businessId, customerId, invoiceNumber: 'INV-202502-0009', publicId: crypto.randomUUID(),
      issueDate: new Date('2025-02-03'), dueDate: new Date('2025-02-28'), currencyCode: 'USD', currencyMinorUnit: 2, status: 'draft',
    } });
    expect((await numbering.previewNextNumber(businessId, '2025-02-04')).value).toBe('INV-202502-0010');
    expect((await manual('2025-02-04')).invoiceNumber).toBe('INV-202502-0010');
    expect((await manual('2025-03-04')).invoiceNumber).toBe('INV-202503-0001');
    expect((await manual('2025-02-05')).invoiceNumber).toBe('INV-202502-0011');
  });

  it('uses the business slug and does not consume a number on failed invoice insertion', async () => {
    await numbering.upsertRule(businessId, '{BIZ}-{SEQ:2}', 'none');
    await db.$executeRawUnsafe("CREATE TRIGGER refuse_invoice BEFORE INSERT ON invoices BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
    try {
      await expect(manual('2025-10-01')).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER refuse_invoice');
    }
    expect((await numbering.previewNextNumber(businessId, '2025-10-01')).value).toBe('TOKO-IBU-01');
    expect((await manual('2025-10-01')).invoiceNumber).toBe('TOKO-IBU-01');
  });
});
