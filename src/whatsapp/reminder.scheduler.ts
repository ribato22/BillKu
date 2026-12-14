import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppService } from './whatsapp.service';
import { inReminderHours, reminderPlan } from './reminder-recovery';

@Injectable()
export class ReminderSchedulerService {
  private readonly logger = new Logger(ReminderSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsAppService: WhatsAppService,
  ) {
    this.whatsAppService.onSenderConnected(({ businessId }) => {
      void this.processAutoReminders(undefined, businessId).catch(() => this.logger.warn('Reminder reconnect check failed'));
    });
  }

  onApplicationBootstrap() {
    // Do not delay API readiness while the provider reconnects.
    void this.processAutoReminders().catch(() => this.logger.warn('Reminder startup check failed'));
  }

  @Cron('0 9-17 * * *', { timeZone: 'Asia/Jakarta', waitForCompletion: true })
  async processAutoReminders(now?: Date, businessId?: string) {
    const started = now ?? new Date();
    if (!inReminderHours(started)) return;
    const businesses = await this.prisma.reminderSchedule.findMany({
      where: { businessId, isActive: true }, distinct: ['businessId'], select: { businessId: true },
    });
    for (const business of businesses) {
      const { tasks } = await reminderPlan(this.prisma, business.businessId, started);
      for (const task of tasks) {
        try {
          await this.whatsAppService.sendScheduledReminder(business.businessId, task.invoiceId, task.scheduleId, now ?? new Date());
        } catch (error) {
          this.logger.error(`Reminder failed for invoice ${task.invoiceId} and schedule ${task.scheduleId}: ${error.name}`);
        }
      }
    }
  }
}
