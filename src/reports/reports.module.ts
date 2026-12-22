import { Module } from '@nestjs/common';
import { ReportsService } from './reports.service';
import { ReportsController } from './reports.controller';
import { MonthlyCloseService } from './monthly-close.service';
import { OpeningBalancesService } from './opening-balances.service';
import { InternalTransfersService } from './internal-transfers.service';
import { CashCountsService } from './cash-counts.service';
import { ReceivablesModule } from '../receivables/receivables.module';

@Module({
  imports: [ReceivablesModule],
  providers: [ReportsService, MonthlyCloseService, OpeningBalancesService, InternalTransfersService, CashCountsService],
  controllers: [ReportsController],
  exports: [ReportsService],
})
export class ReportsModule {}
