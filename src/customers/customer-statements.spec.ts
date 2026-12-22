import { INestApplication, ValidationPipe } from '@nestjs/common';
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
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { SalesReturnsService } from '../invoices/sales-returns.service';
import { AuditService } from '../audit/audit.service';
import { CustomersModule } from './customers.module';
import type { CustomerLinksService } from './customer-links.service';
import { receiptNumber } from '../payments/payment-receipt';
import { decidePublicQuotation, readPublicQuotation, recordQuotationOpen } from '../quotations/quotation-approval';

type Inventory = Awaited<ReturnType<CustomerLinksService['list']>>;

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
    app.useGlobalPipes(new ValidationPipe({
      whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true },
    }));
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  }, 30000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  function request(path: string, method = 'GET', bearer?: string, body?: object) {
    return fetch(origin + path, { method, headers: {
      ...(bearer && { Authorization: 'Bearer ' + bearer }), ...(body && { 'Content-Type': 'application/json' }),
    }, body: body && JSON.stringify(body) });
  }

  function access(id: string) {
    const path = '/customers/' + id + '/links';
    async function load(body?: object): Promise<Inventory> {
      const response = await request(path, body ? 'POST' : 'GET', owner, body);
      expect(response.ok).toBe(true);
      expect(response.headers.get('cache-control')).toContain('no-store');
      return (await response.json()).data;
    }
    return { path, load };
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

  function schedule(customerId: string, description: string, isActive = true) {
    return db.recurringInvoice.create({ data: {
      businessId, customerId, nextDueDate: date, frequency: 'monthly', isActive,
      items: { create: { description, unitPrice: 100_000 } },
    } });
  }

  function archiveActions(id: string) {
    const path = '/customers/' + id;
    async function preview() {
      const response = await request(path + '/archive-preview', 'GET', owner);
      expect(response.status).toBe(200);
      const { data } = await response.json();
      expect(data.version).toEqual(expect.any(String));
      return data;
    }
    const archive = (expectedVersion: string, revokeLinks: boolean, token = owner) =>
      request(path + '/archive', 'POST', token, { expectedVersion, revokeLinks });
    const restore = (expectedVersion: string, resumeIds: string[], token = owner) =>
      request(path + '/restore', 'POST', token, { expectedVersion, resumeIds });
    return { path, preview, archive, restore };
  }

  it('restricts archived search, preview, archive and restore to the owner and the current business', async () => {
    const account = await customer('ArchiveSearch Alice');
    await customer('ArchiveSearch Bob');
    const foreign = await customer('ArchiveSearch Other', otherBusinessId);
    await db.customer.update({ where: { id: foreign.id }, data: { deletedAt: date } });
    const { path, preview, archive, restore } = archiveActions(account.id);
    const list = '/customers?page=1&pageSize=20&search=ArchiveSearch';
    const archived = list + '&archived=true';
    const initial = await preview();
    for (const token of [staff, admin, otherOwner]) {
      const denied = token === otherOwner ? 404 : 403;
      expect((await request(path + '/archive-preview', 'GET', token)).status).toBe(denied);
      expect((await archive(initial.version, true, token)).status).toBe(denied);
      if (token !== otherOwner) expect((await request(archived, 'GET', token)).status).toBe(403);
    }
    expect(await (await archive(initial.version, true)).json()).toEqual({ data: { success: true } });
    expect((await request(path, 'GET', owner)).status).toBe(404);
    expect(await (await request(list, 'GET', staff)).json()).toMatchObject({
      data: [{ name: 'ArchiveSearch Bob' }], meta: { page: 1, pageSize: 20, total: 1 },
    });
    expect(await (await request(archived, 'GET', owner)).json()).toMatchObject({
      data: [{ id: account.id }], meta: { page: 1, pageSize: 20, total: 1 },
    });
    expect(await (await request(archived, 'GET', otherOwner)).json()).toMatchObject({ data: [{ id: foreign.id }] });
    const paused = await preview();
    for (const token of [staff, admin, otherOwner]) {
      expect((await restore(paused.version, [], token)).status).toBe(token === otherOwner ? 404 : 403);
    }
    expect(await (await restore(paused.version, [])).json()).toEqual({ data: { success: true } });
    expect(await (await request(archived, 'GET', owner)).json()).toMatchObject({ data: [], meta: { total: 0 } });
  });

  it('rejects stale archive previews after a balance, schedule or link changes without partial writes', async () => {
    const account = await customer('Archive conflict');
    const invoice = await issue(account.id, 'ARCH-STALE', 100_000n, 'IDR', 'partial');
    const payment = await db.payment.create({ data: {
      invoiceId: invoice.id, amount: 20_000, method: 'cash', currencyCode: 'IDR', date,
    } });
    const recurring = await schedule(account.id, 'Bulanan');
    const statement = await publish(account.id);
    const { preview, archive } = archiveActions(account.id);
    const beforePayment = await preview();
    await db.payment.update({ where: { id: payment.id }, data: { amount: 30_000 } });
    expect((await archive(beforePayment.version, true)).status).toBe(409);
    const beforeSchedule = await preview();
    await db.recurringInvoice.update({ where: { id: recurring.id }, data: { nextDueDate: new Date('2027-01-02') } });
    expect((await archive(beforeSchedule.version, true)).status).toBe(409);
    const beforeLink = await preview();
    const { load } = access(account.id);
    const link = (await load()).links.find(row => row.kind === 'invoice')!;
    await load({ action: 'rotate', expectedVersion: link.version });
    expect((await archive(beforeLink.version, true)).status).toBe(409);
    expect((await request(statement)).status).toBe(200);
    expect(await preview()).toMatchObject({ archived: false, schedules: [{ id: recurring.id, isActive: true }] });
    expect((await load()).links.every(row => row.state === 'active')).toBe(true);
  });

  it('keeps invoice history and balances, closes access and resumes only selected previously active schedules', async () => {
    const account = await customer('Archive balances');
    const partial = await issue(account.id, 'ARCH-PARTIAL', 100_000n, 'IDR', 'partial');
    const paid = await issue(account.id, 'ARCH-CREDIT', 50_000n, 'IDR', 'paid');
    await issue(account.id, 'ARCH-USD', 1275n, 'USD');
    const foreign = await issue(account.id, 'ARCH-FOREIGN', 40_000n, 'IDR', 'sent', otherBusinessId);
    await db.payment.createMany({ data: [
      { invoiceId: partial.id, amount: 30_000, method: 'cash', currencyCode: 'IDR', date },
      { invoiceId: paid.id, amount: 65_000, method: 'transfer', currencyCode: 'IDR', date },
    ] });
    const selected = await schedule(account.id, 'Paket utama');
    const skipped = await schedule(account.id, 'Tambahan');
    const paused = await schedule(account.id, 'Sudah berhenti', false);
    const outside = await schedule((await customer('Unrelated schedule')).id, 'Lain');
    const { preview, archive, restore } = archiveActions(account.id);
    const balances = [
      { currencyCode: 'IDR', currencyMinorUnit: 0, receivable: 70_000, credit: 15_000 },
      { currencyCode: 'USD', currencyMinorUnit: 2, receivable: 1275, credit: 0 },
    ];
    expect(await preview()).toMatchObject({ name: account.name, archived: false, statementActive: false, activeLinks: 5, balances });
    const statement = await publish(account.id);
    const current = await preview();
    expect(current.statementActive).toBe(true);
    expect(await (await archive(current.version, true)).json()).toEqual({ data: { success: true } });
    expect((await request(statement)).status).toBe(404);
    expect(await db.customerStatementLink.findUnique({ where: { customerId: account.id } })).toBeNull();
    const review = await preview();
    expect(review).toMatchObject({ archived: true, statementActive: false, activeLinks: 0, balances });
    expect(review.schedules).toHaveLength(3);
    expect(review.schedules).toEqual(expect.arrayContaining([selected, skipped, paused].map(row => expect.objectContaining({
      id: row.id, frequency: 'monthly', nextDueDate: '2026-12-02', label: expect.any(String), isActive: false, resumable: row.isActive,
    }))));
    for (const invalid of [paused, outside]) {
      expect([400, 409]).toContain((await restore(review.version, [selected.id, invalid.id])).status);
      expect((await preview()).archived).toBe(true);
    }
    expect(await (await restore(review.version, [selected.id])).json()).toEqual({ data: { success: true } });
    expect(await preview()).toMatchObject({ archived: false, balances, statementActive: false, activeLinks: 0 });
    expect((await request(statement)).status).toBe(404);
    const links = (await access(account.id).load()).links;
    expect(links).toHaveLength(5);
    expect(links.every(row => row.state === 'revoked' && row.path === null)).toBe(true);
    expect(await db.invoice.findUnique({ where: { id: foreign.id } })).toMatchObject({ accessRevokedAt: null });
    expect(await db.invoice.findUnique({ where: { id: partial.id }, include: { payments: true } }))
      .toMatchObject({ status: 'partial', total: 100_000n, payments: [{ amount: 30_000n }] });
    for (const row of [selected, skipped, paused, outside]) {
      expect(await db.recurringInvoice.findUnique({ where: { id: row.id } }))
        .toMatchObject({ isActive: row === selected || row === outside, nextDueDate: date });
    }
  });

  it('always removes the statement, allows revocation alone on an archived customer and guards stale restores', async () => {
    const account = await customer('Archive links');
    const invoice = await issue(account.id, 'ARCH-LINKS', 75_000n);
    const statement = await publish(account.id);
    const { preview, archive, restore } = archiveActions(account.id);
    expect(await (await archive((await preview()).version, false)).json()).toEqual({ data: { success: true } });
    expect((await request(statement)).status).toBe(404);
    const review = await preview();
    expect(review).toMatchObject({ archived: true, statementActive: false, activeLinks: 1 });
    const { path, load } = access(account.id);
    const [link] = (await load()).links;
    expect(link).toMatchObject({ kind: 'invoice', path: '/i/' + invoice.publicId, state: 'active', canRotate: false });
    for (const action of ['rotate', 'expire']) {
      const body = { action, expectedVersion: link.version, ...(action === 'expire' && { expiresAt: null }) };
      expect([403, 409]).toContain((await request(path, 'POST', owner, body)).status);
    }
    const revoked = await load({ action: 'revoke', expectedVersion: link.version });
    expect(revoked.links).toMatchObject([{ state: 'revoked', path: null }]);
    expect((await restore(review.version, [])).status).toBe(409);
    expect(await (await restore((await preview()).version, [])).json()).toEqual({ data: { success: true } });
    expect((await load()).links).toMatchObject([{ state: 'revoked', path: null }]);
    expect((await request(statement)).status).toBe(404);
  });

  it('applies revoke and pause to the legacy delete endpoint without deleting invoices', async () => {
    const account = await customer('Archive legacy');
    const invoice = await issue(account.id, 'ARCH-DELETE', 45_000n);
    const recurring = await schedule(account.id, 'Bulanan');
    const { path, preview } = archiveActions(account.id);
    expect(await (await request(path, 'DELETE', owner)).json()).toEqual({ data: { success: true } });
    expect(await db.invoice.findUnique({ where: { id: invoice.id } })).toMatchObject({
      status: 'sent', total: 45_000n, accessRevokedAt: expect.any(Date),
    });
    expect(await preview()).toMatchObject({ archived: true, activeLinks: 0,
      schedules: [{ id: recurring.id, isActive: false, resumable: true }] });
  });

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

  it('keeps available customer balances separate, even after settlement, without exposing paid documents', async () => {
    const account = await customer('Buyer with credit');
    const url = await publish(account.id);
    const read = async () => (await (await request(url)).json()).data.groups;
    const pay = (invoice: { id: string; currencyCode: string }, amount: bigint) =>
      db.payment.create({ data: { invoiceId: invoice.id, currencyCode: invoice.currencyCode, date, amount, method: 'transfer' } });
    const source = await issue(account.id, 'EXTRA-PAID', 1000000n, 'IDR', 'paid');
    const open = await issue(account.id, 'EXTRA-OPEN', 800000n);
    await pay(source, 1400000n);
    await db.invoice.update({ where: { id: source.id }, data: { accessRevokedAt: date } });
    await pay(await issue(account.id, 'EXTRA-USD', 500n, 'USD', 'paid'), 501n);
    await pay(await issue(account.id, 'EXTRA-OLD', 1n, 'USD', 'paid', businessId, 0), 90071992547411n);
    await pay(await issue(account.id, 'EXTRA-DRAFT', 10n, 'IDR', 'draft'), 20n);
    await pay(await issue(account.id, 'EXTRA-FOREIGN', 10n, 'IDR', 'paid', otherBusinessId), 20n);
    await pay(await issue((await customer('Another buyer')).id, 'EXTRA-OTHER', 10n, 'IDR', 'paid'), 20n);
    const initial = await read();
    expect(initial[0]).toMatchObject({ currencyCode: 'IDR', remaining: 800000, available: 400000,
      invoices: [{ invoiceNumber: open.invoiceNumber, remaining: 800000 }] });
    expect(initial[1]).toEqual({ currencyCode: 'USD', currencyMinorUnit: 2,
      remaining: 0, available: '9007199254741001', invoices: [] });
    expect(initial).toHaveLength(2);
    const use = { businessId, sourceInvoiceId: source.id, payloadHash: 'private', date,
      actorName: 'Internal operator', reason: 'Private reason', currencyCode: 'IDR' };
    await db.customerBalanceUse.create({ data: { ...use, requestId: 'use-test', kind: 'apply',
      amount: 150000n, targetPaymentId: (await pay(open, 150000n)).id } });
    const afterUse = await read();
    expect(afterUse[0]).toMatchObject({ remaining: 650000, available: 250000 });
    expect(JSON.stringify(afterUse)).not.toMatch(/EXTRA-PAID|EXTRA-USD|EXTRA-OLD|Internal operator|Private reason|actorName|requestId/);
    await db.customerBalanceUse.create({ data: { ...use, requestId: 'refund-test', kind: 'refund', method: 'cash', amount: 250000n } });
    const [afterRefund] = await read();
    expect(afterRefund).not.toHaveProperty('available');
    expect(afterRefund.remaining).toBe(650000);
    await db.customerStatementLink.update({ where: { customerId: account.id }, data: { accessExpiresAt: new Date(0) } });
    expect((await request(url)).status).toBe(404);
  });

  it('keeps a balance unavailable while a second payment waits for posting', async () => {
    const account = await customer('Balance on hold');
    const url = await publish(account.id);
    const source = await issue(account.id, 'HELD-CREDIT', 800n, 'IDR', 'paid');
    await db.payment.create({ data: { invoiceId: source.id, date, amount: 900n, method: 'cash', currencyCode: 'IDR' } });
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'test' } });
    try {
      const link = await db.paymentLink.create({ data: {
        invoiceId: source.id, configId: config.id, externalId: 'extra', amount: 200n, expiresAt: date, paidAt: date,
        status: 'PAID', paymentUrl: 'https://example.test/pay',
      } });
      await db.pendingGatewayPayment.create({ data: {
        linkId: link.id, externalId: 'extra', paidAt: date, amount: 200n, isSandbox: true,
      } });
      expect((await (await request(url)).json()).data.groups).toEqual([]);
      await db.pendingGatewayPayment.update({ where: { linkId: link.id }, data: { processedAt: date } });
      await db.payment.create({ data: { invoiceId: source.id, gatewayLinkId: link.id, date,
        amount: 200n, method: 'qris', currencyCode: 'IDR' } });
      expect((await (await request(url)).json()).data.groups).toMatchObject([
        { currencyCode: 'IDR', remaining: 0, available: 300, invoices: [] },
      ]);
    } finally {
      await db.paymentLink.deleteMany({ where: { configId: config.id } });
      await db.paymentGatewayConfig.delete({ where: { id: config.id } });
    }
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

  it('reserves access changes for owners and rejects stale individual and bulk confirmations', async () => {
    const account = await customer('Akses');
    const invoice = await issue(account.id, 'LINK-1', 50000n);
    await issue(account.id, 'LINK-DRAFT', 25000n, 'IDR', 'draft');
    const foreign = await issue(account.id, 'LINK-FOREIGN', 25000n, 'IDR', 'sent', otherBusinessId);
    const { path, load } = access(account.id);
    const first = await load();
    expect(first.links).toHaveLength(1);
    const rotate = { action: 'rotate', expectedVersion: first.links[0].version };
    for (const token of [undefined, staff, admin, otherOwner]) {
      const status = !token ? 401 : token === otherOwner ? 404 : 403;
      expect((await request(path, 'GET', token)).status).toBe(status);
      expect((await request(path, 'POST', token, rotate)).status).toBe(status);
    }
    const second = access((await customer('Unrelated')).id);
    expect((await request(second.path, 'POST', owner, rotate)).status).toBe(409);
    const rotated = await load(rotate);
    expect(rotated.links[0].path).not.toEqual('/i/' + invoice.publicId);
    expect((await request(path, 'POST', owner, rotate)).status).toBe(409);
    const statementPath = await publish(account.id);
    const all = { action: 'revoke-all', expectedVersion: rotated.version };
    expect((await request(path, 'POST', owner, all)).status).toBe(409);
    const one = await load({ action: 'revoke', expectedVersion: rotated.links[0].version });
    expect(one.links.find(row => row.kind === 'invoice')).toMatchObject({ state: 'revoked', path: null });
    const shown = (await (await request(statementPath)).json()).data;
    expect(shown.groups[0]).toMatchObject({ remaining: 50000, invoices: [{ publicId: null, remaining: 50000 }] });
    const closed = await load({ action: 'revoke-all', expectedVersion: one.version });
    expect(closed.links.every(row => !row.path && row.state === 'revoked')).toBe(true);
    expect((await request(statementPath)).status).toBe(404);
    const legacy = '/customers/' + account.id + '/statement-link';
    expect((await (await request(legacy, 'GET', owner)).json()).data).toEqual({ publicId: null });
    const replacement = await publish(account.id);
    expect(replacement).not.toBe(statementPath);
    expect((await request(statementPath)).status).toBe(404);
    expect(await db.invoice.findUnique({ where: { id: foreign.id } })).toMatchObject({ accessRevokedAt: null });
  });

  it('rotates, expires and revokes return proofs without erasing the amounts or leaking bearer links', async () => {
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    const returns = new SalesReturnsService(db, new AuditService(db));
    const account = await customer('Retur');
    const invoice = await issue(account.id, 'INV-RETUR', 500n);
    const { path, load } = access(account.id);
    const before = await load();
    const salesReturn = {
      publicId: 'abcd'.repeat(8), requestId: 'request-return', payloadHash: 'private-hash', businessId,
      invoiceId: invoice.id, returnNumber: 'RET-1', currencyCode: 'IDR', total: 250n, creditAmount: 200n,
      refundAmount: 50n, remainingAfter: 0n, actorId: 'private-actor', refundMethod: 'cash', reason: 'private-note',
    };
    const proof = await db.salesReturn.create({ data: salesReturn });
    // A malformed historic tenant reference must not expose a foreign proof.
    const foreign = await db.salesReturn.create({ data: {
      ...salesReturn, businessId: otherBusinessId, publicId: 'ef01'.repeat(8), requestId: 'foreign-return',
    } });
    const getRow = (view: Inventory) => view.links.find(row => row.kind === 'return')!;
    const visibleReturns = async () => (await invoices.findByPublicId(invoice.publicId)).salesReturns;
    const amounts = { returnNumber: 'RET-1', total: 250, creditAmount: 200, refundAmount: 50, createdAt: proof.createdAt };
    expect(await visibleReturns()).toEqual([{ ...amounts, publicId: proof.publicId }]);
    const document = await returns.publicProof(proof.publicId);
    expect(document).toMatchObject({ ...amounts, invoicePublicId: invoice.publicId });
    expect(JSON.stringify(document)).not.toContain('private-');
    await expect(returns.publicProof(foreign.publicId)).rejects.toMatchObject({ status: 404 });
    expect((await request(path, 'POST', owner, { action: 'revoke-all', expectedVersion: before.version })).status).toBe(409);
    const initial = await load();
    expect(initial.links).toHaveLength(2);
    const first = getRow(initial);
    expect(first).toMatchObject({ label: 'RET-1', path: '/retur/' + proof.publicId, canRotate: true, state: 'active' });
    const expiresAt = new Date(Date.now() + 60000).toISOString();
    const scheduled = getRow(await load({ action: 'expire', expectedVersion: first.version, expiresAt }));
    expect(scheduled).toMatchObject({ expiresAt, state: 'active', path: first.path });
    await db.salesReturn.update({ where: { id: proof.id }, data: { accessExpiresAt: new Date(0) } });
    const expired = getRow(await load());
    expect(expired).toMatchObject({ state: 'expired', path: null });
    expect(await visibleReturns()).toEqual([{ ...amounts, publicId: null }]);
    await expect(returns.publicProof(proof.publicId)).rejects.toMatchObject({ status: 404 });
    const rotated = getRow(await load({ action: 'rotate', expectedVersion: expired.version }));
    expect(rotated.path).toMatch(/^\/retur\/[a-f0-9]{32}$/);
    expect(rotated.path).not.toBe(first.path);
    const replacement = rotated.path!.split('/').pop()!;
    expect(await visibleReturns()).toEqual([{ ...amounts, publicId: replacement }]);
    await expect(returns.publicProof(proof.publicId)).rejects.toMatchObject({ status: 404 });
    expect(await returns.publicProof(replacement)).toEqual(document);
    const revoked = getRow(await load({ action: 'revoke', expectedVersion: rotated.version }));
    expect(revoked).toMatchObject({ state: 'revoked', path: null });
    expect(await visibleReturns()).toEqual([{ ...amounts, publicId: null }]);
    await expect(returns.publicProof(replacement)).rejects.toMatchObject({ status: 404 });
    const restored = await load({ action: 'rotate', expectedVersion: revoked.version });
    const restoredToken = getRow(restored).path!.split('/').pop()!;
    const invoiceLink = restored.links.find(row => row.kind === 'invoice')!;
    const invoiceClosed = await load({ action: 'revoke', expectedVersion: invoiceLink.version });
    expect(await returns.publicProof(restoredToken)).toEqual({ ...document, invoicePublicId: null });
    const closed = await load({ action: 'revoke-all', expectedVersion: invoiceClosed.version });
    expect(getRow(closed)).toMatchObject({ state: 'revoked', path: null });
    await expect(returns.publicProof(restoredToken)).rejects.toMatchObject({ status: 404 });
    expect(await db.salesReturn.findUnique({ where: { id: proof.id } })).toMatchObject({
      accessRevokedAt: expect.any(Date), returnNumber: proof.returnNumber, total: 250n, refundAmount: 50n, creditAmount: 200n,
    });
    expect(await db.salesReturn.findUnique({ where: { id: foreign.id } })).toMatchObject({ accessRevokedAt: null });
    const logs = await db.auditLog.findMany({ where: { resourceId: account.id } });
    expect(JSON.stringify(logs)).not.toContain(proof.publicId);
    expect(JSON.stringify(logs)).not.toContain(replacement);
  });

  it('keeps cancelled and superseded return archives separate from link access and the live invoice', async () => {
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    const returns = new SalesReturnsService(db, new AuditService(db));
    const account = await customer('Arsip retur');
    const invoice = await issue(account.id, 'INV-ARSIP', 500n);
    const { path, load } = access(account.id);
    const row = (view: Inventory, label: string) => view.links.find(link => link.label === label)!;
    const data = {
      businessId, invoiceId: invoice.id, currencyCode: 'IDR', payloadHash: 'private-hash', actorId: 'private-actor',
      reason: 'private-note', total: 300n, creditAmount: 300n, refundAmount: 0n, remainingAfter: 200n,
    };
    const original = await db.salesReturn.create({ data: {
      ...data, returnNumber: 'RET-ORIG', requestId: 'request-original', publicId: '1234'.repeat(8),
    } });
    const before = row(await load(), original.returnNumber);
    expect(before.returnStatus).toBe('active');
    const replacement = await db.salesReturn.create({ data: {
      ...data, returnNumber: 'RET-NEW', requestId: 'request-new', publicId: '4567'.repeat(8),
      total: 100n, creditAmount: 100n, remainingAfter: 400n,
    } });
    const reversal = { reversedAt: new Date(), reversalReason: 'private-reason', reversedBy: 'private-owner' };
    await db.salesReturn.update({ where: { id: original.id }, data: { ...reversal, replacementId: replacement.id } });
    const updated = await load();
    const corrected = row(updated, original.returnNumber);
    expect(corrected).toMatchObject({ returnStatus: 'corrected', state: 'active', path: '/retur/' + original.publicId });
    expect((await request(path, 'POST', owner, { action: 'revoke', expectedVersion: before.version })).status).toBe(409);
    expect((await invoices.findByPublicId(invoice.publicId)).salesReturns).toMatchObject([
      { publicId: replacement.publicId, returnNumber: replacement.returnNumber, total: 100 },
    ]);
    const archive = await returns.publicProof(original.publicId);
    expect(archive).toMatchObject({ status: 'corrected', total: 300, remainingAfter: 200, replacementNumber: replacement.returnNumber });
    expect(JSON.stringify(archive)).not.toContain(replacement.publicId);
    expect(JSON.stringify(archive)).not.toContain('private-');
    await db.salesReturn.update({ where: { id: replacement.id }, data: reversal });
    const cancelled = row(await load(), replacement.returnNumber);
    expect(cancelled).toMatchObject({ returnStatus: 'cancelled', state: 'active', path: '/retur/' + replacement.publicId });
    expect(await returns.publicProof(replacement.publicId)).toMatchObject({ status: 'cancelled', total: 100, replacementNumber: null });
    expect((await invoices.findByPublicId(invoice.publicId)).salesReturns).toEqual([]);
    const revoked = await load({ action: 'revoke', expectedVersion: corrected.version });
    expect(row(revoked, original.returnNumber)).toMatchObject({ returnStatus: 'corrected', state: 'revoked', path: null });
    await expect(returns.publicProof(original.publicId)).rejects.toMatchObject({ status: 404 });
    const rotated = await load({ action: 'rotate', expectedVersion: cancelled.version });
    const current = row(rotated, replacement.returnNumber);
    expect(current).toMatchObject({ returnStatus: 'cancelled', state: 'active' });
    await expect(returns.publicProof(replacement.publicId)).rejects.toMatchObject({ status: 404 });
    expect(await returns.publicProof(current.path!.split('/').pop()!)).toMatchObject({ status: 'cancelled' });
    const closed = await load({ action: 'revoke-all', expectedVersion: rotated.version });
    expect(closed.links.every(link => link.path === null)).toBe(true);
  });

  it('enforces access deadlines, requires a new token after expiry and keeps legacy statement controls safe', async () => {
    const account = await customer('Tanggal');
    const initialPath = await publish(account.id);
    const { path, load } = access(account.id);
    const statement = '/customers/' + account.id + '/statement-link';
    const [first] = (await load()).links;
    for (const expiresAt of [undefined, '2020-01-01T12:00:00Z', '2030-02-30T17:00:00Z', '2100-01-01']) {
      const response = await request(path, 'POST', owner, { action: 'expire', expectedVersion: first.version, expiresAt });
      expect(response.status).toBe(400);
    }
    const expiresAt = new Date(Date.now() + 60000).toISOString();
    const [scheduled] = (await load({ action: 'expire', expectedVersion: first.version, expiresAt })).links;
    expect(scheduled).toMatchObject({ expiresAt, state: 'active', path: first.path });
    expect((await (await request(statement, 'GET', owner)).json()).data.expiresAt).toBe(expiresAt);
    expect((await (await request(statement, 'POST', owner)).json()).data.expiresAt).toBe(expiresAt);
    await db.customerStatementLink.update({ where: { customerId: account.id }, data: { accessExpiresAt: new Date(0) } });
    expect((await request(initialPath)).status).toBe(404);
    expect((await (await request(statement, 'GET', owner)).json()).data).toEqual({ publicId: null });
    const [expired] = (await load()).links;
    expect(expired).toMatchObject({ state: 'expired', path: null });
    expect((await request(path, 'POST', owner, { action: 'expire', expectedVersion: expired.version, expiresAt: null })).status).toBe(409);
    const [fresh] = (await load({ action: 'rotate', expectedVersion: expired.version })).links;
    expect(fresh.path).not.toBe(first.path);
    expect(fresh.expiresAt).toBeNull();
    expect((await request(initialPath)).status).toBe(404);
    expect((await request(statement, 'DELETE', owner, { expectedPublicId: initialPath.split('/').pop() })).status).toBe(409);
    expect((await load()).links[0].path).toBe(fresh.path);
    await db.customerStatementLink.update({ where: { customerId: account.id }, data: { accessExpiresAt: new Date(0) } });
    const replacement = await publish(account.id);
    expect(replacement).not.toBe('/statements/public/' + fresh.path!.split('/').pop());
    expect((await request(replacement)).status).toBe(200);
  });

  it('preserves receipt numbers and paid checkout accounting when rotating and revoking customer access', async () => {
    const account = await customer('Cicilan');
    const invoice = await issue(account.id, 'LINK-2', 50000n, 'IDR', 'partial');
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'test' } });
    const checkout = await db.paymentLink.create({ data: {
      invoiceId: invoice.id, configId: config.id, amount: 20000n, expiresAt: date, paidAt: date, status: 'PAID',
      paymentUrl: 'https://example.test/pay',
    } });
    const payment = await db.payment.create({ data: {
      invoiceId: invoice.id, gatewayLinkId: checkout.id, date, amount: 20000n, method: 'transfer', currencyCode: 'IDR',
    } });
    const business = await db.business.findUniqueOrThrow({ where: { id: businessId } });
    const archived = await db.cancelledPayment.create({ data: {
      id: 'cancelled', invoiceId: invoice.id, receiptPublicId: 'a'.repeat(32), date, amount: 10000n, method: 'cash', currencyCode: 'IDR',
      createdAt: date, receiptInvoiceNumber: invoice.invoiceNumber, receiptBusinessName: business.name,
      receiptCustomerName: account.name, cancelledByUserId: business.userId, cancelledBy: 'Owner',
    } });
    const { path, load } = access(account.id);
    let view = await load();
    const pay = view.links.find(row => row.kind === 'checkout')!;
    expect(pay).toMatchObject({ canRotate: false, path: '/pay/' + checkout.id, state: 'active' });
    expect((await request(path, 'POST', owner, { action: 'rotate', expectedVersion: pay.version })).status).toBe(409);
    view = await load({ action: 'expire', expectedVersion: pay.version, expiresAt: new Date(Date.now() + 60000).toISOString() });
    for (const prior of [payment, archived]) {
      const label = receiptNumber(prior.receiptPublicId);
      let previous = '/r/' + prior.receiptPublicId;
      for (let rotation = 0; rotation < 2; rotation++) {
        const row = view.links.find(link => link.label === label)!;
        expect(row).toMatchObject({ cancelled: prior.id === archived.id, path: previous });
        view = await load({ action: 'rotate', expectedVersion: row.version });
        const next = view.links.find(link => link.label === label)!;
        expect(next.path).toMatch(/^\/r\/[a-f0-9]{32}$/);
        expect(next.path).not.toBe(previous);
        previous = next.path!;
      }
    }
    const after = await load({ action: 'revoke-all', expectedVersion: view.version });
    expect(after.links).toHaveLength(4);
    expect(after.links.every(link => link.state === 'revoked' && !link.path)).toBe(true);
    expect(await db.paymentLink.findUnique({ where: { id: checkout.id } })).toMatchObject({ status: 'PAID', paidAt: date, expiresAt: date });
    expect(await db.payment.findUnique({ where: { id: payment.id } })).toMatchObject({
      amount: payment.amount, gatewayLinkId: checkout.id, originalReceiptNumber: receiptNumber(payment.receiptPublicId),
    });
    expect(await db.invoice.findUnique({ where: { id: invoice.id } })).toMatchObject({ total: invoice.total, status: 'partial' });
    const audit = JSON.stringify(await db.auditLog.findMany({ where: { resourceId: account.id } }));
    for (const token of [payment.receiptPublicId, archived.receiptPublicId, checkout.id, invoice.publicId]) expect(audit).not.toContain(token);
  });

  it('retains a customer decision through quote rotation and scopes prior versions to the original customer', async () => {
    const account = await customer('Pemesan');
    const later = await customer('Pengganti');
    const quote = await db.quotation.create({ data: {
      businessId, customerId: account.id, quotationNumber: 'Q-APPROVED', issueDate: date, validUntil: new Date('2100-01-01'),
    } });
    const token = 'A'.repeat(43);
    await db.quotationApprovalLink.create({ data: {
      quotationId: quote.id, publicId: token, contentVersion: 0, sharedCustomerId: account.id,
      snapshot: JSON.stringify({ validUntil: '2100-01-01', customerName: account.name }),
    } });
    await decidePublicQuotation(db, token, 'accepted');
    const { path, load } = access(account.id);
    const [first] = (await load()).links;
    const deadline = new Date(Date.now() + 60000);
    const [rotated] = (await load({ action: 'rotate', expectedVersion: first.version, expiresAt: deadline.toISOString() })).links;
    const active = rotated.path!.split('/').pop()!;
    await expect(readPublicQuotation(db, token)).rejects.toMatchObject({ status: 404 });
    await expect(readPublicQuotation(db, active)).resolves.toMatchObject({ decision: 'accepted', state: 'accepted' });
    await expect(readPublicQuotation(db, active, deadline)).rejects.toMatchObject({ status: 404 });
    await expect(recordQuotationOpen(db, active, deadline)).rejects.toMatchObject({ status: 404 });
    await expect(decidePublicQuotation(db, active, 'accepted', deadline)).rejects.toMatchObject({ status: 404 });
    await db.quotation.update({ where: { id: quote.id }, data: { customerId: later.id, contentVersion: 1 } });
    expect((await access(later.id).load()).links).toHaveLength(0);
    const current = await load();
    expect(current.links[0].canRotate).toBe(false);
    expect((await request(path, 'POST', owner, { action: 'rotate', expectedVersion: current.links[0].version })).status).toBe(409);
    await load({ action: 'revoke-all', expectedVersion: current.version });
    await expect(readPublicQuotation(db, active)).rejects.toMatchObject({ status: 404 });
    expect(await db.quotationApprovalLink.findUnique({ where: { publicId: active } })).toMatchObject({ decision: 'accepted' });
  });
});
