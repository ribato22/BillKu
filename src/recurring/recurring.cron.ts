import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { lastRecurringDay, RecurringService } from './recurring.service';

@Injectable()
export class RecurringCron implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RecurringCron.name);
  private startup?: NodeJS.Immediate;
  private active?: { day: number; done: Promise<void> };
  private stopping = false;

  constructor(private readonly recurringService: RecurringService) {}

  onApplicationBootstrap() {
    this.startup = setImmediate(() => { void this.handleDailyRecurring(); }).unref();
  }

  async onModuleDestroy() {
    this.stopping = true;
    if (this.startup) clearImmediate(this.startup);
    await this.active?.done;
  }

  @Cron('0 6 * * *', { timeZone: 'Asia/Jakarta', waitForCompletion: true })
  handleDailyRecurring(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    const now = new Date();
    const day = lastRecurringDay(now);
    if (this.active) {
      if (this.active.day >= day) return this.active.done;
      // A boot just before 06:00 may still be recovering yesterday when today's cron fires.
      return this.active.done.then(() => this.handleDailyRecurring());
    }
    const done = this.run(now).finally(() => { this.active = undefined; });
    this.active = { day, done };
    return done;
  }

  private async run(now: Date) {
    this.logger.log('Processing due recurring invoices...');
    try {
      const results = await this.recurringService.processAllDue(now);
      const successCount = results.filter((r) => r.status === 'success').length;
      const errorCount = results.filter((r) => r.status === 'error').length;
      this.logger.log(
        `Recurring invoices processed: ${successCount} success, ${errorCount} errors`,
      );
      if (errorCount > 0) {
        const errors = results.filter((r) => r.status === 'error');
        this.logger.warn('Recurring invoice errors:', errors);
      }
    } catch (error) {
      this.logger.error('Failed to process recurring invoices', error);
    }
  }
}
