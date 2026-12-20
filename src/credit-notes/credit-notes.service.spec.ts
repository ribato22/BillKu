import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { getInvoiceBalance, invoiceBalanceSelect } from '../invoices/invoice-balance';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { CreditNotesModule } from './credit-notes.module';

describe('credit note recovery over HTTP', () => {
  let app: INestApplication, db: PrismaService, dir: string, url: string;
  let businessId: string, owner: string, other: string, staff: string;
  const jwt = new JwtService({ secret: getJwtSecret() });
  async function shop(name: string) {
    const shop = await db.business.create({ data: { name, user: {
      create: { email: name + '@example.test', passwordHash: 'fixture' },
    } } });
    return { id: shop.id, token: jwt.sign({ sub: shop.userId, businessId: shop.id, sessionVersion: 0, type: 'access' }) };
  }
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-credits-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
    const first = await shop('first');
    businessId = first.id;
    owner = first.token;
    other = (await shop('other')).token;
    const member = await db.businessMember.create({ data: { business: { connect: { id: businessId } },
      role: 'staff', acceptedAt: new Date(), user: { create: { email: 'staff@example.test', passwordHash: 'fixture' } } } });
    staff = jwt.sign({ sub: member.userId, businessId, membershipId: member.id, type: 'access', sessionVersion: 0 });
    const module = await Test.createTestingModule({ imports: [PrismaModule, CreditNotesModule], providers: [JwtStrategy] })
      .overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl() + '/credit-notes';
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function draft() {
    const customer = await db.customer.create({ data: { businessId, name: 'Toko' } });
    const invoice = await db.invoice.create({ data: { businessId, customerId: customer.id, invoiceNumber: crypto.randomUUID(),
      status: 'sent', publicId: crypto.randomUUID(), issueDate: new Date(), dueDate: new Date(), currencyCode: 'IDR', currencyMinorUnit: 0, total: 100000 } });
    return { requestId: crypto.randomUUID(), invoiceId: invoice.id, customerId: customer.id, issueDate: new Date().toISOString(),
      reason: 'Potongan harga', items: [{ qty: 1, description: 'Potongan harga', unitPrice: 20000 }] };
  }
  async function call(path: string, method = 'GET', data?: object, token = owner) {
    const res = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: data && JSON.stringify(data) });
    return { status: res.status, data: (await res.json()).data, cache: res.headers.get('cache-control') };
  }

  it('returns the same draft for concurrent retries and reads its current status after application and reversal', async () => {
    const body = await draft();
    const path = '/requests/' + body.requestId + '?invoiceId=' + body.invoiceId;
    const balance = async () => getInvoiceBalance(await db.invoice.findUniqueOrThrow({ where: { id: body.invoiceId }, select: invoiceBalanceSelect }));
    const [first, again] = await Promise.all([call('', 'POST', body), call('', 'POST', { ...body, requestId: body.requestId.toUpperCase() })]);
    expect([first.status, again.status]).toEqual([201, 201]);
    const { id, creditNoteNumber } = first.data;
    expect(again.data).toMatchObject({ id, creditNoteNumber });
    expect(await db.creditNote.count({ where: { invoiceId: body.invoiceId } })).toBe(1);
    expect(await db.auditLog.count({ where: { resourceId: id, action: 'create' } })).toBe(1);
    expect(await call(path)).toMatchObject({ status: 200, cache: 'private, no-store',
      data: { status: 'saved', noteStatus: 'draft', creditNoteId: id, creditNoteNumber, invoiceId: body.invoiceId } });
    for (let i = 0; i < 2; i++) expect((await call('/' + id + '/apply/' + body.invoiceId, 'POST')).status).toBe(201);
    expect(await balance()).toMatchObject({ remaining: 80000n, totalCredited: 20000n });
    expect((await call(path)).data.noteStatus).toBe('applied');
    for (let i = 0; i < 2; i++) expect((await call('/' + id, 'PATCH', { status: 'cancelled' })).status).toBe(200);
    expect((await call(path)).data.noteStatus).toBe('cancelled');
    expect((await call('', 'POST', body)).data).toMatchObject({ id, status: 'cancelled' });
    expect(await balance()).toMatchObject({ remaining: 100000n, totalCredited: 0n });
  });

  it('keeps the reference reserved after removal and rejects a changed payload', async () => {
    const body = await draft();
    const path = '/requests/' + body.requestId;
    expect(await call(path)).toMatchObject({ status: 200, data: { status: 'missing' } });
    const saved = await call('', 'POST', body);
    expect(saved.status).toBe(201);
    expect((await call('', 'POST', { ...body, items: [{ ...body.items[0], unitPrice: 25000 }] })).status).toBe(409);
    expect((await call('/' + saved.data.id, 'DELETE')).status).toBe(200);
    expect((await call(path)).data).toEqual({ status: 'deleted', creditNoteId: null });
    expect((await call('', 'POST', body)).status).toBe(409);
    expect(await db.creditNote.count({ where: { invoiceId: body.invoiceId } })).toBe(0);
    const legacy = await call('', 'POST', { ...body, requestId: undefined });
    expect(legacy.status).toBe(201);
    expect(legacy.data.id).not.toBe(saved.data.id);
    expect((await call(path)).data).toEqual({ status: 'deleted', creditNoteId: null });
    expect((await call('', 'POST', body)).status).toBe(409);
  });

  it('checks owner, tenant, invoice and key before disclosing a draft', async () => {
    const body = await draft();
    const path = '/requests/' + body.requestId;
    expect((await call('', 'POST', body)).status).toBe(201);
    expect((await call(path, 'GET', undefined, staff)).status).toBe(403);
    expect((await call('', 'POST', body, staff)).status).toBe(403);
    expect((await call(path, 'GET', undefined, other)).data).toEqual({ status: 'missing', creditNoteId: null });
    expect((await call(path + '?invoiceId=another')).status).toBe(409);
    expect((await call('/requests/invalid')).status).toBe(400);
    expect((await call('', 'POST', { ...body, requestId: 'invalid' })).status).toBe(400);
  });
});
