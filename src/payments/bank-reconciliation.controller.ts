import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsNotEmpty, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { BankReconciliationService } from './bank-reconciliation.service';
import { type BankMapping, inspectBankCsv } from './bank-csv';

class BankFileDto {
  @IsString() @IsNotEmpty() @MaxLength(60000)
  csv!: string;
}

class ImportBankCsvDto extends BankFileDto {
  @IsString() @IsNotEmpty() @MaxLength(80)
  account!: string;

  @IsOptional() @IsObject()
  mapping?: BankMapping;

  @IsOptional() @IsObject()
  references?: Record<string, string>;
}

class ConfirmBankMatchDto {
  @IsString() @IsNotEmpty() @MaxLength(128)
  invoiceId!: string;

  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(128)
  paymentId?: string;
}

@Controller('bank-reconciliation')
@UseGuards(JwtAuthGuard)
export class BankReconciliationController {
  constructor(private bank: BankReconciliationService) {}

  @Post('import')
  async importCsv(@CurrentUser() user: CurrentUserData, @Body() dto: ImportBankCsvDto) {
    return { data: await this.bank.importCsv(user.businessId, user.userId, dto.account, dto.csv, dto.mapping, false, dto.references) };
  }

  @Post('columns')
  columns(@Body() dto: BankFileDto) {
    return { data: inspectBankCsv(dto.csv) };
  }

  @Post('preview')
  async preview(@CurrentUser() user: CurrentUserData, @Body() dto: ImportBankCsvDto) {
    return { data: await this.bank.importCsv(user.businessId, user.userId, dto.account, dto.csv, dto.mapping, true, dto.references) };
  }

  @Get()
  list(@CurrentUser() user: CurrentUserData, @Query('page') page = '1', @Query('pageSize') size = '20', @Query('status') status?: string) {
    return this.bank.list(user.businessId, Number(page), Number(size), status);
  }

  @Get(':id/candidates')
  candidates(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Query('q') q = '',
    @Query('page') page = '1', @Query('pageSize') size = '20') {
    return this.bank.candidates(user.businessId, id, q, Number(page), Number(size));
  }

  @Post(':id/confirm')
  async confirm(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ConfirmBankMatchDto) {
    return { data: await this.bank.confirm(user.businessId, user.userId, id, dto.invoiceId, dto.paymentId) };
  }
}
