import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { CustomersModule } from '../customers/customers.module';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsModule } from '../products/products.module';
import { CatalogRow } from './catalog-csv';

describe('catalog CSV import over HTTP', () => {
  let app: INestApplication;
  let db: PrismaService;
  let directory: string;
  let origin: string;
  let shop: string;
  let secondShop: string;
  let owner: string;
  let secondOwner: string;
  let admin: string;
  let staff: string;
  const jwt = new JwtService({ secret: getJwtSecret() });
  const usd = { currencyCode: 'USD', currencyMinorUnit: 2 };

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-catalog-import-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    async function merchant(name: string, defaultCurrencyCode: string) {
      const business = await db.business.create({ data: { name, defaultCurrency: { connect: { code: defaultCurrencyCode } },
        user: { create: { email: name + '@example.test', passwordHash: 'fixture' } } } });
      return { id: business.id, bearer: jwt.sign({ sub: business.userId, businessId: business.id, sessionVersion: 0, type: 'access' }) };
    }
    ({ id: shop, bearer: owner } = await merchant('First', 'USD'));
    ({ id: secondShop, bearer: secondOwner } = await merchant('Second', 'IDR'));
    async function member(role: 'staff' | 'admin') {
      const record = await db.businessMember.create({ data: { businessId: shop, role, acceptedAt: new Date(),
        userId: (await db.user.create({ data: { email: role + '@example.test', passwordHash: 'fixture' } })).id } });
      return jwt.sign({ sub: record.userId, businessId: shop, membershipId: record.id, sessionVersion: 0, type: 'access' });
    }
    admin = await member('admin');
    staff = await member('staff');
    const module = await Test.createTestingModule({ imports: [PrismaModule, CustomersModule, ProductsModule], providers: [JwtStrategy] })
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

  function post(path: string, bearer: string, body: Record<string, unknown>) {
    return fetch(origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
      body: JSON.stringify(body) });
  }

  async function success(path: string, bearer: string, body: Record<string, unknown>) {
    const response = await post(path, bearer, body);
    expect(response.status).toBe(200);
    return (await response.json()).data;
  }

  it('previews CSV quotes, distinguishes customer identity, skips invalid rows, and preserves contact details', async () => {
    await db.customer.create({ data: { businessId: shop, name: 'Budi', email: 'budi@example.test', phone: '0812-3456' } });
    const csv = '\uFEFFnama;email;hp;alamat;npwp\r\n' + [
      '"Toko ""Merah""";toko@example.test;;"Jl. Pasar; 3\nBlok B";0123',
      'Lain;TOKO@example.test;;;', 'Nomor;nomor@example.test;+62 8123456;;', 'Budi;budi.kedua@example.test;;;',
      'Budi;;;;', 'Email salah;buruk;;;', 'Nomor salah;;nomor;;', 'Nama saja;;;;', 'Nama saja;;;;',
    ].join('\r\n');
    const preview = await success('/customers/import/preview', admin, { csv });
    expect(preview.rows.map((r: CatalogRow) => r.reason)).toEqual([
      'ready', 'repeated', 'existing', 'ready', 'existing', 'invalidEmail', 'invalidPhone', 'ready', 'repeated',
    ]);
    expect(preview.rows[0]).toMatchObject({ row: 2, name: 'Toko "Merah"', details: {
      email: 'toko@example.test', address: 'Jl. Pasar; 3\nBlok B', npwp: '0123',
    } });
    expect(await db.customer.count({ where: { businessId: shop } })).toBe(1);
    const saved = await success('/customers/import/confirm', admin, { csv });
    expect(saved.summary).toEqual({ ready: 0, imported: 3, invalid: 2, duplicate: 4 });
    const newRecord = await db.customer.findFirstOrThrow({ where: { businessId: shop, name: 'Toko "Merah"' } });
    expect(newRecord).toMatchObject({ address: 'Jl. Pasar; 3\nBlok B', npwp: '0123' });
    expect(await db.auditLog.count({ where: { businessId: shop, resource: 'customer', resourceId: newRecord.id } })).toBe(1);
    const isolated = await success('/customers/import/preview', secondOwner, { csv: 'name,email\nBudi,budi@example.test' });
    expect(isolated.summary.ready).toBe(1);
    // Manually editing and archiving an imported customer does not make the original CSV a new registration.
    await db.customer.update({ where: { id: newRecord.id }, data: { name: 'Archived', email: null, deletedAt: new Date() } });
    expect((await success('/customers/import/confirm', admin, { csv })).summary.imported).toBe(0);
  });

  it('validates currency, precision, zero costs, and amounts that cannot be represented by normal invoice inputs', async () => {
    const csv = 'name,price,unit,currencyCode,unitCost\n' + [
      '"Lamp, N",12.30,pcs,USD,0', 'Outside,9.20,,IDR,', 'Too precise,5.111,,,', 'Negative,-1,,,',
      'Overflow,90071992547409.92,,,', 'Max,90071992547409.91,,,', 'Cost,12,,,3.151', 'Shorthand,2.5,,,',
      'Grouped,"1,000",,,', 'Exponential,1e2,,,', 'MissingPrice,,,,',
    ].join('\n');
    const preview = await success('/products/import/preview', owner, { csv });
    expect(preview).toMatchObject({ ...usd, summary: { ready: 3, invalid: 8 } });
    expect(preview.rows[0]).toMatchObject({ name: 'Lamp, N', details: { price: 1230, unit: 'pcs', unitCost: 0 } });
    expect(preview.rows[5].details.price).toBe(Number.MAX_SAFE_INTEGER);
    expect(preview.rows[7].details.price).toBe(250);
    expect((await post('/products/import/confirm', owner, { csv })).status).toBe(400);
    expect((await post('/products/import/confirm', owner, { csv, ...usd, currencyMinorUnit: 3 })).status).toBe(409);
    expect((await post('/products/import/confirm', owner, { csv, ...usd, currencyCode: 'IDR' })).status).toBe(409);
    expect(await db.product.count({ where: { businessId: shop } })).toBe(0);
    expect((await success('/products/import/confirm', owner, { csv, ...usd })).summary.imported).toBe(3);
    expect(await db.product.findFirst({ where: { name: 'Lamp, N', businessId: shop } }))
      .toMatchObject({ price: 1230n, unitCost: 0n, unitCostCurrencyCode: 'USD', trackStock: false });
    const decimals = await success('/products/import/preview', secondOwner, { csv: 'name,price\nHigh,1.01\nNormal,3000' });
    expect(decimals).toMatchObject({ currencyCode: 'IDR', currencyMinorUnit: 0, summary: { invalid: 1, ready: 1 } });
  });

  it('round-trips only invalid source cells including quotes, blank records and uneven widths', async () => {
    const csv = 'nama;email;hp;alamat;npwp\r\nToko Baru;round-trip@example.test;;;\r\n\r\n' +
      'Toko Baru;round-trip@example.test;;;\r\n=Cabang; salah ; +628123 ;" Gang ""A""; 5\nBlok B ";0123\r\n' +
      "'Mawar;mawar@example.test;;Kota;001;catatan tambahan";
    const original = await success('/customers/import/confirm', admin, { csv });
    expect(original.summary).toMatchObject({ imported: 1, duplicate: 1, invalid: 2 });
    expect(original.correctionColumns).toEqual(['nama', 'email', 'hp', 'alamat', 'npwp']);
    expect(original.rows.filter((row: CatalogRow) => row.correction).map((row: CatalogRow) => row.correction)).toEqual([
      { sourceRow: 5, cells: ["'=Cabang", ' salah ', "' +628123 ", ' Gang "A"; 5\nBlok B ', "'0123"] },
      { sourceRow: 6, cells: ["''Mawar", 'mawar@example.test', '', 'Kota', "'001", 'catatan tambahan'] },
    ]);
    const retry = 'Baris asal,Alasan perbaikan,nama,email,hp,alamat,npwp\r\n' +
      '5,Periksa email,\'=Cabang,cabang@example.test,\'+628123,"Gang ""A""; 5\nBlok B",\'0123\r\n' +
      "6,Periksa jumlah kolom,''Mawar,mawar@example.test,,Kota,'001";
    expect((await success('/customers/import/confirm', admin, { csv: retry })).summary).toMatchObject({ imported: 2, invalid: 0 });
    expect((await success('/customers/import/confirm', admin, { csv: retry })).summary.duplicate).toBe(2);
    expect(await db.customer.findFirstOrThrow({ where: { businessId: shop, email: 'cabang@example.test' } }))
      .toMatchObject({ name: '=Cabang', phone: '+628123', address: 'Gang "A"; 5\nBlok B', npwp: '0123' });
    expect(await db.customer.findFirstOrThrow({ where: { businessId: shop, email: 'mawar@example.test' } })).toMatchObject({ name: "'Mawar" });
  });

  it('allows recovery metadata near the source size limit while enforcing normal size, width, and cost access', async () => {
    const text = 'a'.repeat(59970);
    const accepted = await success('/products/import/preview', owner, { csv: 'name,price\n' + text + ',0' });
    expect(accepted.rows[0].reason).toBe('invalidName');
    const prefix = 'Source row,Correction reason,name,price\n91,Enter a shorter name,';
    const retried = await success('/products/import/preview', owner, { csv: prefix + text + ',0' });
    expect(retried.rows[0].correction).toEqual({ sourceRow: 91, cells: [text, '0'] });
    expect((await post('/products/import/preview', owner, { csv: 'name,price\n' + text + 'a'.repeat(30) + ',0' })).status).toBe(400);
    expect((await post('/products/import/preview', owner, { csv: prefix + text + 'a'.repeat(30) + ',0' })).status).toBe(400);
    const cost = 'Source row,Correction reason,price,unitCost,name\n5,Fix unit cost,3.50,2.25,Pita retry';
    expect((await post('/products/import/preview', admin, { csv: cost })).status).toBe(403);
    expect((await success('/products/import/confirm', owner, { csv: cost, ...usd })).summary.imported).toBe(1);
    expect((await success('/products/import/preview', owner, { csv: 'Source row,Correction reason,name,price\n5,note,Teh' })).rows[0].reason)
      .toBe('columnCount');
    const tooMany = 'Source row,Correction reason,name,price\n' + '5,fix,Teh,9\n'.repeat(201);
    expect((await post('/products/import/preview', owner, { csv: tooMany })).status).toBe(400);
  });

  it('permits ordinary catalog imports by admins, rejects staff and never exposes catalog costs in a duplicate preview', async () => {
    const csv = 'nama,harga\nLamp,22';
    for (const action of ['preview', 'confirm']) {
      expect((await post('/products/import/' + action, staff, { csv, ...usd })).status).toBe(403);
      expect((await post('/customers/import/' + action, staff, { csv: 'name\nHidden' })).status).toBe(403);
      expect((await post('/products/import/' + action, admin, { csv: 'nama,harga,harga_perolehan\nLamp,2,', ...usd })).status).toBe(403);
    }
    expect((await success('/products/import/confirm', admin, { csv, ...usd })).summary.imported).toBe(1);
    await db.product.updateMany({ where: { name: 'Lamp', businessId: shop }, data: { unitCost: 42, unitCostCurrencyCode: 'USD' } });
    const duplicate = await success('/products/import/preview', admin, { csv: 'name,price\n lamp ,99' });
    expect(duplicate.rows[0]).toMatchObject({ reason: 'existing', details: { price: 9900 } });
    expect(duplicate.rows[0].details).not.toHaveProperty('unitCost');
    expect((await success('/products/import/confirm', admin, { csv: 'name,price\nlamp,99', ...usd })).summary.imported).toBe(0);
    expect(await db.product.findFirst({ where: { name: 'Lamp', businessId: shop } })).toMatchObject({ price: 2200n, unitCost: 42n });
    expect((await post('/products/import/confirm', admin, { csv, ...usd, businessId: secondShop })).status).toBe(400);
  });

  it('handles simultaneous confirm, replays after edits and deletion, and isolates equal products between businesses', async () => {
    const csv = 'name;price;unit\nWidget;5;kg\nWIDGET;7;box';
    const simultaneous = await Promise.all(Array.from({ length: 3 }, () => success('/products/import/confirm', owner, { csv, ...usd })));
    expect(simultaneous.reduce((sum, result) => sum + result.summary.imported, 0)).toBe(1);
    const product = await db.product.findFirstOrThrow({ where: { businessId: shop, name: 'Widget' } });
    expect(product.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(product).toMatchObject({ price: 500n, unit: 'kg' });
    expect(await db.auditLog.count({ where: { resourceId: product.id } })).toBe(1);
    await db.product.update({ where: { id: product.id }, data: { name: 'Renamed' } });
    expect((await success('/products/import/confirm', owner, { csv, ...usd })).summary.imported).toBe(0);
    await db.product.delete({ where: { id: product.id } });
    expect((await success('/products/import/confirm', owner, { csv, ...usd })).summary.imported).toBe(0);
    expect((await success('/products/import/confirm', secondOwner, { csv, currencyCode: 'IDR', currencyMinorUnit: 0 })).summary.imported).toBe(1);
    const different = await db.product.findFirstOrThrow({ where: { businessId: secondShop, name: 'Widget' } });
    expect(different.id).not.toBe(product.id);
    expect(different.price).toBe(5n);
  });

  it('preserves the owner-only legacy envelope and rejects ambiguous columns and malformed new requests', async () => {
    expect((await post('/customers/import', admin, { csv: 'name\nAdmin' })).status).toBe(403);
    const imported = await success('/customers/import', owner, { csv: 'nama,alamat,unknown\n"Lama, Toko",Satu,X\nPelanggan tanpa alamat' });
    expect(imported).toEqual({ total: 2, imported: 2, errors: [] });
    const invalid = await success('/customers/import', owner, { csv: 'email\na@example.test' });
    expect(invalid).toEqual({ imported: 0, errors: [expect.any(String)] });
    for (const csv of ['name,nama\nA,B', 'name,address,bogus\nA,B,C', 'name,email\n"A,B', 'name\n' + 'A\n'.repeat(201)]) {
      expect((await post('/customers/import/confirm', owner, { csv })).status).toBe(400);
    }
    const mismatch = await success('/customers/import/preview', owner, { csv: 'name,address\nBroken,Street,Extra' });
    expect(mismatch.rows[0].reason).toBe('columnCount');
  });

  it('serializes concurrent customer imports sharing a phone, then accepts imported records in normal invoice creation', async () => {
    const files = ['Dina,dina@example.test,0812 4567', 'Dina Baru,baru@example.test,+62-8124567'];
    const results = await Promise.all(files.map(record => success('/customers/import/confirm', admin, { csv: 'name,email,phone\n' + record })));
    expect(results.map(result => result.summary.imported).sort()).toEqual([0, 1]);
    const customer = await db.customer.findFirstOrThrow({ where: { businessId: shop, name: { startsWith: 'Dina' } } });
    const imported = await success('/products/import/confirm', owner, { csv: 'name,price\nJasa invoice,12.34', ...usd });
    const product = await db.product.findFirstOrThrow({ where: { businessId: shop, name: 'Jasa invoice' } });
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    const draft = await invoices.create(shop, {
      customerId: customer.id, issueDate: '2026-12-04', dueDate: '2026-12-18',
      items: [{ productId: product.id, description: product.name, qty: 2, unitPrice: imported.rows[0].details.price }],
    });
    expect(draft).toMatchObject({ customerId: customer.id, total: 2468, currencyCode: 'USD', currencyMinorUnit: 2 });
  });
});
