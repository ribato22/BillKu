import { Module } from '@nestjs/common';
import { CustomersService } from './customers.service';
import { CustomersController } from './customers.controller';
import { AuditModule } from '../audit/audit.module';
import { CustomerStatementLinksController, PublicStatementsController } from './customer-statements.controller';
import { CustomerStatementsService } from './customer-statements.service';

@Module({
  imports: [AuditModule],
  providers: [CustomersService, CustomerStatementsService],
  controllers: [CustomersController, CustomerStatementLinksController, PublicStatementsController],
  exports: [CustomersService],
})
export class CustomersModule {}

