import { MarketplaceOrderStatus } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { MarketplaceService } from './marketplace.service';

describe('marketplace invoice conversion', () => {
  let directory: string;
  let db: PrismaService;
  let service: MarketplaceService;
  let businessId: string;
  let connectionId: string;

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-marketplace-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    service = new MarketplaceService(db, new InvoiceNumberingService(db));
    await db.currency.create({ data: {
      code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix',
    } });
    const business = await db.business.create({ data: {
      name: 'Toko', user: { create: { email: 'marketplace@example.test', passwordHash: 'fixture' } },
    } });
    businessId = business.id;
    const connection = await db.marketplaceConnection.create({
      data: { businessId, platform: 'shopee', shopName: 'Toko' },
    });
    connectionId = connection.id;
  }, 30000);

  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  function createOrder(externalOrderId: string, status: MarketplaceOrderStatus) {
    return db.marketplaceOrder.create({ data: {
      businessId, connectionId, externalOrderId, platform: 'shopee',
      buyerName: 'Pembeli', status, subtotal: 20_000, total: 20_000,
    } });
  }

  it.each(Object.values(MarketplaceOrderStatus))('creates only a draft for an order marked %s', async status => {
    const order = await createOrder(status, status);
    const result = await service.convertOrderToInvoice(businessId, order.id);
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: result.invoiceId }, include: { payments: true } });
    expect(invoice).toMatchObject({ status: 'draft', payments: [], invoiceNumber: result.invoiceNumber, total: 20_000n });
    expect(await db.marketplaceOrder.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ invoiceId: invoice.id });
    await expect(service.convertOrderToInvoice(businessId, order.id)).rejects.toThrow('already linked');
  });

  it('rolls back the invoice and can retry if the new link cannot be written', async () => {
    const order = await createOrder('retry', 'delivered');
    const priorCount = await db.invoice.count();
    await db.$executeRawUnsafe(
      "CREATE TRIGGER reject_link BEFORE UPDATE OF invoice_id ON marketplace_orders BEGIN SELECT RAISE(ABORT, 'link unavailable'); END",
    );
    try {
      await expect(service.convertOrderToInvoice(businessId, order.id)).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER reject_link');
    }
    expect(await db.invoice.count()).toBe(priorCount);
    expect((await db.marketplaceOrder.findUniqueOrThrow({ where: { id: order.id } })).invoiceId).toBeNull();
    await service.convertOrderToInvoice(businessId, order.id);
    expect(await db.invoice.count()).toBe(priorCount + 1);
  });

  it('links exactly one draft when two conversions arrive together', async () => {
    const order = await createOrder('concurrent', 'confirmed');
    const priorCount = await db.invoice.count();
    const conversions = await Promise.allSettled([
      service.convertOrderToInvoice(businessId, order.id),
      service.convertOrderToInvoice(businessId, order.id),
    ]);
    expect(conversions.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const linked = await db.marketplaceOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(conversions).toContainEqual({ status: 'fulfilled', value: expect.objectContaining({ invoiceId: linked.invoiceId }) });
    expect(await db.invoice.count()).toBe(priorCount + 1);
  });
});
