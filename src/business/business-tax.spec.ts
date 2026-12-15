import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { InvoicesModule } from '../invoices/invoices.module';
import { PdfModule } from '../pdf/pdf.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { BusinessModule } from './business.module';

describe('business VAT preferences over HTTP', () => {
  let app: INestApplication;
  let db: PrismaService;
  let directory: string;
  let origin: string;
  const jwt = new JwtService({ secret: getJwtSecret() });

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-vat-'));
    const datasourceUrl = 'file:' + join(directory, 'data.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const module = await Test.createTestingModule({ imports: [PrismaModule, BusinessModule, PdfModule, InvoicesModule], providers: [JwtStrategy] })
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

  async function shop(country = 'Indonesia', taxId?: string) {
    const business = await db.business.create({ data: { name: 'Seller', country, taxId,
      user: { create: { email: crypto.randomUUID() + '@example.test', passwordHash: 'fixture' } } } });
    const customer = await db.customer.create({ data: { name: 'Buyer', businessId: business.id } });
    return { id: business.id, customer: customer.id, owner: jwt.sign({ sub: business.userId, businessId: business.id, sessionVersion: 0, type: 'access' }) };
  }

  async function member(businessId: string, role: 'admin' | 'staff') {
    const record = await db.businessMember.create({ data: { business: { connect: { id: businessId } }, role, acceptedAt: new Date(),
      user: { create: { email: crypto.randomUUID() + '@example.test', passwordHash: 'fixture' } } } });
    return jwt.sign({ sub: record.userId, businessId, membershipId: record.id, sessionVersion: 0, type: 'access' });
  }

  async function request(path: string, token: string, method = 'GET', body?: object) {
    const response = await fetch(origin + path, {
      method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: body && JSON.stringify(body),
    });
    return { status: response.status, data: (await response.json()).data };
  }
  const patch = (token: string, body: object) => request('/business', token, 'PATCH', body);
  function draft(merchant: Awaited<ReturnType<typeof shop>>, price: number, fields: object = {}) {
    return request('/invoices', merchant.owner, 'POST', { customerId: merchant.customer, issueDate: '2026-12-07', dueDate: '2026-12-14',
      items: [{ description: 'Service', qty: 1, unitPrice: price }], ...fields });
  }

  it('stores private preferences only for the current owner and validates the entire update before saving', async () => {
    const a = await shop();
    const b = await shop();
    const defaults = { defaultTaxEnabled: false, defaultTaxRateBps: 1100, taxId: null };
    expect((await request('/business', a.owner)).data).toMatchObject(defaults);
    const expected = { defaultTaxEnabled: true, defaultTaxRateBps: 1125, taxId: '012345678901234' };
    const saved = await patch(a.owner, { ...expected, taxId: '01.234.567.8-901.234' });
    expect(saved.status).toBe(200);
    expect(saved.data).toMatchObject({ ...expected, id: a.id, defaultCurrency: { code: 'IDR', minorUnit: 0 } });
    const usd = await patch(a.owner, { defaultCurrencyCode: 'USD' });
    expect(usd.data.defaultCurrency).toMatchObject({ code: 'USD', minorUnit: 2 });
    expect(usd.data.defaultCurrency).toEqual((await request('/business', a.owner)).data.defaultCurrency);
    expect((await request('/business', b.owner)).data).toMatchObject(defaults);
    for (const role of ['admin', 'staff'] as const) {
      const bearer = await member(a.id, role);
      const view = await request('/business', bearer);
      expect(view.status).toBe(200);
      for (const field of Object.keys(defaults)) expect(view.data).not.toHaveProperty(field);
      expect((await patch(bearer, { defaultTaxEnabled: false })).status).toBe(403);
    }
    for (const invalid of [
      { defaultTaxRateBps: -1 }, { defaultTaxRateBps: 10001 }, { defaultTaxRateBps: 1125.5 }, { defaultTaxRateBps: '1125' },
      { defaultTaxRateBps: null }, { defaultTaxEnabled: 0 }, { defaultTaxEnabled: 'false' }, { defaultTaxEnabled: null },
      { taxId: 'AB12345678901234' }, { taxId: '1234' }, { taxId: 123456789012345 }, { businessId: b.id },
    ]) {
      expect((await patch(a.owner, { defaultTaxEnabled: false, ...invalid })).status).toBe(400);
    }
    expect((await request('/business', a.owner)).data).toMatchObject(expected);
    expect((await patch(a.owner, { taxId: '0123456789012345', defaultTaxRateBps: 10000 })).data)
      .toMatchObject({ defaultTaxEnabled: true, defaultTaxRateBps: 10000, taxId: '0123456789012345' });
    expect((await patch(a.owner, { taxId: '' })).data.taxId).toBeNull();
    expect((await patch(a.owner, { taxId: null, defaultTaxEnabled: false, defaultTaxRateBps: 0 })).data)
      .toMatchObject({ taxId: null, defaultTaxEnabled: false, defaultTaxRateBps: 0 });
  });

  it('rejects a percentage over 100 even when rounding would hide it and rejects a missing unit', async () => {
    const a = await shop();
    expect((await draft(a, 1, { discountType: 'percent', discountValue: 101 })).status).toBe(400);
    expect((await draft(a, 5, { discountValue: 1 })).status).toBe(400);
  });

  it('preserves legacy profile identifiers and permits international tax IDs on the generic profile API', async () => {
    const old = await shop('Indonesia', 'OLD-MERCHANT-ID');
    expect((await patch(old.owner, { name: 'New name', taxId: 'OLD-MERCHANT-ID', defaultTaxRateBps: 725 })).data)
      .toMatchObject({ taxId: 'OLD-MERCHANT-ID', defaultTaxRateBps: 725, name: 'New name' });
    expect((await patch(old.owner, { defaultTaxEnabled: true })).data.taxId).toBe('OLD-MERCHANT-ID');
    expect((await patch(old.owner, { country: 'Singapore', taxId: 'SG-ABC 52' })).data.taxId).toBe('SG-ABC 52');
    expect((await patch(old.owner, { taxId: 'SG-ABC 53' })).data.taxId).toBe('SG-ABC 53');
    expect((await patch(old.owner, { country: 'ID', taxId: 'Not a valid NPWP' })).status).toBe(400);
    expect((await request('/business', old.owner)).data.country).toBe('Singapore');
  });

  it('snapshots each omitted invoice field at creation and keeps saved drafts and issued invoices stable', async () => {
    const a = await shop();
    const before = await draft(a, 10000);
    expect(before.data).toMatchObject({ taxEnabled: false, taxRateBps: 1100, total: 10000 });
    await patch(a.owner, { defaultTaxEnabled: true, defaultTaxRateBps: 1125 });
    const automatic = await draft(a, 10000);
    expect(automatic.data).toMatchObject({ taxEnabled: true, taxRateBps: 1125, taxAmount: 1125, total: 11125 });
    expect((await draft(a, 10000, { taxEnabled: false })).data).toMatchObject({ taxEnabled: false, taxRateBps: 1125, taxAmount: 0 });
    expect((await draft(a, 10000, { taxRateBps: 0 })).data).toMatchObject({ taxEnabled: true, taxRateBps: 0, taxAmount: 0 });
    expect((await draft(a, 10000, { taxEnabled: false, taxRateBps: 0 })).data.total).toBe(10000);
    expect((await draft(a, 10000, { taxEnabled: 'false' })).data.total).toBe(10000);
    expect((await draft(a, 10000, { taxEnabled: 'invalid' })).status).toBe(400);
    expect((await draft(a, 100, { taxEnabled: true, taxRateBps: 12500 })).data).toMatchObject({ taxRateBps: 12500, total: 225 });
    expect((await request('/invoices/' + automatic.data.id + '/status', a.owner, 'PATCH', { status: 'sent' })).status).toBe(200);
    await patch(a.owner, { defaultTaxEnabled: false, defaultTaxRateBps: 525 });
    const oldDraft = await request('/invoices/' + before.data.id, a.owner, 'PATCH', { items: [{ description: 'Changed', qty: 2, unitPrice: 10000 }] });
    expect(oldDraft.data).toMatchObject({ taxEnabled: false, taxRateBps: 1100, taxAmount: 0, total: 20000 });
    expect((await request('/invoices/' + automatic.data.id, a.owner)).data).toMatchObject({ status: 'sent', taxEnabled: true, taxRateBps: 1125, total: 11125 });
    expect((await draft(a, 10000, { taxEnabled: true })).data).toMatchObject({ taxEnabled: true, taxRateBps: 525, total: 10525 });
    expect((await draft(a, 10000, { taxEnabled: true, taxRateBps: 1125 })).data.total).toBe(11125);
  });

  it('rounds fractional invoice lines before discount and VAT and keeps the recorded amounts on a metadata edit', async () => {
    const a = await shop();
    const line = { description: 'Fabric', qty: 1.15, unitPrice: 50 };
    const result = await draft(a, 0, { items: [line, line], discountType: 'amount', discountValue: 6, taxEnabled: true, taxRateBps: 1000 });
    expect(result.status).toBe(201);
    expect(result.data).toMatchObject({ items: [{ total: 58 }, { total: 58 }], subtotal: 116, discountAmount: 6, taxAmount: 11, total: 121 });

    // A draft written with the older binary multiplication had both lines recorded as 57.
    const id = result.data.id;
    await db.invoiceItem.updateMany({ where: { invoiceId: id }, data: { total: 57n } });
    await db.invoice.update({ where: { id }, data: { subtotal: 114n, total: 119n } });
    expect((await request('/invoices/' + id, a.owner, 'PATCH', { notes: 'Delivery', taxEnabled: false })).data)
      .toMatchObject({ subtotal: 114, total: 108, items: [{ total: 57 }, { total: 57 }] });
    const changed = await request('/invoices/' + id, a.owner, 'PATCH', { items: [{ ...line, qty: 1.1499 }, line] });
    expect(changed.data).toMatchObject({ subtotal: 115, total: 109, items: [{ total: 57 }, { total: 58 }] });
    await request('/invoices/' + id + '/status', a.owner, 'PATCH', { status: 'sent' });
    expect((await request('/invoices/' + id, a.owner, 'PATCH', { items: [line] })).status).toBe(400);
  });

  it('rounds after discount in invoice minor units, including ties and products above floating-point precision', async () => {
    const a = await shop();
    await patch(a.owner, { defaultTaxEnabled: true, defaultTaxRateBps: 1125 });
    expect((await draft(a, 7999999998999995)).data).toMatchObject({ taxAmount: 899999999887499, total: 8899999998887494 });
    expect((await draft(a, 7999999989999996, { discountType: 'percent', discountValue: 13, taxEnabled: false })).data.discountAmount).toBe(1039999998699999);
    const discounted = await draft(a, 50, { currencyCode: 'USD', discountType: 'amount', discountValue: 10 });
    expect(discounted.data).toMatchObject({ currencyMinorUnit: 2, discountAmount: 10, taxAmount: 5, total: 45 });
    expect((await draft(a, Number.MAX_SAFE_INTEGER)).status).toBe(400);
  });
});
