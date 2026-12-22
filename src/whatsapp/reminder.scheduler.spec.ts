import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { RemindersService } from '../reminders/reminders.service';
import { BaileysAdapter } from './adapters/baileys.adapter';
import { WhatsAppService } from './whatsapp.service';
import { ReminderSchedulerService } from './reminder.scheduler';
import { reminderDay } from './invoice-reminder';

jest.mock('./adapters/baileys.adapter', () => ({ BaileysAdapter: class {} }));

describe('invoice reminders', () => {
  const now = new Date('2026-12-03T02:00:00Z'); // 09:00 WIB
  let db: PrismaService, directory: string, businessId: string, customerId: string;
  let api: WhatsAppService, scheduler: ReminderSchedulerService;
  const sender = Object.assign(new EventEmitter(), {
    sendMessage: jest.fn(),
    isConnected: (): boolean => false,
    getPhoneNumber: () => null,
  });
  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-reminders-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl },
      stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({
      data: { code: 'IDR', name: 'Rupiah', minorUnit: 0, symbol: 'Rp', symbolPosition: 'prefix' },
    });
    api = new WhatsAppService(db, sender as unknown as BaileysAdapter);
    scheduler = new ReminderSchedulerService(db, api);
  }, 30000);
  beforeEach(async () => {
    await db.reminderSchedule.updateMany({ data: { isActive: false } });
    sender.sendMessage.mockReset().mockResolvedValue({ success: true });
    const business = await db.business.create({
      data: {
        name: 'Toko',
        user: { create: { email: crypto.randomUUID() + '@example.test', passwordHash: 'test' } },
      },
    });
    businessId = business.id;
    customerId = (await db.customer.create({ data: { businessId, name: 'Ibu', phone: '0800000000' } })).id;
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  async function invoice(day: number, status: 'draft' | 'sent' | 'partial' | 'paid' = 'sent') {
    return db.invoice.create({
      data: {
        businessId,
        customerId,
        invoiceNumber: crypto.randomUUID(),
        publicId: crypto.randomUUID(),
        currencyCode: 'IDR',
        currencyMinorUnit: 0,
        status,
        total: 1000000n,
        issueDate: new Date('2026-11-01'),
        dueDate: new Date(Date.UTC(2026, 11, day)),
      },
    });
  }
  // Supplying an instant also makes clock boundaries testable independently of machine timezone.
  const run = (at = now) => scheduler.processAutoReminders(at);

  describe('automatic recovery after a sleeping API', () => {
    const createdAt = new Date('2026-11-01T00:00:00Z');
    const original = new Date('2026-12-02T02:00:00Z');
    const recovery = (at = now) => api.getReminderRecovery(businessId, at);
    const schedule = (triggerDays: number, updatedAt = createdAt) => db.reminderSchedule.create({
      data: { businessId, triggerDays, template: 'H' + triggerDays + ' {amount}', createdAt, updatedAt },
    });
    async function oldInvoice(day: number, options: { createdAt?: Date; issueDate?: Date } = {}) {
      const doc = await invoice(day);
      return db.invoice.update({ where: { id: doc.id }, data: { createdAt, updatedAt: createdAt, ...options } });
    }
    beforeEach(() => { jest.spyOn(sender, 'isConnected').mockReturnValue(true); });
    afterEach(() => { jest.restoreAllMocks(); });

    it('checks all active schedules at bootstrap and only the reconnecting business when the sender returns', () => {
      let reconnect!: (event: { businessId: string }) => void;
      jest.spyOn(api, 'onSenderConnected').mockImplementation(callback => { reconnect = callback; });
      const restarted = new ReminderSchedulerService(db, api);
      const check = jest.spyOn(restarted, 'processAutoReminders').mockResolvedValue(undefined);
      restarted.onApplicationBootstrap();
      reconnect({ businessId });
      expect(check.mock.calls).toEqual([[], [undefined, businessId]]);
    });

    it('excludes archived customers when recovering missed reminders', async () => {
      await oldInvoice(5);
      await schedule(-3);
      expect(await recovery()).toMatchObject({ waiting: 1 });
      await db.customer.update({ where: { id: customerId }, data: { deletedAt: now } });
      expect(await recovery()).toMatchObject({ waiting: 0, missed: 0 });
      await run();
      expect(sender.sendMessage).not.toHaveBeenCalled();
    });

    it('waits for working hours, uses the current installment balance and claims the original day once across restarts', async () => {
      const doc = await oldInvoice(5);
      const task = await schedule(-3);
      await run(new Date('2026-12-02T11:00:00Z')); // 18:00 WIB
      await run(new Date('2026-12-03T01:59:59.999Z')); // 08:59 WIB
      expect(sender.sendMessage).not.toHaveBeenCalled();
      expect(await recovery()).toMatchObject({
        activeSchedules: 1, connected: true, waiting: 1, missed: 1, recoveredToday: 0, uncertain: 0,
      });
      await db.payment.create({ data: { invoiceId: doc.id, date: now, amount: 400000n, currencyCode: 'IDR', method: 'cash' } });
      await db.invoice.update({ where: { id: doc.id }, data: { status: 'partial' } });
      const restarted = new ReminderSchedulerService(db, api);
      await Promise.all([run(), restarted.processAutoReminders(now)]);
      await new ReminderSchedulerService(db, api).processAutoReminders(now);
      expect(sender.sendMessage).toHaveBeenCalledTimes(1);
      const message = sender.sendMessage.mock.calls[0][2];
      expect(message).toContain(doc.invoiceNumber);
      expect(message).toContain('Rp600.000');
      expect(message).toContain('5 Desember 2026');
      expect(message).not.toContain('H-3');
      expect(await db.reminderLog.findMany({ where: { invoiceId: doc.id } })).toMatchObject([{
        occurrenceKey: [task.id, doc.id, reminderDay(original)].join(':'), status: 'SENT',
      }]);
      expect(await recovery()).toMatchObject({ waiting: 0, missed: 0, recoveredToday: 1, uncertain: 0 });
    });

    it('chooses the latest eligible occurrence for each invoice and never falls back to an older alert', async () => {
      const missed = await oldInvoice(4);
      const today = await oldInvoice(5);
      await schedule(-3);
      const last = await schedule(-2);
      const end = new Date('2026-12-03T10:59:59.999Z');
      expect(await recovery(end)).toMatchObject({ activeSchedules: 2, waiting: 2, missed: 1 });
      await run(end);
      await run(end);
      expect(sender.sendMessage).toHaveBeenCalledTimes(2);
      for (const [doc, day] of [[missed, original], [today, now]] as const) {
        expect(await db.reminderLog.findMany({ where: { invoiceId: doc.id } })).toMatchObject([{
          scheduleId: last.id, occurrenceKey: [last.id, doc.id, reminderDay(day)].join(':'), status: 'SENT',
        }]);
      }
      expect(sender.sendMessage.mock.calls.map(call => call[2])).toContain('H-2 Rp1.000.000');
      expect(await recovery(end)).toMatchObject({ waiting: 0, missed: 0, recoveredToday: 1 });
    });

    it('does not send stale pre-due, same-day or retroactive schedules after the intended day', async () => {
      await schedule(-3);
      await schedule(0);
      await oldInvoice(2); // Missed H0 and H-3 no longer apply.
      await oldInvoice(5, { createdAt: now });
      await oldInvoice(5, { issueDate: now });
      const today = await oldInvoice(3); // Only H0 remains relevant.
      const current = await oldInvoice(6);
      expect(await recovery()).toMatchObject({ waiting: 2, missed: 0 });
      await run();
      expect(sender.sendMessage.mock.calls.map(call => call[2]).sort()).toEqual(['H-3 Rp1.000.000', 'H0 Rp1.000.000']);
      expect(await db.reminderLog.count({ where: { invoiceId: { in: [today.id, current.id] } } })).toBe(2);
    });

    it('drops yesterday’s missed alert if the owner has edited or disabled the schedule since then', async () => {
      const task = await schedule(-3);
      await oldInvoice(5);
      expect(await recovery()).toMatchObject({ waiting: 1, missed: 1 });
      await db.reminderSchedule.update({ where: { id: task.id }, data: { template: 'Updated', updatedAt: now } });
      expect(await recovery()).toMatchObject({ activeSchedules: 1, waiting: 0, missed: 0 });
      await run();
      await db.reminderSchedule.update({ where: { id: task.id }, data: { isActive: false, updatedAt: now } });
      expect(await recovery()).toMatchObject({ activeSchedules: 0, waiting: 0, missed: 0 });
      await run();
      expect(sender.sendMessage).not.toHaveBeenCalled();
    });

    it('recovers at most seven missed days and excludes expired, paid and unposted gateway invoices', async () => {
      await schedule(1);
      const oldest = await oldInvoice(-5); // Nov 25, H+1 on Nov 26, seven days late.
      await oldInvoice(-6); // Eight days late.
      const paid = await oldInvoice(1);
      await db.invoice.update({ where: { id: paid.id }, data: { status: 'paid' } });
      const settled = await oldInvoice(1);
      await db.payment.create({ data: { invoiceId: settled.id, date: now, amount: settled.total, currencyCode: 'IDR', method: 'cash' } });
      const pending = await oldInvoice(1);
      const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
      await db.paymentLink.create({ data: { configId: config.id, invoiceId: pending.id, status: 'PAID', paymentUrl: 'fixture',
        amount: pending.total, paidAt: now, expiresAt: now, pendingPayment: { create: {
          externalId: 'fixture', amount: pending.total, paidAt: now, isSandbox: true,
        } } } });
      expect(await recovery()).toMatchObject({ waiting: 1, missed: 1 });
      await run();
      expect(sender.sendMessage).toHaveBeenCalledTimes(1);
      expect(sender.sendMessage.mock.calls[0][2]).toContain(oldest.invoiceNumber);
      expect(sender.sendMessage.mock.calls[0][2]).toContain('25 November 2026');
    });

    it('retries only a known failure on the next working day, with the same delivery id and updated message', async () => {
      const doc = await oldInvoice(5);
      await schedule(-3);
      sender.sendMessage.mockResolvedValueOnce({ success: false, retryable: true, error: 'Not connected' });
      await run(original);
      const attempt = await db.reminderLog.findFirstOrThrow({ where: { invoiceId: doc.id } });
      expect(attempt).toMatchObject({ status: 'FAILED', retryable: true });
      expect(await recovery()).toMatchObject({ waiting: 1, missed: 1, uncertain: 0 });
      await db.payment.create({ data: { invoiceId: doc.id, amount: 200000, date: now, currencyCode: 'IDR', method: 'cash' } });
      await run();
      expect(sender.sendMessage).toHaveBeenCalledTimes(2);
      expect(sender.sendMessage.mock.calls[1][2]).toContain('Rp800.000');
      expect(sender.sendMessage.mock.calls[1][3]).toBe(attempt.providerMessageId);
      expect(await db.reminderLog.findMany({ where: { invoiceId: doc.id } })).toMatchObject([{ id: attempt.id, status: 'SENT' }]);
      expect(await recovery()).toMatchObject({ waiting: 0, missed: 0, recoveredToday: 1 });
    });

    it('reports uncertain submissions without redelivery and respects pre-versioned logs', async () => {
      const task = await schedule(-3);
      for (const status of ['FAILED', 'PENDING', 'SENT'] as const) {
        const doc = await oldInvoice(5);
        await db.reminderLog.create({ data: { invoiceId: doc.id, scheduleId: task.id, createdAt: original,
          occurrenceKey: status === 'SENT' ? null : [task.id, doc.id, reminderDay(original)].join(':'),
          phoneNumber: '0800000000', message: 'previous', status, retryable: false,
          sentAt: status === 'SENT' ? original : null,
        } });
      }
      expect(await recovery()).toMatchObject({ waiting: 0, missed: 0, uncertain: 2, recoveredToday: 0 });
      await run();
      expect(sender.sendMessage).not.toHaveBeenCalled();
    });
  });

  it('suppresses manual and scheduled collection while the verified payment awaits posting', async () => {
    const doc = await invoice(6);
    const reminders = new RemindersService(db);
    await reminders.upsertTemplate(businessId, 'H_MINUS_3', { template: '{amount}' });
    await api.createReminderSchedule(businessId, -3, '{amount}');
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
    await db.paymentLink.create({ data: { configId: config.id, invoiceId: doc.id, status: 'PAID', paymentUrl: 'fixture',
      amount: doc.total, paidAt: now, expiresAt: now, pendingPayment: { create: {
        externalId: 'test', amount: doc.total, paidAt: now, isSandbox: true,
      } } } });
    expect(await reminders.getInvoicesDueForReminder(businessId, now)).toEqual([]);
    expect((await api.sendInvoiceReminder(businessId, doc.id)).success).toBe(false);
    await run();
    expect(sender.sendMessage).not.toHaveBeenCalled();
  });

  it('sends H-3 and H+1 using the unpaid amount and claims each occurrence once across concurrent runs', async () => {
    const upcoming = await invoice(6, 'partial'),
      overdue = await invoice(2);
    await invoice(3);
    await invoice(6, 'draft');
    await invoice(2, 'paid');
    await db.payment.create({
      data: { invoiceId: upcoming.id, date: now, amount: 400000n, currencyCode: 'IDR', method: 'cash' },
    });
    await api.createReminderSchedule(businessId, -3, 'H-3 {amount}');
    await api.createReminderSchedule(businessId, 1, 'H+1 {amount}');
    await Promise.all([run(), run()]);
    expect(sender.sendMessage.mock.calls.map((x) => x[2]).sort()).toEqual([
      'H+1 Rp1.000.000',
      'H-3 Rp600.000',
    ]);
    const logs = await db.reminderLog.findMany({ where: { invoiceId: { in: [upcoming.id, overdue.id] } } });
    expect(logs.map((log) => log.status)).toEqual(['SENT', 'SENT']);
  });
  it('retries a disconnected sender on the same Jakarta day and skips an invoice settled before retry', async () => {
    const first = await invoice(6),
      second = await invoice(6);
    await api.createReminderSchedule(businessId, -3, '{invoice_number}');
    sender.sendMessage.mockResolvedValue({
      success: false,
      retryable: true,
      error: 'WhatsApp not connected',
    });
    await run();
    expect(
      await db.reminderLog.count({ where: { invoiceId: { in: [first.id, second.id] }, status: 'FAILED' } }),
    ).toBe(2);
    await db.invoice.update({ where: { id: second.id }, data: { status: 'paid' } });
    sender.sendMessage.mockResolvedValue({ success: true });
    await run(new Date('2026-12-03T06:00:00Z'));
    await run(new Date('2026-12-03T07:00:00Z'));
    expect(sender.sendMessage).toHaveBeenCalledTimes(3);
    expect(await db.reminderLog.count({ where: { invoiceId: first.id, status: 'SENT' } })).toBe(1);
  });
  it('does not resend when an interrupted provider call has unknown delivery', async () => {
    const doc = await invoice(6);
    await api.createReminderSchedule(businessId, -3, '{amount}');
    sender.sendMessage.mockRejectedValue(new Error('unknown submission outcome'));
    await run();
    await run();
    expect(sender.sendMessage).toHaveBeenCalledTimes(1);
    expect(await db.reminderLog.findFirst({ where: { invoiceId: doc.id } })).toMatchObject({
      status: 'PENDING',
      sentAt: null,
    });
  });
  it('blocks manual collection for drafts and stale balances before contacting the sender', async () => {
    const draft = await invoice(6, 'draft'),
      doc = await invoice(2);
    const draftResult = await api.sendInvoiceReminder(businessId, draft.id);
    expect(draftResult.success).toBe(false);
    expect((await api.sendInvoiceReminder(businessId, doc.id, '{amount}', 500000)).success).toBe(false);
    expect(sender.sendMessage).not.toHaveBeenCalled();
    expect(
      (await api.sendInvoiceReminder(businessId, doc.id, '{{customer_name}} {{remaining_amount}}', 1000000))
        .success,
    ).toBe(true);
    expect(sender.sendMessage.mock.calls[0][2]).toBe('Ibu Rp1.000.000');
  });
  it('previews the issued customer portal, customer, and open balance from the stored invoice', async () => {
    const doc = await invoice(3);
    const previous = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://pilot.example.test';
    try {
      const preview = await api.previewReminder(businessId, doc.id, '{{customer_name}} {{remaining_amount}} {invoice_url}');
      expect(preview).toEqual({
        phoneNumber: '0800000000', message: 'Ibu Rp1.000.000 https://pilot.example.test/i/' + doc.publicId, remaining: 1000000,
      });
      expect(sender.sendMessage).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = previous;
    }
  });

  it('removes a closed invoice link from WhatsApp previews, manual sends and scheduled reminders without changing the balance', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, FRONTEND_URL: 'https://pilot.example.test' });
    try {
      const doc = await invoice(6);
      const template = '{amount} {invoice_url}';
      const reminders = new RemindersService(db);
      await reminders.upsertTemplate(businessId, 'H_MINUS_3', { template });
      await db.invoice.update({ where: { id: doc.id }, data: { accessRevokedAt: now } });
      expect(await api.previewReminder(businessId, doc.id, template)).toMatchObject({ message: 'Rp1.000.000' });
      expect(await reminders.getInvoicesDueForReminder(businessId, now)).toMatchObject([{ id: doc.id, publicId: null }]);
      expect((await api.sendInvoiceReminder(businessId, doc.id, template)).success).toBe(true);
      await db.invoice.update({ where: { id: doc.id }, data: { accessRevokedAt: null, accessExpiresAt: now } });
      await api.createReminderSchedule(businessId, -3, template);
      await run();
      expect(sender.sendMessage.mock.calls.map(call => call[2])).toEqual(['Rp1.000.000', 'Rp1.000.000']);
    } finally { jest.restoreAllMocks(); }
  });

  it('previews only H-3 or genuinely overdue invoices in Jakarta and returns JSON-safe values', async () => {
    const ready = await invoice(6),
      late = await invoice(2);
    await invoice(3);
    await invoice(4);
    const service = new RemindersService(db);
    await service.upsertTemplate(businessId, 'H_MINUS_3', { template: '{amount}' });
    await service.upsertTemplate(businessId, 'OVERDUE', { template: '{amount}' });
    const rows = await service.getInvoicesDueForReminder(businessId, new Date('2026-12-02T17:20:00Z'));
    expect(rows.map((row) => row.id).sort()).toEqual([ready.id, late.id].sort());
    expect(() => JSON.stringify(rows)).not.toThrow();
  });
  it('keeps provider delivery and read receipts distinct from acceptance and scopes them to the owning business', async () => {
    const doc = await invoice(3);
    await api.sendInvoiceReminder(businessId, doc.id);
    const log = await db.reminderLog.findFirstOrThrow({ where: { invoiceId: doc.id } });
    expect(log).toMatchObject({ status: 'SENT', deliveredAt: null, readAt: null });
    expect(log.providerMessageId).toEqual(sender.sendMessage.mock.calls[0][3]);
    await api.recordReceipt('other-business', log.providerMessageId!, 'DELIVERED');
    expect((await db.reminderLog.findUniqueOrThrow({ where: { id: log.id } })).status).toBe('SENT');
    await api.recordReceipt(businessId, log.providerMessageId!, 'DELIVERED');
    const delivered = await db.reminderLog.findUniqueOrThrow({ where: { id: log.id } });
    expect(delivered).toMatchObject({ status: 'DELIVERED', readAt: null });
    expect(delivered.deliveredAt).toBeInstanceOf(Date);
    await api.recordReceipt(businessId, log.providerMessageId!, 'READ');
    await api.recordReceipt(businessId, log.providerMessageId!, 'DELIVERED');
    expect(await db.reminderLog.findUniqueOrThrow({ where: { id: log.id } })).toMatchObject({
      status: 'READ',
      deliveredAt: delivered.deliveredAt,
      readAt: expect.any(Date),
    });
  });

  it('shows disconnected after a restart even if an old live-session flag is stored', async () => {
    await db.whatsAppConfig.create({ data: { businessId, isConnected: true, phoneNumber: '0800000000' } });
    expect((await api.getStatus(businessId)).isConnected).toBe(false);
  });
});
