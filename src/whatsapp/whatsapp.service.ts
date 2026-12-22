import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BaileysAdapter } from './adapters/baileys.adapter';
import { invoiceBalanceRelations, getInvoiceBalance } from '../invoices/invoice-balance';
import { hasLinkAccess } from '../customers/link-access';
import { randomBytes } from 'node:crypto';
import { reminderDateRange, reminderDay, renderInvoiceReminder } from './invoice-reminder';
import { inReminderHours, reminderPlan } from './reminder-recovery';
import { Prisma, WAProvider } from '@prisma/client';

const defaultReminder =
  'Halo {customer_name},\n\nSisa tagihan invoice {invoice_number} adalah {amount}. Jatuh tempo {due_date}.\n{invoice_url}\n\nTerima kasih,\n{business_name}';

@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly baileysAdapter: BaileysAdapter,
  ) {
    this.baileysAdapter.on('receipt', (event) => {
      this.recordReceipt(event.businessId, event.messageId, event.status).catch(() =>
        this.logger.error('Failed to save a WhatsApp delivery receipt'),
      );
    });
    // Listen for connection events
    this.baileysAdapter.on('connected', ({ businessId, phoneNumber }) => {
      this.updateConnectionStatus(businessId, true, phoneNumber).catch(() =>
        this.logger.error('Failed to persist WhatsApp connection status'),
      );
    });
  }

  async onApplicationBootstrap() {
    const paired = await this.prisma.whatsAppConfig.findMany({
      where: { isConnected: true, provider: WAProvider.BAILEYS },
      select: { businessId: true },
    });
    for (const { businessId } of paired) {
      if (this.baileysAdapter.hasSavedSession(businessId)) {
        void this.baileysAdapter
          .connect(businessId)
          .catch(() => this.logger.warn('Saved WhatsApp session could not reconnect'));
      }
    }
  }

  /**
   * Start WhatsApp connection for a business
   */
  async connect(businessId: string): Promise<{ qr?: string; connected: boolean }> {
    try {
      // Ensure config exists
      await this.prisma.whatsAppConfig.upsert({
        where: { businessId },
        create: { businessId, provider: WAProvider.BAILEYS },
        update: {},
      });

      return await this.baileysAdapter.connect(businessId);
    } catch (error) {
      this.logger.error(`Failed to connect WhatsApp for business ${businessId}: ${error.message}`);
      throw new Error(`Gagal menghubungkan WhatsApp: ${error.message}`);
    }
  }

  /**
   * Get current QR code
   */
  getQRCode(businessId: string): string | null {
    return this.baileysAdapter.getQRCode(businessId);
  }

  /**
   * Get connection status
   */
  async getStatus(businessId: string): Promise<{
    isConnected: boolean;
    phoneNumber: string | null;
    provider: WAProvider;
  }> {
    const config = await this.prisma.whatsAppConfig.findUnique({
      where: { businessId },
    });

    return {
      isConnected: this.baileysAdapter.isConnected(businessId),
      phoneNumber: this.baileysAdapter.getPhoneNumber(businessId) || config?.phoneNumber || null,
      provider: config?.provider ?? WAProvider.BAILEYS,
    };
  }

  /**
   * Disconnect WhatsApp
   */
  async disconnect(businessId: string): Promise<void> {
    await this.baileysAdapter.disconnect(businessId, true);
    await this.updateConnectionStatus(businessId, false);
  }

  /**
   * Send message and log it
   */
  async sendMessage(
    businessId: string,
    phoneNumber: string,
    message: string,
  ): Promise<{ success: boolean; error?: string }> {
    return this.baileysAdapter.sendMessage(businessId, phoneNumber, message);
  }

  /**
   * Send document (e.g., PDF) via WhatsApp
   */
  async sendDocument(
    businessId: string,
    phoneNumber: string,
    document: Buffer,
    filename: string,
    caption?: string,
  ): Promise<{ success: boolean; error?: string }> {
    return this.baileysAdapter.sendDocument(businessId, phoneNumber, document, filename, caption);
  }

  private async prepareReminder(
    db: Prisma.TransactionClient,
    businessId: string,
    invoiceId: string,
    template = defaultReminder,
    now = new Date(),
  ) {
    const invoice = await db.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId, deletedAt: null } },
      include: { customer: true, business: true, currency: true, ...invoiceBalanceRelations,
        paymentLinks: { where: { pendingPayment: { processedAt: null } }, select: { id: true }, take: 1 } },
    });
    if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
    if (invoice.paymentLinks.length) throw new BadRequestException('Pembayaran sudah diterima. Tunggu pembukuan sebelum mengirim pengingat.');
    const { remaining } = getInvoiceBalance(invoice);
    if (!['sent', 'partial'].includes(invoice.status) || !remaining) {
      throw new BadRequestException('Hanya faktur terbit dengan sisa tagihan yang dapat diingatkan.');
    }
    if (!invoice.customer.phone?.trim())
      throw new BadRequestException('Nomor telepon pelanggan belum tersedia.');
    const message = renderInvoiceReminder(
      template || defaultReminder,
      { ...invoice, publicId: hasLinkAccess(invoice, now) ? invoice.publicId : null },
      remaining,
      {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      },
      now,
    );
    if (!message) throw new BadRequestException('Isi pesan pengingat kosong.');
    return {
      phoneNumber: invoice.customer.phone,
      message,
      remaining: Number(remaining),
      dueDate: invoice.dueDate,
    };
  }

  async previewReminder(businessId: string, invoiceId: string, template?: string) {
    const { phoneNumber, message, remaining } = await this.prepareReminder(
      this.prisma,
      businessId,
      invoiceId,
      template,
    );
    return { phoneNumber, message, remaining };
  }

  async sendInvoiceReminder(
    businessId: string,
    invoiceId: string,
    template?: string,
    expectedRemaining?: number,
  ) {
    try {
      const log = await this.prisma.$transaction(async (tx) => {
        const { phoneNumber, message, remaining } = await this.prepareReminder(
          tx,
          businessId,
          invoiceId,
          template,
        );
        if (expectedRemaining !== undefined && expectedRemaining !== remaining) {
          throw new ConflictException('Saldo berubah. Buka kembali pratinjau pengingat.');
        }
        return tx.reminderLog.create({
          data: {
            invoiceId,
            phoneNumber,
            message,
            providerMessageId: randomBytes(16).toString('hex').toUpperCase(),
          },
        });
      });
      return this.deliver(businessId, log);
    } catch (error) {
      if (error instanceof HttpException) return { success: false, error: error.message };
      throw error;
    }
  }

  onSenderConnected(callback: (event: { businessId: string }) => void) {
    this.baileysAdapter.on('connected', callback);
  }

  async getReminderRecovery(businessId: string, now = new Date()) {
    const today = reminderDay(now);
    const { summary } = await reminderPlan(this.prisma, businessId, now);
    const sent = await this.prisma.reminderLog.findMany({
      where: { invoice: { businessId }, occurrenceKey: { not: null }, sentAt: reminderDateRange(today) },
      select: { occurrenceKey: true },
    });
    const recoveredToday = sent.filter(row => Number(row.occurrenceKey!.split(':').at(-1)) < today).length;
    return { ...summary, connected: this.baileysAdapter.isConnected(businessId), recoveredToday };
  }

  async sendScheduledReminder(businessId: string, invoiceId: string, scheduleId: string, now: Date) {
    if (!inReminderHours(now)) return;
    try {
      const log = await this.prisma.$transaction(async (tx) => {
        // A payment, pause, newer schedule or concurrent restart can invalidate the batch.
        const [task] = (await reminderPlan(tx, businessId, now, invoiceId)).tasks;
        if (!task || task.scheduleId !== scheduleId) return null;
        const schedule = await tx.reminderSchedule.findFirst({
          where: { id: scheduleId, businessId, isActive: true },
        });
        if (!schedule) return null;
        const today = reminderDay(now);
        const { scheduledDay, occurrenceKey } = task;
        const previous = await tx.reminderLog.findUnique({ where: { occurrenceKey } });
        if (previous && (previous.status !== 'FAILED' || !previous.retryable)) return null;
        if (
          !previous &&
          (await tx.reminderLog.findFirst({
            where: {
              scheduleId,
              invoiceId,
              occurrenceKey: null,
              createdAt: reminderDateRange(scheduledDay),
            },
          }))
        )
          return null; // Preserve attempts recorded by releases before occurrence keys.
        const { phoneNumber, message, dueDate } = await this.prepareReminder(
          tx,
          businessId,
          invoiceId,
          scheduledDay === today ? schedule.template : defaultReminder,
          now,
        );
        if (reminderDay(dueDate) + schedule.triggerDays !== scheduledDay) return null;
        if (previous) {
          const claim = await tx.reminderLog.updateMany({
            where: { id: previous.id, status: 'FAILED', retryable: true },
            data: { phoneNumber, message, status: 'PENDING', retryable: false, error: null },
          });
          return claim.count ? { ...previous, phoneNumber, message } : null;
        }
        return tx.reminderLog.create({
          data: {
            scheduleId,
            invoiceId,
            phoneNumber,
            message,
            occurrenceKey,
            createdAt: now,
            providerMessageId: randomBytes(16).toString('hex').toUpperCase(),
          },
        });
      });
      if (log) await this.deliver(businessId, log, now);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return;
      if (error instanceof BadRequestException || error instanceof NotFoundException) return;
      throw error;
    }
  }

  private async deliver(
    businessId: string,
    log: { id: string; phoneNumber: string; message: string; providerMessageId: string | null },
    scheduledAt?: Date,
  ) {
    let result: { success: boolean; error?: string; retryable?: boolean; uncertain?: boolean };
    try {
      result = await this.baileysAdapter.sendMessage(
        businessId,
        log.phoneNumber,
        log.message,
        log.providerMessageId ?? undefined,
      );
    } catch {
      // Provider may have accepted the message. Avoid a second send on an uncertain outcome.
      result = { success: false, uncertain: true, error: 'Status pengiriman belum dapat dipastikan.' };
    }
    await this.prisma.reminderLog.updateMany({
      where: { id: log.id, status: 'PENDING' },
      data: {
        status: result.success ? 'SENT' : result.uncertain ? 'PENDING' : 'FAILED',
        sentAt: result.success ? scheduledAt ?? new Date() : null,
        retryable: !result.success && result.retryable === true,
        error: result.error ?? null,
      },
    });
    return { success: result.success, error: result.error };
  }

  async recordReceipt(businessId: string, messageId: string, status: 'DELIVERED' | 'READ') {
    const now = new Date();
    const where = { providerMessageId: messageId, invoice: { businessId } };
    await this.prisma.$transaction(async (tx) => {
      const previous = await tx.reminderLog.findFirst({ where });
      if (
        !previous ||
        previous.status === 'READ' ||
        (previous.status === 'DELIVERED' && status === 'DELIVERED')
      )
        return;
      await tx.reminderLog.update({
        where: { id: previous.id },
        data: {
          status,
          retryable: false,
          error: null,
          sentAt: previous.sentAt ?? now,
          deliveredAt: previous.deliveredAt ?? now,
          readAt: status === 'READ' ? now : undefined,
        },
      });
    });
  }

  /**
   * Update connection status in database
   */
  private async updateConnectionStatus(
    businessId: string,
    isConnected: boolean,
    phoneNumber?: string | null,
  ): Promise<void> {
    await this.prisma.whatsAppConfig.update({
      where: { businessId },
      data: {
        isConnected,
        phoneNumber: phoneNumber ?? undefined,
        lastSeen: isConnected ? new Date() : undefined,
      },
    });
  }

  // ===== Reminder Schedule Management =====

  async createReminderSchedule(
    businessId: string,
    triggerDays: number,
    template: string,
    isActive?: boolean,
  ) {
    return this.prisma.reminderSchedule.upsert({
      where: { businessId_triggerDays: { businessId, triggerDays } },
      create: { businessId, triggerDays, template, isActive },
      update: { template, isActive },
    });
  }

  async listReminderSchedules(businessId: string) {
    return this.prisma.reminderSchedule.findMany({
      where: { businessId },
      orderBy: { triggerDays: 'asc' },
    });
  }

  async updateReminderSchedule(
    id: string,
    businessId: string,
    data: { template?: string; isActive?: boolean; triggerDays?: number },
  ) {
    return this.prisma.reminderSchedule
      .update({
        where: { id, businessId },
        data,
      })
      .catch((error) => {
        if (error.code === 'P2002') throw new ConflictException('Jadwal pada hari tersebut sudah ada.');
        if (error.code === 'P2025') throw new NotFoundException('Jadwal tidak ditemukan.');
        throw error;
      });
  }

  async deleteReminderSchedule(id: string, businessId: string) {
    return this.prisma.reminderSchedule.delete({
      where: { id, businessId },
    });
  }

  async getReminderLogs(invoiceId: string, businessId: string) {
    return this.prisma.reminderLog.findMany({
      where: {
        invoiceId,
        invoice: { businessId },
      },
      orderBy: { createdAt: 'desc' },
    });
  }
}
