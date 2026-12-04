import { Module } from '@nestjs/common';
import { CustomersService } from './customers.service';
import { CustomerImportController } from '../catalog-import/catalog-import.controller';
import { CatalogImportService } from '../catalog-import/catalog-import.service';
import { CustomersController } from './customers.controller';
import { AuditModule } from '../audit/audit.module';
import { CustomerStatementLinksController, PublicStatementsController } from './customer-statements.controller';
import { CustomerStatementsService } from './customer-statements.service';

@Module({
  imports: [AuditModule],
  providers: [CustomersService, CustomerStatementsService, CatalogImportService],
  controllers: [CustomersController, CustomerImportController, CustomerStatementLinksController, PublicStatementsController],
  exports: [CustomersService],
})
export class CustomersModule {}

