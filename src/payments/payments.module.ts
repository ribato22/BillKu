import { Module } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController, PaymentsListController, PublicReceiptController } from './payments.controller';
import { BankReconciliationService } from './bank-reconciliation.service';
import { BankReconciliationController } from './bank-reconciliation.controller';

@Module({
  providers: [PaymentsService, BankReconciliationService],
  controllers: [PaymentsController, PaymentsListController, PublicReceiptController, BankReconciliationController],
  exports: [PaymentsService],
})
export class PaymentsModule {}

