import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { RecurringService } from '../recurring/recurring.service';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';
import { QuotationsService } from './quotations.service';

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
    quotes = new QuotationsService(db, null!, null!, null!, invoices);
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
    customerId, issueDate: '2025-12-03', validUntil: '2025-12-25', currencyCode: 'USD', items: [item],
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

  it('shares a sequence across order and invoice entry points and snapshots the default currency', async () => {
    const now = new Date().toISOString();
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'USD' } });
    await numbering.upsertRule(businessId, 'BOOK-{SEQ:2}', 'none');
    const q = await quotes.create(businessId, { customerId, issueDate: now, validUntil: now, items: [item] });
    expect(q.currencyCode).toBe('USD');
    const html = quotes.getQuotationHtml(await quotes.findOneForExport(businessId, q.id));
    expect(html).toContain('USD37,50');
    expect(html).not.toContain('Rp');
    const recurring = await new RecurringService(db, invoices).create(businessId, {
      customerId, frequency: 'monthly', nextDueDate: now, items: [item],
    });
    expect(recurring.currencyCode).toBe('USD');
    const sales = new SalesOrdersService(db, numbering);
    const so = await sales.create(businessId, { customerId, orderDate: now, items: [{ ...item, qty: 2 }] });
    const marketplace = new MarketplaceService(db, numbering);
    const connection = await db.marketplaceConnection.create({ data: { businessId, platform: 'shopee', shopName: 'Pilot' } });
    const sync = await marketplace.syncOrders(businessId, connection.id, [{
      externalOrderId: '001', buyerName: 'Buyer', subtotal: 400, shippingCost: 100, total: 500,
    }]);
    const manualInvoice = await invoices.create(businessId, { customerId, issueDate: now, dueDate: now, items: [item] });
    expect(manualInvoice).toMatchObject({ invoiceNumber: 'BOOK-01', currencyCode: 'USD', currencyMinorUnit: 2 });
    await db.business.update({ where: { id: businessId }, data: { defaultCurrencyCode: 'IDR' } });
    const order = await sales.convertToInvoice(businessId, so.id);
    expect(order.invoiceNumber).toBe('BOOK-02');
    const mp = await marketplace.convertOrderToInvoice(businessId, sync.orders[0].id);
    expect(mp.invoiceNumber).toBe('BOOK-03');
    const drafts = await db.invoice.findMany({ where: { businessId }, orderBy: { invoiceNumber: 'asc' } });
    expect(drafts.map(row => [row.currencyCode, row.currencyMinorUnit, row.total])).toEqual([
      ['USD', 2, 3750n], ['USD', 2, 5000n], ['USD', 2, 500n],
    ]);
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
