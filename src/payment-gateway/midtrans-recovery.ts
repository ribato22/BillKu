import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentGatewayService } from './payment-gateway.service';

@Injectable()
export class MidtransRecovery {
  private readonly logger = new Logger(MidtransRecovery.name);
  private running = false;

  constructor(private db: PrismaService, private gateway: PaymentGatewayService) {}

  onApplicationBootstrap() {
    // Slow provider requests must not hold up the health check on a cold start.
    void this.run().catch(() => this.logger.warn('Midtrans recovery could not start'));
  }

  @Cron('*/15 * * * *', { waitForCompletion: true })
  async run(now = new Date()) {
    if (this.running) return;
    this.running = true;
    try {
      // A checkout can settle after its local expiry or an overlapping manual payment.
      const links = await this.db.paymentLink.findMany({
        where: { status: 'ACTIVE', paidAt: null, externalId: { not: null },
          config: { provider: 'MIDTRANS', isActive: true },
          expiresAt: { gte: new Date(now.getTime() - 7 * 86400000) },
          OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: new Date(now.getTime() - 15 * 60000) } }] },
        orderBy: [{ lastCheckedAt: 'asc' }, { id: 'asc' }], select: { id: true }, take: 20,
      });
      for (const link of links) {
        try {
          await this.gateway.checkSettlement(link.id, { type: 'automatic' });
        } catch {
          this.logger.warn('Midtrans check incomplete. Payment remains unconfirmed.');
        }
      }
    } finally {
      this.running = false;
    }
  }
}
