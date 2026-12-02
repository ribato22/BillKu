import { Module } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController, PaymentsListController, PublicReceiptController } from './payments.controller';
import { AuditModule } from '../audit/audit.module';
import { BankReconciliationService } from './bank-reconciliation.service';
import { BankReconciliationController } from './bank-reconciliation.controller';

@Module({
  imports: [AuditModule],
  providers: [PaymentsService, BankReconciliationService],
  controllers: [PaymentsController, PaymentsListController, PublicReceiptController, BankReconciliationController],
  exports: [PaymentsService],
})
export class PaymentsModule {}

