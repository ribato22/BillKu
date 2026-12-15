import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { ValidationPipe } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateInvoiceDto } from './dto';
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
