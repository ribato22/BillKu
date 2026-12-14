import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppService } from './whatsapp.service';
import { reminderDateRange, reminderDay } from './invoice-reminder';

@Injectable()
export class ReminderSchedulerService {
  private readonly logger = new Logger(ReminderSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsAppService: WhatsAppService,
  ) {}

  // The first pass is 09:00 WIB. Later passes can recover a disconnected sender on the same day.
  @Cron('0 9-17 * * *', { timeZone: 'Asia/Jakarta', waitForCompletion: true })
  async processAutoReminders(now = new Date()) {
    const schedules = await this.prisma.reminderSchedule.findMany({ where: { isActive: true } });
    for (const schedule of schedules) {
      const dueDate = reminderDateRange(reminderDay(now) - schedule.triggerDays);
      const invoices = await this.prisma.invoice.findMany({
        where: { businessId: schedule.businessId, status: { in: ['sent', 'partial'] }, dueDate,
          paymentLinks: { none: { pendingPayment: { processedAt: null } } } },
        select: { id: true },
      });
      for (const invoice of invoices) {
        try {
          await this.whatsAppService.sendScheduledReminder(schedule.businessId, invoice.id, schedule.id, now);
        } catch (error) {
          this.logger.error(
            `Reminder processing failed for invoice ${invoice.id} and schedule ${schedule.id}: ${error.message}`,
          );
        }
      }
    }
  }
}
