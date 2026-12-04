import { Module } from '@nestjs/common';
import { ProductsService } from './products.service';
import { ProductImportController } from '../catalog-import/catalog-import.controller';
import { CatalogImportService } from '../catalog-import/catalog-import.service';
import { ProductsController } from './products.controller';
import { AuditModule } from '../audit/audit.module';

@Module({
  imports: [AuditModule],
  providers: [ProductsService, CatalogImportService],
  controllers: [ProductsController, ProductImportController],
  exports: [ProductsService],
})
export class ProductsModule {}

