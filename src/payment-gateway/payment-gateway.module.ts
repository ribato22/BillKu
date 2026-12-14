import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PaymentGatewayService } from './payment-gateway.service';
import { MidtransRecovery } from './midtrans-recovery';
import { PaymentGatewayController, WebhookController, PublicPaymentController } from './payment-gateway.controller';
import { MidtransAdapter, PaymentAdapterFactory } from './adapters';

@Module({
  imports: [PrismaModule],
  controllers: [PaymentGatewayController, WebhookController, PublicPaymentController],
  providers: [
    PaymentGatewayService,
    MidtransRecovery,
    MidtransAdapter,
    PaymentAdapterFactory,
  ],
  exports: [PaymentGatewayService],
})
export class PaymentGatewayModule {}
