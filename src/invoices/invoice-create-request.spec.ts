import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AuditService } from '../audit/audit.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateInvoiceDto } from './dto';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoiceTemplateService } from './invoice-template.service';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';

jest.setTimeout(15000);

describe('retrying a saved invoice draft', () => {
  let dir: string, db: PrismaService, invoices: InvoicesService, api: InvoicesController;

  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-draft-'));
    const file = join(dir, 'test.db');
    const seed = new DatabaseSync(':memory:');
    try {
      const migrations = resolve('prisma/migrations');
      for (const name of readdirSync(migrations).filter(name => /^\d+_/.test(name)).sort()) {
        seed.exec(readFileSync(join(migrations, name, 'migration.sql'), 'utf8'));
      }
      await backup(seed, file);
    } finally { seed.close(); }
    db = new PrismaService({ datasourceUrl: 'file:' + file.replaceAll('\\', '/') });
    await db.currency.create({ data: { code: 'IDR', minorUnit: 0, name: 'Rupiah', symbol: 'Rp', symbolPosition: 'prefix' } });
    invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    api = new InvoicesController(invoices, null!, null!, db, new AuditService(db));
  }, 30000);
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function fixture() {
    const email = randomUUID() + '@example.test';
    const { id: businessId, userId } = await db.business.create({ data: {
      name: 'Studio', user: { create: { email, passwordHash: 'fixture' } },
    } });
    const { id: customerId } = await db.customer.create({ data: { businessId, name: 'Kedai' } });
    const draft: CreateInvoiceDto = {
      clientRequestId: randomUUID(), customerId, issueDate: '2026-12-15', dueDate: '2026-12-22',
      items: [{ description: 'Katalog', qty: 2.5, unitPrice: 500000 }],
    };
    return { user: { businessId, userId, email }, draft };
  }

  it('issues one number, draft and audit entry when two requests race and one response is lost', async () => {
    const { user, draft } = await fixture();
    const { businessId } = user;
    const [first, second] = await Promise.all([api.create(user, draft), api.create(user, {
      ...draft, clientRequestId: draft.clientRequestId!.toUpperCase(),
      items: [{ qty: 2.5, unitPrice: 500000, description: 'Katalog' }],
    })]);
    expect(second).toEqual(first);
    expect(first.data.total).toBe(1250000);
    expect(await db.invoice.count({ where: { businessId } })).toBe(1);
    expect(await db.invoiceNumberPeriod.findFirst({ where: { businessId } })).toMatchObject({ lastSequence: 1 });
    const audit = await db.auditLog.findMany({ where: { businessId } });
    expect(audit).toEqual([expect.objectContaining({ action: 'create', resource: 'invoice', resourceId: first.data.id })]);
    for (const result of [first, second, audit]) {
      expect(JSON.stringify(result)).not.toContain(draft.clientRequestId);
      expect(JSON.stringify(result)).not.toContain('payloadHash');
    }
    await invoices.update(businessId, first.data.id, { notes: 'Baru' });
    await invoices.updateStatus(businessId, first.data.id, 'sent');
    expect((await api.create(user, draft)).data).toMatchObject({ id: first.data.id, status: 'sent', notes: 'Baru' });
    expect(await db.auditLog.count({ where: { businessId } })).toBe(1);
  });

  it('rejects stale edits and publication without changing items, costs or audit history', async () => {
    const { user, draft } = await fixture();
    const { id } = (await api.create(user, draft)).data;
    const version = (await api.findOne(user, id)).data.updatedAt.toISOString();
    expect((await api.findAll(user)).data[0].updatedAt.toISOString()).toBe(version);
    const edit = { expectedUpdatedAt: version, items: [{ ...draft.items[0], qty: 3 }] };
    const { data: revised } = await api.update(user, id, edit);
    const issue = { status: 'sent' as const, expectedUpdatedAt: version };
    await expect(api.update(user, id, { ...edit, items: draft.items })).rejects.toMatchObject({ status: 409 });
    await expect(api.updateStatus(user, id, issue)).rejects.toMatchObject({ status: 409 });
    expect((await api.findOne(user, id)).data).toMatchObject({
      status: 'draft', items: [{ id: revised.items[0].id, qty: 3 }], total: 1500000, updatedAt: revised.updatedAt,
    });
    expect(await db.invoiceCostSnapshot.count({ where: { invoiceId: id } })).toBe(0);
    const publish = { ...issue, expectedUpdatedAt: revised.updatedAt.toISOString() };
    const { data: sent } = await api.updateStatus(user, id, publish);
    expect(sent.status).toBe('sent');
    expect(sent.updatedAt.getTime()).toBeGreaterThan(revised.updatedAt.getTime());
    const stale = { ...edit, expectedUpdatedAt: publish.expectedUpdatedAt };
    await expect(api.update(user, id, stale)).rejects.toMatchObject({ status: 409 });
    expect(await db.auditLog.count({ where: { resourceId: id } })).toBe(3);
  });

  it('accepts only one concurrent edit and advances the version even if the clock moves backwards', async () => {
    const { user, draft } = await fixture();
    const { id } = (await api.create(user, draft)).data;
    const updatedAt = new Date('2099-01-01T00:00:00.000Z');
    await db.invoice.update({ where: { id }, data: { updatedAt } });
    const attempts = await Promise.allSettled(['A', 'B'].map(notes => {
      const edit = { notes, expectedUpdatedAt: updatedAt.toISOString() };
      return api.update(user, id, edit);
    }));
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    const current = (await api.findOne(user, id)).data;
    expect(current.updatedAt.getTime()).toBeGreaterThan(updatedAt.getTime());
  });

  it('returns a distinct HTTP conflict for stale edits and zero-value settlement', async () => {
    const module = await Test.createTestingModule({ controllers: [InvoicesController], providers: [
      JwtStrategy, AuditService, { provide: PrismaService, useValue: db }, { provide: InvoicesService, useValue: invoices },
      { provide: InvoicePdfService, useValue: {} }, { provide: InvoiceTemplateService, useValue: {} },
    ] }).compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true } }));
    try {
      await app.listen(0, '127.0.0.1');
      const { user, draft } = await fixture();
      const { id } = (await api.create(user, { ...draft, items: [{ ...draft.items[0], unitPrice: 0 }] })).data;
      const token = new JwtService({ secret: getJwtSecret() }).sign({
        sub: user.userId, businessId: user.businessId, sessionVersion: 0, type: 'access',
      });
      const url = (await app.getUrl()) + '/invoices/' + id;
      const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
      const patch = (path: string, body: object) => fetch(url + path, { method: 'PATCH', headers, body: JSON.stringify(body) });
      const original = (await (await fetch(url, { headers })).json()).data.updatedAt;
      const revised = await patch('', { notes: 'Katalog' }); // Older clients can omit the timestamp.
      expect(revised.status).toBe(200);
      const current = (await revised.json()).data.updatedAt;
      for (const path of ['', '/status']) {
        const input = path ? { status: 'paid' } : { notes: 'Versi lama' };
        for (const expectedUpdatedAt of [null, '', '2026-12-15', 'invalid']) {
          expect((await patch(path, { ...input, expectedUpdatedAt })).status).toBe(400);
        }
        const stale = await patch(path, { ...input, expectedUpdatedAt: original });
        expect(stale.status).toBe(409);
        expect(await stale.json()).toMatchObject({ code: 'INVOICE_VERSION_CONFLICT' });
      }
      expect((await patch('/status', { status: 'paid', expectedUpdatedAt: current })).status).toBe(200);
    } finally { await app.close(); }
  });

  it('rejects changed content or a deleted draft and keeps keys isolated by business', async () => {
    const { user, draft } = await fixture();
    const first = await api.create(user, draft);
    for (const edit of [{ notes: 'Revisi' }, { taxEnabled: true }, { dueDate: '2027-01-01' },
      { items: [{ ...draft.items[0], qty: 2 }] }]) {
      await expect(api.create(user, { ...draft, ...edit })).rejects.toMatchObject({ status: 409 });
    }
    const other = await fixture();
    const second = await api.create(other.user, { ...other.draft, clientRequestId: draft.clientRequestId });
    expect(second.data.id).not.toBe(first.data.id);
    await invoices.remove(user.businessId, first.data.id);
    await expect(api.create(user, draft)).rejects.toMatchObject({ status: 409 });
    expect(await db.invoice.count({ where: { businessId: user.businessId } })).toBe(0);
  });

  it('rolls back the request, number and invoice when audit fails and allows retry', async () => {
    const { user, draft } = await fixture();
    const where = { businessId: user.businessId };
    await expect(api.create({ ...user, userId: 'missing' }, draft)).rejects.toMatchObject({ code: 'P2003' });
    expect(await db.invoiceCreateRequest.count({ where })).toBe(0);
    expect(await db.invoiceNumberPeriod.count({ where })).toBe(0);
    expect(await db.invoice.count({ where })).toBe(0);
    expect((await api.create(user, draft)).data.invoiceNumber).toMatch(/-0001$/);
  });

  it('accepts old clients without a key but rejects malformed keys at the API boundary', async () => {
    const { user, draft } = await fixture();
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true } });
    const validate = (input: unknown) => pipe.transform(input, { type: 'body', metatype: CreateInvoiceDto });
    await expect(validate(draft)).resolves.toMatchObject(draft);
    for (const clientRequestId of ['invalid', null, '']) {
      await expect(validate({ ...draft, clientRequestId })).rejects.toMatchObject({ status: 400 });
    }
    delete draft.clientRequestId;
    const legacy = await validate(draft);
    const first = await api.create(user, legacy);
    expect((await api.create(user, legacy)).data.id).not.toBe(first.data.id);
  });
});
