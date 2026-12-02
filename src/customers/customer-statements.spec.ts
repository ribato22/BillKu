import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { InvoiceStatus } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { CustomersModule } from './customers.module';

describe('customer statements over HTTP', () => {
  let app: INestApplication;
  let db: PrismaService;
  let directory: string;
  let origin: string;
  let businessId: string;
  let otherBusinessId: string;
  let owner: string;
  let otherOwner: string;
  let staff: string;
  let admin: string;
  const jwt = new JwtService({ secret: getJwtSecret() });
  const date = new Date('2026-12-02');

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-statements-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    async function shop(name: string) {
      const business = await db.business.create({ data: { name,
        user: { create: { email: name + '@example.test', passwordHash: 'fixture' } } } });
      return { id: business.id, token: jwt.sign({ sub: business.userId, businessId: business.id, sessionVersion: 0, type: 'access' }) };
    }
    const merchant = await shop('Merchant');
    const second = await shop('Second');
    businessId = merchant.id; owner = merchant.token;
    otherBusinessId = second.id; otherOwner = second.token;
    async function member(role: 'admin' | 'staff') {
      const record = await db.businessMember.create({ data: { business: { connect: { id: businessId } },
        role, acceptedAt: date, user: { create: { email: role + '@example.test', passwordHash: 'fixture' } } } });
      return jwt.sign({ sub: record.userId, businessId, membershipId: record.id, type: 'access', sessionVersion: 0 });
    }
    staff = await member('staff'); admin = await member('admin');
    const module = await Test.createTestingModule({ imports: [PrismaModule, CustomersModule],
      providers: [JwtStrategy] }).overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  }, 30000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  function request(path: string, method = 'GET', bearer?: string) {
    return fetch(origin + path, { method, headers: bearer ? { Authorization: 'Bearer ' + bearer } : {} });
  }

  async function customer(name: string, tenant = businessId) {
    return db.customer.create({ data: { businessId: tenant, name, email: 'private@example.test' } });
  }

  async function issue(customerId: string, number: string, total: bigint, currencyCode = 'IDR',
    status: InvoiceStatus = 'sent', tenant = businessId, precision = currencyCode === 'USD' ? 2 : 0) {
    return db.invoice.create({ data: { businessId: tenant, customerId, invoiceNumber: number, publicId: 'pub-' + number,
      issueDate: date, dueDate: date, currencyCode, currencyMinorUnit: precision, subtotal: total, total, status } });
  }

  async function publish(id: string) {
    const response = await request('/customers/' + id + '/statement-link', 'POST', owner);
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result.data.publicId).toMatch(/^[a-f0-9]{32}$/);
    return '/statements/public/' + result.data.publicId;
  }

  it('creates one link on explicit owner request and closes it on revocation or deletion', async () => {
    const account = await customer('Subscriber');
    const path = '/customers/' + account.id + '/statement-link';
    expect((await request(path)).status).toBe(401);
    expect(await (await request(path, 'GET', owner)).json()).toEqual({ data: { publicId: null } });
    expect((await request('/statements/public/' + account.id)).status).toBe(404);
    for (const token of [staff, admin, otherOwner]) {
      for (const method of ['GET', 'POST', 'DELETE']) {
        expect((await request(path, method, token)).status).toBe(token === otherOwner ? 404 : 403);
      }
    }
    const publicPaths = await Promise.all([publish(account.id), publish(account.id), publish(account.id)]);
    expect(new Set(publicPaths).size).toBe(1);
    const publicId = publicPaths[0].split('/').pop();
    expect(await (await request(path, 'GET', owner)).json()).toEqual({ data: { publicId } });
    const statement = await request(publicPaths[0]);
    expect(statement.status).toBe(200);
    expect(statement.headers.get('cache-control')).toContain('no-store');
    const ordinaryDetails = await request('/customers/' + account.id, 'GET', staff);
    expect(ordinaryDetails.status).toBe(200);
    expect(await ordinaryDetails.text()).not.toContain(publicId);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await (await request(path, 'DELETE', owner)).json()).toEqual({ data: { publicId: null } });
    }
    expect((await request(publicPaths[0])).status).toBe(404);
    const renewed = await publish(account.id);
    expect(renewed).not.toBe(publicPaths[0]);
    expect((await request('/customers/' + account.id, 'DELETE', owner)).status).toBe(200);
    expect((await request(renewed)).status).toBe(404);
    expect((await request(path, 'POST', owner)).status).toBe(404);
    await db.customer.update({ where: { id: account.id }, data: { deletedAt: null } });
    expect((await request(renewed)).status).toBe(404);
    const events = await db.auditLog.findMany({
      where: { businessId, resource: 'customer-statement', resourceId: account.id },
      select: { action: true },
    });
    expect(events.map(event => event.action).sort()).toEqual(['revoke', 'share', 'share']);
  });

  it('shows only collectible invoices for the shared customer, with fresh currency totals after credit and settlement', async () => {
    const account = await customer('Buyer');
    const path = await publish(account.id);
    const first = await issue(account.id, 'ID-1', 1000000n, 'IDR', 'partial');
    await issue(account.id, 'ID-2', 300000n);
    await issue(account.id, 'USD', 12035n, 'USD');
    await issue(account.id, 'DRAFT', 500000n, 'IDR', 'draft');
    await issue(account.id, 'UNVERIFIED-PAID', 550000n, 'IDR', 'paid');
    await issue(account.id, 'ZERO', 0n);
    await issue((await customer('Other')).id, 'UNRELATED', 700000n);
    await issue(account.id, 'INCONSISTENT-LEGACY-TENANT', 900000n, 'IDR', 'sent', otherBusinessId);
    await db.payment.create({ data: { invoiceId: first.id, date, amount: 400000n, method: 'transfer', currencyCode: 'IDR' } });
    const note = await db.creditNote.create({ data: { invoiceId: first.id, businessId, customerId: account.id,
      currencyCode: 'IDR', creditNoteNumber: 'CN', issueDate: date, total: 100000n, appliedAmount: 100000n, status: 'applied' } });
    const statement = (await (await request(path)).json()).data;
    expect(Object.keys(statement).sort()).toEqual(['businessName', 'customerName', 'groups']);
    expect(statement).toMatchObject({ businessName: 'Merchant', customerName: 'Buyer', groups: [
      { currencyCode: 'IDR', currencyMinorUnit: 0, remaining: 800000 }, { currencyCode: 'USD', currencyMinorUnit: 2, remaining: 12035 },
    ] });
    expect(statement.groups[0].invoices.map((row: { invoiceNumber: string }) => row.invoiceNumber)).toEqual(['ID-1', 'ID-2']);
    expect(statement.groups[0].invoices[0]).toEqual({ publicId: first.publicId, invoiceNumber: first.invoiceNumber,
      issueDate: date.toISOString(), dueDate: date.toISOString(), total: 1000000, totalPaid: 400000, totalCredited: 100000, remaining: 500000 });
    await db.creditNote.update({ where: { id: note.id }, data: { status: 'cancelled' } });
    expect((await (await request(path)).json()).data.groups[0].remaining).toBe(900000);
    await db.payment.create({ data: { invoiceId: first.id, date, amount: 600000n, method: 'transfer', currencyCode: 'IDR' } });
    expect((await (await request(path)).json()).data.groups[0].remaining).toBe(300000);
    await db.invoice.updateMany({ where: { customerId: account.id, businessId }, data: { status: 'paid' } });
    expect((await (await request(path)).json()).data.groups).toEqual([]);
  });

  it('sums large balances exactly and normalizes historical precision within one currency', async () => {
    const account = await customer('Large');
    const url = await publish(account.id);
    await issue(account.id, 'USD-OLD', 2n, 'USD', 'sent', businessId, 0);
    await issue(account.id, 'USD-BIG', 9007199254740991n, 'USD');
    const [group] = (await (await request(url)).json()).data.groups;
    expect(group).toMatchObject({ currencyMinorUnit: 2, remaining: '9007199254741191' });
    expect(group.invoices.find((row: { invoiceNumber: string }) => row.invoiceNumber === 'USD-OLD').remaining).toBe(200);
  });
});
