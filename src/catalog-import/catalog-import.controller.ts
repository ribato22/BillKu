import { BadRequestException, Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { IsInt, IsOptional, IsString } from 'class-validator';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../roles/decorators/roles.decorator';
import { CatalogImportService, ImportInput } from './catalog-import.service';

class CatalogImportDto implements ImportInput {
  @IsString() csv!: string;
  @IsOptional() @IsString() currencyCode?: string;
  @IsOptional() @IsInt() currencyMinorUnit?: number;
}

@Controller('customers/import')
@UseGuards(JwtAuthGuard)
export class CustomerImportController {
  constructor(private readonly imports: CatalogImportService) {}

  @Post('preview')
  @Roles('admin')
  @HttpCode(200)
  async preview(@CurrentUser() user: CurrentUserData, @Body() input: CatalogImportDto) {
    return { data: await this.imports.run('customer', user, input, false) };
  }

  @Post('confirm')
  @Roles('admin')
  @HttpCode(200)
  async confirm(@CurrentUser() user: CurrentUserData, @Body() input: CatalogImportDto) {
    return { data: await this.imports.run('customer', user, input, true) };
  }

  // Keep the original owner route and its success/error envelope for older installations.
  @Post()
  @HttpCode(200)
  async legacy(@CurrentUser() user: CurrentUserData, @Body() input: ImportInput) {
    try {
      const { rows, summary } = await this.imports.run('customer', user, input, true, true);
      const errors = rows.filter(row => row.status !== 'imported').map(row => `Row ${row.row}: ${row.message}`);
      return { data: { imported: summary.imported, total: rows.length, errors } };
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      return { data: { imported: 0, errors: [error.message] } };
    }
  }
}

@Controller('products/import')
@UseGuards(JwtAuthGuard)
export class ProductImportController {
  constructor(private readonly imports: CatalogImportService) {}

  @Post('preview')
  @Roles('admin')
  @HttpCode(200)
  async preview(@CurrentUser() user: CurrentUserData, @Body() input: CatalogImportDto) {
    return { data: await this.imports.run('product', user, input, false) };
  }

  @Post('confirm')
  @Roles('admin')
  @HttpCode(200)
  async confirm(@CurrentUser() user: CurrentUserData, @Body() input: CatalogImportDto) {
    return { data: await this.imports.run('product', user, input, true) };
  }
}
