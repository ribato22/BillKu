import { Module } from '@nestjs/common';
import { ReportsService } from './reports.service';
import { ReportsController } from './reports.controller';
import { MonthlyCloseService } from './monthly-close.service';
import { ReceivablesModule } from '../receivables/receivables.module';

@Module({
  imports: [ReceivablesModule],
  providers: [ReportsService, MonthlyCloseService],
  controllers: [ReportsController],
  exports: [ReportsService],
})
export class ReportsModule {}
