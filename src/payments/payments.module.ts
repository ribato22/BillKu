import { Module } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController, PaymentsListController, PublicReceiptController } from './payments.controller';
import { BankReconciliationService } from './bank-reconciliation.service';
import { BankReconciliationController } from './bank-reconciliation.controller';
import { BankPosController } from './bank-pos.controller';
import { BankPosFeeReviewController } from './bank-pos-fee-review.controller';
import { BankPosService } from './bank-pos.service';
import { CustomerBalanceService } from './customer-balance.service';
import { CustomerBalanceController } from './customer-balance.controller';

@Module({
  providers: [PaymentsService, BankReconciliationService, BankPosService, CustomerBalanceService],
  controllers: [PaymentsController, PaymentsListController, PublicReceiptController, BankReconciliationController,
    BankPosController, BankPosFeeReviewController, CustomerBalanceController],
  exports: [PaymentsService],
})
export class PaymentsModule {}

