import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { InvoiceStatus } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { readCsvTable } from '../common/csv-table';
import { InvoicesModule } from '../invoices/invoices.module';
import { PdfModule } from '../pdf/pdf.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { TaxModule } from './tax.module';

describe('issued VAT over HTTP', () => {
  let app: INestApplication, db: PrismaService, directory: string, origin: string;
  const jwt = new JwtService({ secret: getJwtSecret() });
  const exports = ['/invoices/export/efaktur', '/tax/efaktur-export'];
  const period = 'from=2026-01-01&to=2026-01-31';
  const first = new Date('2025-12-31T17:00:00Z');
  const last = new Date('2026-01-31T16:59:59.999Z');

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-tax-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dolar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    const module = await Test.createTestingModule({ imports: [PrismaModule, TaxModule, PdfModule, InvoicesModule],
      providers: [JwtStrategy] }).overrideProvider(PrismaService).useValue(db).compile();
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

  async function shop() {
    const row = await db.business.create({ data: { name: 'Toko', defaultCurrencyCode: 'USD',
      userId: (await db.user.create({ data: { email: randomUUID() + '@example.test', passwordHash: 'test' } })).id,
    } });
    const customer = await db.customer.create({ data: { name: 'Pelanggan', businessId: row.id } });
    return { businessId: row.id, customerId: customer.id, bearer: jwt.sign({
      sub: row.userId, businessId: row.id, sessionVersion: 0, type: 'access',
    }) };
  }
  type Shop = Awaited<ReturnType<typeof shop>>;
  function invoice(owner: Shop, number: string, issueDate: Date, taxAmount: bigint,
    status: InvoiceStatus = 'sent', currencyCode = 'IDR', currencyMinorUnit = 0, taxEnabled = true) {
    const subtotal = taxAmount * 10n;
    return db.invoice.create({ data: {
      businessId: owner.businessId, customerId: owner.customerId, invoiceNumber: number, publicId: randomUUID(),
      issueDate, dueDate: last, taxAmount, subtotal, total: subtotal + taxAmount, taxEnabled, taxRateBps: 1000,
      status, currencyCode, currencyMinorUnit,
      items: { create: { description: 'Produk', unitPrice: subtotal, total: subtotal } },
    } });
  }
  const get = (path: string, bearer: string) => fetch(origin + path, { headers: { Authorization: 'Bearer ' + bearer } });
  async function summary(owner: Shop, filters = period) {
    const response = await get('/tax/summary?' + filters, owner.bearer);
    expect(response.status).toBe(200);
    return (await response.json()).data;
  }
  async function csv(owner: Shop, path: string, filters: string) {
    const response = await get(path + '?' + filters, owner.bearer);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/csv');
    const rows = readCsvTable(await response.text(), ',', { preserveCellText: true });
    return path === exports[0] ? rows.slice(1) : rows;
  }

  it('uses the same issued invoices for both files and summary, from midnight through the last WIB millisecond', async () => {
    const owner = await shop();
    const other = await shop();
    await invoice(owner, 'DRAFT', first, 11000n, 'draft');
    await invoice(owner, 'OLDER', new Date(first.getTime() - 1), 700n);
    await invoice(owner, 'START', first, 100n);
    await invoice(owner, 'PART', new Date('2026-01-03'), 50n, 'partial');
    await invoice(owner, 'END', last, 60n, 'paid');
    await invoice(owner, 'NEXT', new Date(last.getTime() + 1), 700n);
    await invoice(owner, 'USD', last, 200n, 'paid', 'USD', 2);
    await invoice(owner, 'EXEMPT', last, 0n, 'sent', 'IDR', 0, false);
    await invoice(other, 'PRIVATE', last, 5000n);
    const preview = await summary(owner);
    expect(preview).toMatchObject({ currencyCode: 'IDR', currencyMinorUnit: 0, defaultCurrencyCode: 'USD',
      availableCurrencies: ['IDR', 'USD'], version: expect.stringMatching(/^[a-f0-9]{64}$/),
      summary: { totalInvoices: 3, ppnOutputTotal: 210, totalDPP: 2100 },
      monthly: [{ month: '2026-01', count: 3, taxAmount: 210 }], byCustomer: [{ name: 'Pelanggan', count: 3, taxAmount: 210 }],
    });
    for (const path of exports) {
      const rows = await csv(owner, path, period + '&expectedVersion=' + preview.version);
      expect(rows.filter(r => r[0] === 'FK').map(r => [r[18], ...r.slice(4, 7), r[11]])).toEqual([
        ['START', '01', '2026', '01/01/2026', '100'],
        ['PART', '01', '2026', '03/01/2026', '50'],
        ['END', '01', '2026', '31/01/2026', '60'],
      ]);
    }
    const exact = await summary(owner, 'from=' + last.toISOString() + '&to=' + last.toISOString());
    expect(exact.summary).toMatchObject({ totalInvoices: 1, ppnOutputTotal: 60 });
  });

  it('normalizes historical digits in one currency and never rounds large booked amounts through Number', async () => {
    const owner = await shop();
    await invoice(owner, 'IDR', first, 99n);
    await invoice(owner, 'OLD', first, 12n, 'paid', 'USD', 0);
    await invoice(owner, 'NEW', last, 51n, 'partial', 'USD', 2);
    const query = period + '&currencyCode=usd';
    expect(await summary(owner, query)).toMatchObject({ currencyCode: 'USD', currencyMinorUnit: 2,
      summary: { totalInvoices: 2, ppnOutputTotal: 1251, totalDPP: 12510 },
      monthly: [{ count: 2, taxAmount: 1251 }], byCustomer: [{ count: 2, taxAmount: 1251 }],
    });
    for (const path of exports) {
      const rows = await csv(owner, path, query);
      expect(rows.filter(r => r[0] === 'FK').map(r => r.slice(10, 12))).toEqual([['120.00', '12.00'], ['5.10', '0.51']]);
      if (path === exports[1]) {
        expect(rows.filter(r => r[0] === 'OF').map(r => r.slice(7, 9))).toEqual([['120.00', '12.00'], ['5.10', '0.51']]);
      }
    }
    await invoice(owner, 'LARGE', first, 9007199254740993n);
    expect((await summary(owner)).summary).toMatchObject({ totalInvoices: 2,
      ppnOutputTotal: '9007199254741092', totalDPP: '90071992547410920' });
  });

  it('quotes text and formula prefixes, rejects stale downloads and preserves both FK layouts', async () => {
    const owner = await shop();
    const record = await invoice(owner, '=A1,"Inv"', last, 100n);
    const initial = await summary(owner);
    await db.customer.update({ where: { id: owner.customerId }, data: {
      name: ' +SUM(1,2)', address: 'Jl. "A", 5\nJakarta', npwp: '001234567890123',
    } });
    await db.invoiceItem.updateMany({ where: { invoiceId: record.id }, data: { description: '@Produk,"B"\r\nBaru' } });
    for (const path of exports) {
      expect((await get(path + '?' + period + '&expectedVersion=' + initial.version, owner.bearer)).status).toBe(409);
      const [header, item] = await csv(owner, path, period);
      expect(header).toHaveLength(19);
      expect(header.slice(7, 10)).toEqual(['001234567890123', "' +SUM(1,2)", 'Jl. "A", 5\nJakarta']);
      expect(header[18]).toBe("'=A1,\"Inv\"");
      if (path === exports[0]) {
        expect(header[3]).toBe(header[18]);
        expect(item).toBeUndefined();
      } else {
        expect(header[3]).toBe('');
        expect(item).toHaveLength(11);
        expect(item[2]).toBe("'@Produk,\"B\"\r\nBaru");
      }
    }
  });

  it('rejects invalid dates, ambiguous filters and member access on every route', async () => {
    const owner = await shop();
    const members = [];
    for (const role of ['admin', 'staff'] as const) {
      const membership = await db.businessMember.create({ data: { role, acceptedAt: first,
        business: { connect: { id: owner.businessId } },
        user: { create: { email: randomUUID() + '@example.test', passwordHash: 'test' } },
      } });
      members.push(jwt.sign({ sub: membership.userId, membershipId: membership.id, businessId: owner.businessId,
        type: 'access', sessionVersion: 0 }));
    }
    for (const path of ['/tax/summary', ...exports]) {
      for (const bearer of members) expect((await get(path, bearer)).status).toBe(403);
      for (const filters of ['from=2026-02-30', 'to=2026-02-30T02:00:00Z', 'to=bad', 'from=2026-02-01&to=2026-01-31',
        'currencyCode=XYZ', 'currencyCode=IDR&currencyCode=USD']) {
        expect((await get(path + '?' + filters, owner.bearer)).status).toBe(400);
      }
    }
  });
});
