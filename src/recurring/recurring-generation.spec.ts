import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RecurringFrequency } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { RecurringService } from './recurring.service';
import { AuditService } from '../audit/audit.service';

describe('recurring invoice generation', () => {
  let db: PrismaService, invoices: InvoicesService, recurring: RecurringService;
  let dir: string, businessId: string, customerId: string, userId: string;
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-recurring-'));
    const datasourceUrl = 'file:' + join(dir, 'data.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({ data: { code: 'IDR', minorUnit: 0, name: 'Rupiah', symbol: 'Rp', symbolPosition: 'prefix' } });
    invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    recurring = new RecurringService(db, invoices, new AuditService(db));
  }, 30000);
  beforeEach(async () => {
    await db.recurringInvoice.updateMany({ data: { isActive: false } });
    const business = await db.business.create({ data: {
      name: 'Toko Uji', user: { create: { email: crypto.randomUUID() + '@example.test', passwordHash: 'fixture' } },
    } });
    businessId = business.id;
    userId = business.userId;
    customerId = (await db.customer.create({ data: { name: 'Pelanggan', businessId } })).id;
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const create = (nextDueDate: string, frequency: RecurringFrequency = 'monthly') => recurring.create(businessId, {
    customerId, nextDueDate, frequency, items: [{ description: 'Langganan', unitPrice: 12500 }],
  });
  const nextDate = async (id: string) =>
    (await db.recurringInvoice.findUniqueOrThrow({ where: { id } })).nextDueDate.toISOString().slice(0, 10);

  it('reuses the original schedule after a lost response even after its first period advances', async () => {
    const input = { clientRequestId: crypto.randomUUID(), customerId, nextDueDate: '2027-04-01',
      frequency: 'monthly' as const, discountType: 'amount' as const, discountValue: 50,
      items: [{ description: 'Maintenance', qty: 1, unitPrice: 500 }] };
    const [first, second] = await Promise.all([recurring.create(businessId, input, userId), recurring.create(businessId, input, userId)]);
    expect(second.id).toBe(first.id);
    expect(await db.auditLog.count({ where: { businessId, resourceId: first.id, action: 'create' } })).toBe(1);
    expect(await recurring.creationAttempt(businessId, input.clientRequestId)).toEqual({ state: 'recorded', id: first.id });
    expect(await recurring.creationAttempt('another-business', input.clientRequestId)).toEqual({ state: 'missing' });
    const draft = await recurring.generateInvoice(first.id, businessId, input.nextDueDate, userId);
    expect(draft.total).toBe(450);
    const replay = await recurring.create(businessId, { ...input, clientRequestId: input.clientRequestId.toUpperCase() });
    expect(replay.id).toBe(first.id);
    expect(await nextDate(first.id)).toBe('2027-05-01');
    await expect(recurring.create(businessId, { ...input, discountValue: 25 })).rejects.toMatchObject({ status: 409 });
    expect(await db.recurringInvoice.count({ where: { businessId } })).toBe(1);
    expect(await db.invoice.count({ where: { businessId } })).toBe(1);
    const intentional = await recurring.create(businessId, { ...input, clientRequestId: crypto.randomUUID() });
    expect(intentional.id).not.toBe(first.id);
    await recurring.delete(first.id, businessId);
    expect(await recurring.create(businessId, input)).toMatchObject({ id: first.id, isActive: false });
  });

  it('copies the approved price and tax into every period even after the business defaults change', async () => {
    const terms = {
      customerId, nextDueDate: '2027-01-03', frequency: 'monthly' as const,
      taxEnabled: true, taxRateBps: 1100, discountType: 'percent' as const, discountValue: 10,
      items: [{ description: 'Langganan', qty: 1.5, unitPrice: 667 }],
    };
    const template = await recurring.create(businessId, terms);
    await db.business.update({ where: { id: businessId }, data: { defaultTaxEnabled: true, defaultTaxRateBps: 600 } });
    for (const date of ['2027-01-03', '2027-02-03']) {
      const draft = await recurring.generateInvoice(template.id, businessId, date, userId);
      expect(draft).toMatchObject({ subtotal: 1001, discountAmount: 100, taxAmount: 99, total: 1000 });
    }
    const free = { ...terms, discountType: 'amount' as const, discountValue: 1001 };
    const fixed = await recurring.create(businessId, free);
    expect(await recurring.generateInvoice(fixed.id, businessId, terms.nextDueDate, userId))
      .toMatchObject({ discountAmount: 1001, taxAmount: 0, total: 0 });
  });

  it('rejects unusable discounts before scheduling the first draft', async () => {
    const input = { customerId, nextDueDate: '2027-02-11', frequency: 'monthly' as const,
      items: [{ description: 'Unit', unitPrice: 1 }] };
    for (const fields of [{ discountType: 'amount', discountValue: 2 }, { discountType: 'percent', discountValue: 101 },
      { discountType: 'percent', discountValue: 0.5 }, { discountValue: 1 }, { taxEnabled: true, taxRateBps: -1 }] as const) {
      const data = { ...input, ...fields };
      await expect(recurring.create(businessId, data)).rejects.toMatchObject({ status: 400 });
    }
    expect(await db.recurringInvoice.count({ where: { businessId } })).toBe(0);
  });

  it('shares a single draft and number between two manual submissions, cron and an old-client retry', async () => {
    const date = '2027-01-31';
    const template = await create(date);
    // Hold the cron just after it has selected January's due template.
    let cronReady!: () => void, resume!: () => void;
    const ready = new Promise<void>(resolve => { cronReady = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const generate = recurring.generateInvoice.bind(recurring);
    const spy = jest.spyOn(recurring, 'generateInvoice').mockImplementationOnce(async (...args) => {
      cronReady();
      await gate;
      return generate(...args);
    });
    const cron = recurring.processAllDue(new Date(date));
    await ready;
    const [manual, again] = await Promise.all([
      recurring.generateInvoice(template.id, businessId, date, userId),
      recurring.generateInvoice(template.id, businessId, date, userId),
    ]);
    resume();
    expect(await cron).toEqual([{ recurringId: template.id, invoiceId: manual.id, status: 'success' }]);
    spy.mockRestore();
    expect(again.id).toBe(manual.id);
    expect(manual).toMatchObject({ status: 'draft', total: 12500 });
    expect((await recurring.generateInvoice(template.id, businessId)).id).toBe(manual.id);
    expect(await db.invoice.count({ where: { businessId } })).toBe(1);
    expect(await db.recurringInvoiceOccurrence.count({ where: { recurringInvoiceId: template.id } })).toBe(1);
    expect(await db.auditLog.count({ where: { businessId, resourceId: template.id, action: 'generate' } })).toBe(1);
    expect(await nextDate(template.id)).toBe('2027-02-28');
    await recurring.update(template.id, businessId, { nextDueDate: '2027-02-28' });
    await recurring.generateInvoice(template.id, businessId, '2027-02-28');
    expect(await nextDate(template.id)).toBe('2027-03-31');
    expect((await recurring.generateInvoice(template.id, businessId, date)).id).toBe(manual.id);
    expect(await db.invoice.count({ where: { businessId } })).toBe(2);
  });

  it('rolls back the draft, number and date together when writing the occurrence fails', async () => {
    const date = '2027-01-30';
    const template = await create(date);
    await db.$executeRawUnsafe("CREATE TRIGGER fail_occurrence BEFORE INSERT ON recurring_invoice_occurrences BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
    try {
      await expect(recurring.generateInvoice(template.id, businessId, date)).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_occurrence');
    }
    expect(await nextDate(template.id)).toBe(date);
    expect(await db.invoice.count({ where: { businessId } })).toBe(0);
    expect(await db.invoiceNumberPeriod.count({ where: { businessId } })).toBe(0);
    const retry = await recurring.generateInvoice(template.id, businessId, date);
    expect(retry.invoiceNumber).toMatch(/0001$/);
    await recurring.generateInvoice(template.id, businessId, '2027-02-28');
    expect(await nextDate(template.id)).toBe('2027-03-30');
  });

  it('keeps a deleted draft consumed and rejects requests against a changed or paused schedule', async () => {
    const date = '2027-01-31';
    const template = await create(date);
    const original = await recurring.generateInvoice(template.id, businessId);
    await invoices.remove(businessId, original.id);
    await expect(recurring.generateInvoice(template.id, businessId, date)).rejects.toMatchObject({ status: 409 });
    await recurring.update(template.id, businessId, { nextDueDate: '2027-02-25' });
    await expect(recurring.generateInvoice(template.id, businessId, '2027-02-28')).rejects.toMatchObject({ status: 409 });
    await recurring.delete(template.id, businessId);
    await expect(recurring.generateInvoice(template.id, businessId, '2027-02-25')).rejects.toMatchObject({ status: 409 });
    expect(await db.invoice.count({ where: { businessId } })).toBe(0);
  });

  it.each([
    ['monthly', '2028-01-29', '2028-02-29', '2028-03-29'],
    ['quarterly', '2027-01-31', '2027-04-30', '2027-07-31'],
    ['yearly', '2028-02-29', '2029-02-28', '2030-02-28'],
    ['weekly', '2027-01-31', '2027-02-07', '2027-02-14'],
  ] as const)('preserves the anchor on legacy %s schedules', async (frequency, first, second, third) => {
    const template = await create(first, frequency);
    await db.recurringInvoice.update({ where: { id: template.id }, data: { anchorDay: null } });
    await recurring.generateInvoice(template.id, businessId, first);
    expect(await nextDate(template.id)).toBe(second);
    await recurring.generateInvoice(template.id, businessId, second);
    expect(await nextDate(template.id)).toBe(third);
  });

  it('recovers only previously eligible days before 06:00 WIB, then includes today', async () => {
    const yesterday = await create('2027-01-31');
    const template = await create('2027-02-01');
    expect(await recurring.processAllDue(new Date('2027-01-31T22:59:59.999Z'))).toEqual([
      expect.objectContaining({ recurringId: yesterday.id, status: 'success' }),
    ]);
    expect(await recurring.processAllDue(new Date('2027-01-31T23:00:00Z'))).toEqual([
      expect.objectContaining({ recurringId: template.id, status: 'success' }),
    ]);
    expect(await nextDate(template.id)).toBe('2027-03-01');
  });

  it('processes all due templates and at most six missed periods per template on each wake', async () => {
    const missed = await create('2027-01-31');
    for (let index = 0; index < 25; index++) await create('2027-09-30');
    const wake = new Date('2027-09-30T05:00:00Z');
    const first = await recurring.processAllDue(wake);
    expect(first).toHaveLength(31);
    expect(first.every(event => event.status === 'success')).toBe(true);
    expect(await nextDate(missed.id)).toBe('2027-07-31');
    const history = await db.recurringInvoiceOccurrence.findMany({
      where: { recurringInvoiceId: missed.id }, orderBy: { scheduledDay: 'asc' }, include: { invoice: true },
    });
    expect(history.map(entry => entry.scheduledDay)).toEqual([
      '2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31', '2027-06-30',
    ]);
    expect(history[0].invoice).toMatchObject({
      status: 'draft', issueDate: new Date('2027-01-31'), dueDate: new Date('2027-03-02'), invoiceNumber: 'INV-202701-0001',
    });
    expect(history[1].invoice).toMatchObject({ issueDate: new Date('2027-02-28'), dueDate: new Date('2027-03-30') });
    expect(await recurring.processAllDue(wake)).toHaveLength(3);
    expect(await nextDate(missed.id)).toBe('2027-10-31');
    expect(await recurring.processAllDue(wake)).toEqual([]);
    expect(await db.payment.count({ where: { invoice: { businessId } } })).toBe(0);
  });

  it('dates an advance manual draft on the Jakarta issue day and keeps its dates on replay', async () => {
    const template = await create('2027-04-30');
    const manual = await recurring.generateInvoice(template.id, businessId, '2027-04-30', userId, new Date('2027-01-31T17:30:00Z'));
    const replay = await recurring.generateInvoice(template.id, businessId, '2027-04-30', userId, new Date('2027-05-01'));
    expect(replay.id).toBe(manual.id);
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: replay.id } });
    expect(invoice).toMatchObject({
      status: 'draft', invoiceNumber: 'INV-202702-0001', issueDate: new Date('2027-02-01'), dueDate: new Date('2027-03-03'),
    });
  });

  it('requires an explicit period for an ambiguous pre-upgrade retry on the same day', async () => {
    const template = await create('2030-02-28', 'yearly');
    await db.recurringInvoice.update({ where: { id: template.id }, data: { anchorDay: null, lastGenerated: new Date() } });
    await expect(recurring.generateInvoice(template.id, businessId)).rejects.toMatchObject({ status: 409 });
    expect(await db.invoice.count({ where: { businessId } })).toBe(0);
    const draft = await recurring.generateInvoice(template.id, businessId, '2030-02-28');
    expect(draft.status).toBe('draft');
  });

  it('returns an annual February 29 schedule to leap day after three shorter years', async () => {
    const template = await create('2028-02-29', 'yearly');
    for (const day of ['2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28']) {
      await recurring.generateInvoice(template.id, businessId, day);
    }
    expect(await nextDate(template.id)).toBe('2032-02-29');
  });
});
