import { Module } from '@nestjs/common';
import { CustomersService } from './customers.service';
import { CustomerImportController } from '../catalog-import/catalog-import.controller';
import { CatalogImportService } from '../catalog-import/catalog-import.service';
import { CustomersController } from './customers.controller';
import { AuditModule } from '../audit/audit.module';
import { CustomerStatementLinksController, PublicStatementsController } from './customer-statements.controller';
import { CustomerStatementsService } from './customer-statements.service';
import { CustomerLinksController } from './customer-links.controller';
import { CustomerLinksService } from './customer-links.service';

@Module({
  imports: [AuditModule],
  providers: [CustomersService, CustomerStatementsService, CustomerLinksService, CatalogImportService],
  controllers: [CustomersController, CustomerImportController, CustomerStatementLinksController, CustomerLinksController, PublicStatementsController],
  exports: [CustomersService],
})
export class CustomersModule {}

