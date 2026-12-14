import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { PrismaService } from '../prisma/prisma.service';
import { InvoicesService } from '../invoices/invoices.service';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';
import { InvoiceTemplateService } from '../invoices/invoice-template.service';
import { InvoiceTemplatesService } from '../invoice-templates/invoice-templates.service';
import { PdfService } from '../pdf/pdf.service';
import { EmailService } from './email.service';
import { NotificationsController } from './notifications.controller';
import { EmailConfigController } from './email-config.controller';
import { QuotationsService } from '../quotations/quotations.service';

jest.mock('../whatsapp/whatsapp.service', () => ({ WhatsAppService: jest.fn() }));

describe('tenant billing mail through SMTP', () => {
  const messages: string[] = [];
  const mailbox = createServer(socket => {
    let data = false, lines: string[] = [];
    const reply = (message: string) => socket.write(message + '\r\n');
    reply('220 localhost fixture');
    createInterface({ input: socket }).on('line', line => {
      if (data && line !== '.') { lines.push(line); return; }
      if (data) { messages.push(lines.join('\n')); lines = []; data = false; reply('250 accepted'); return; }
      if (line.startsWith('EHLO')) { reply('250-localhost\r\n250 AUTH PLAIN'); return; }
      if (line.startsWith('AUTH PLAIN')) { reply('235 authenticated'); return; }
      if (line === 'RCPT TO:<reject@example.test>') { reply('550 recipient refused'); return; }
      if (line === 'DATA') { data = true; reply('354 end with dot'); return; }
      if (line === 'QUIT') { socket.end('221 bye\r\n'); return; }
      reply('250 OK');
    });
  });
  const owner = { userId: 'legacy-user', businessId: 'legacy-business', email: 'owner@example.test' };
  const id = 'legacy-invoice';
  const generatePdf = jest.fn(async (_html: string) => Buffer.from('%PDF-test-fixture'));
  let dir: string, db: PrismaService, controller: NotificationsController;
  beforeAll(async () => {
    mailbox.listen(0, '127.0.0.1');
    await once(mailbox, 'listening');
    const endpoint = mailbox.address();
    if (!endpoint || typeof endpoint === 'string') throw new Error('No local SMTP port');
    dir = mkdtempSync(join(tmpdir(), 'billku-smtp-'));
    const path = join(dir, 'test.db');
    const datasourceUrl = 'file:' + path.replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    const seed = new DatabaseSync(path);
    try {
      seed.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'prefix')");
      seed.exec(readFileSync(resolve('tests/legacy-billing.sql'), 'utf8'));
      seed.exec(`INSERT INTO credit_notes (id,business_id,customer_id,invoice_id,credit_note_number,status,issue_date,total,applied_amount,updated_at)
        VALUES ('cn','legacy-business','legacy-customer','legacy-invoice','CN-1','applied',CURRENT_TIMESTAMP,25000,25000,CURRENT_TIMESTAMP)`);
    } finally { seed.close(); }
    db = new PrismaService({ datasourceUrl });
    await db.business.update({ where: { id: owner.businessId }, data: {
      smtpHost: '127.0.0.1', smtpPort: endpoint.port, smtpUser: 'fixture', smtpPass: 'fixture', smtpFrom: 'office@example.test',
    } });
    await db.customer.update({ where: { id: 'legacy-customer' }, data: { email: 'customer@example.test' } });
    const invoices = new InvoicesService(db, null!);
    const pdf = new InvoicePdfService(new InvoiceTemplatesService(db), new InvoiceTemplateService(), { generatePdf } as unknown as PdfService);
    controller = new NotificationsController(new EmailService(), invoices, pdf);
  }, 30000);
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, FRONTEND_URL: 'https://pilot.example.test', SMTP_HOST: 'invalid.test' });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await new Promise<void>(done => mailbox.close(() => done()));
    if (db) await db.$disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('sends the issued invoice PDF and overdue balance through the business relay', async () => {
    await db.invoice.update({ where: { id }, data: { dueDate: new Date(Date.now() - 2 * 86400000) } });
    const issued = await controller.sendInvoiceEmail(owner, { invoiceId: id });
    const reminder = await controller.sendReminder(owner, id);
    expect([issued.data.success, reminder.data.success]).toEqual([true, true]);
    expect(generatePdf.mock.calls[0][0]).toMatch(/Sisa tagihan[\s\S]*Rp100\.000/);
    expect(messages).toHaveLength(2);
    for (const raw of messages) {
      const message = raw.replace(/=\n/g, '');
      expect(message).toContain('customer@example.test');
      expect(message).toContain('office@example.test');
      expect(message).toContain('Sisa tagihan: Rp100.000');
      expect(message).toContain('https://pilot.example.test/i/legacy-public');
    }
    expect(messages[0]).toContain('Invoice-TEST-001.pdf');
    expect(messages[1]).not.toContain('application/pdf');
  });

  it('keeps inactive invoice URLs out of invoice email and collection reminders', async () => {
    const before = messages.length;
    try {
      for (const access of [{ accessExpiresAt: new Date(0) }, { accessExpiresAt: null, accessRevokedAt: new Date() }]) {
        await db.invoice.update({ where: { id }, data: { ...access, dueDate: new Date(Date.now() - 2 * 86400000) } });
        await expect(controller.sendInvoiceEmail(owner, { invoiceId: id })).rejects.toMatchObject({ status: 400 });
        await expect(controller.sendReminder(owner, id)).rejects.toMatchObject({ status: 400 });
      }
      expect(messages).toHaveLength(before);
    } finally {
      await db.invoice.update({ where: { id }, data: { accessExpiresAt: null, accessRevokedAt: null } });
    }
  });

  it('holds notices for drafts, closed, current, foreign and wrong-recipient invoices', async () => {
    const before = messages.length;
    await expect(controller.sendReminder({ ...owner, businessId: 'missing' }, id)).rejects.toMatchObject({ status: 404 });
    await expect(controller.sendInvoiceEmail(owner, { invoiceId: id, emailOverride: 'different@example.test' })).rejects.toMatchObject({ status: 400 });
    for (const status of ['draft', 'paid'] as const) {
      await db.invoice.update({ where: { id }, data: { status } });
      await expect(controller.sendReminder(owner, id)).rejects.toMatchObject({ status: 400 });
    }
    await db.invoice.update({ where: { id }, data: { status: 'partial', dueDate: new Date() } });
    await expect(controller.sendReminder(owner, id)).rejects.toMatchObject({ status: 400 });
    expect(messages).toHaveLength(before);
  });

  it('preserves a stored relay password and only marks quotations sent after SMTP acceptance', async () => {
    const mail = new EmailService();
    const settings = new EmailConfigController(db, mail);
    const stored = await settings.getConfig(owner);
    expect(stored.data).toMatchObject({ isConfigured: true, smtpPass: '••••••••' });
    await settings.updateConfig(owner, { smtpFrom: 'office@example.test', smtpPass: stored.data!.smtpPass });
    expect((await settings.testEmail(owner, { to: 'reject@example.test' })).success).toBe(false);
    expect((await settings.testEmail(owner, { to: 'owner@example.test' })).success).toBe(true);

    const quotes = new QuotationsService(db, { generatePdf } as unknown as PdfService, mail, null!, new InvoicesService(db, null!), null!);
    const quote = await db.quotation.create({ data: {
      businessId: owner.businessId, customerId: 'legacy-customer', quotationNumber: 'QUOTE-1',
      issueDate: new Date(), validUntil: new Date(), items: { create: { description: 'Servis <rutin>', unitPrice: 150000 } },
    } });
    await db.customer.update({ where: { id: quote.customerId }, data: { name: 'Toko <Budi>', email: 'reject@example.test' } });
    expect((await quotes.sendViaEmail(owner.businessId, quote.id)).success).toBe(false);
    expect((await db.quotation.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe('draft');
    await db.customer.update({ where: { id: quote.customerId }, data: { email: 'customer@example.test' } });
    expect((await quotes.sendViaEmail(owner.businessId, quote.id)).success).toBe(true);
    expect((await db.quotation.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe('sent');
    expect(generatePdf.mock.calls.at(-1)![0]).toContain('Servis &lt;rutin&gt;');
    expect(messages.at(-1)!.replace(/=\n/g, '')).toContain('Toko &lt;Budi&gt;');
  });
});
