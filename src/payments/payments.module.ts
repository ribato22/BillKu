import { Module } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController, PaymentsListController, PublicReceiptController } from './payments.controller';
import { BankReconciliationService } from './bank-reconciliation.service';
import { BankReconciliationController } from './bank-reconciliation.controller';
import { CustomerBalanceService } from './customer-balance.service';
import { CustomerBalanceController } from './customer-balance.controller';

@Module({
  providers: [PaymentsService, BankReconciliationService, CustomerBalanceService],
  controllers: [PaymentsController, PaymentsListController, PublicReceiptController, BankReconciliationController, CustomerBalanceController],
  exports: [PaymentsService],
})
export class PaymentsModule {}

