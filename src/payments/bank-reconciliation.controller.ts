import { applyDecorators, Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsObject, IsOptional, IsUUID, Matches, IsString, MaxLength, Min, ValidateNested } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ImportChange, ConfirmImportChange, ImportStatus } from './bank-imports';
import { BankReconciliationService } from './bank-reconciliation.service';
import type { BankFilters } from './bank-filters';
import { BankExpenseInput, ConfirmBankExpense } from './bank-expense';
import { ReceiptLinks } from './bank-receipts';
import type { CorrectionInput, CorrectionMode } from './bank-correction';
import { type BankMapping, inspectBankCsv } from './bank-csv';

class BankFileDto {
  @IsString() @IsNotEmpty() @MaxLength(60000)
  csv!: string;
}

class ImportBankCsvDto extends BankFileDto {
  @IsString() @IsNotEmpty() @MaxLength(80)
  account!: string;

  @IsOptional() @IsString() @MaxLength(128) accountId?: string;
  @IsOptional() @IsUUID() requestId?: string;
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) reviewVersion?: string;
  @IsOptional() @Transform(({ obj }) => obj.acceptWarnings) @IsBoolean() acceptWarnings?: boolean;

  @IsOptional() @IsObject()
  mapping?: BankMapping;

  @IsOptional() @IsObject()
  references?: Record<string, string>;
}

class ConfirmBankMatchDto {
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) sourceVersion?: string;
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) nearbyVersion?: string;
  @IsString() @IsNotEmpty() @MaxLength(128)
  invoiceId!: string;

  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(128)
  paymentId?: string;

  @IsOptional() @IsString() @MaxLength(80)
  expectedVersion?: string;

  @Transform(({ obj }) => obj.saveExcess) @IsOptional() @IsBoolean() saveExcess?: boolean;
  @Transform(({ obj }) => obj.expectedRemaining) @IsOptional() @IsInt() @Min(1) expectedRemaining?: number;
  @IsOptional() @IsString() @MaxLength(64) reviewVersion?: string;
}

class CorrectionDto implements CorrectionInput {
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) sourceVersion?: string;
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) nearbyVersion?: string;
  @Transform(({ obj }) => obj.saveExcess) @IsOptional() @IsBoolean() saveExcess?: boolean;
  @Transform(({ obj }) => obj.expectedRemaining) @IsOptional() @IsInt() @Min(1) expectedRemaining?: number;
  @IsIn(['unlink', 'relink', 'move']) mode!: CorrectionMode;
  @IsString() @MaxLength(80) expectedVersion!: string;
  @IsOptional() @IsString() @MaxLength(128) invoiceId?: string;
  @IsOptional() @IsString() @MaxLength(128) paymentId?: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
  @IsOptional() @IsString() @MaxLength(64) reviewVersion?: string;
}

class AllocationLineDto {
  @Transform(({ obj }) => obj.invoiceId) @IsString() @IsNotEmpty() @MaxLength(128) invoiceId!: string;
  // The global implicit conversion would otherwise accept true as a payment of one minor unit.
  @Transform(({ obj }) => obj.amount) @IsInt() @Min(1) amount!: number;
}

class AllocationDto {
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) sourceVersion?: string;
  @Transform(({ obj }) => obj.excessInvoiceId) @IsOptional() @IsString() @IsNotEmpty() @MaxLength(128) excessInvoiceId?: string;
  @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => AllocationLineDto)
  allocations!: AllocationLineDto[];
  @IsString() @MaxLength(80) expectedVersion!: string;
  @IsOptional() @IsString() @MaxLength(64) reviewVersion?: string;
  @Transform(({ obj }) => obj.reason) @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

class LinkRecordDto {
  @IsIn(['expense', 'supplierPayment', 'supplierRefund', 'customerRefund', 'posRefund']) kind!: string;
  @IsString() @IsNotEmpty() @MaxLength(128) id!: string;
  @IsString() @IsNotEmpty() @MaxLength(80) expectedVersion!: string;
}

class UnlinkRecordDto {
  @IsString() @IsNotEmpty() @MaxLength(80) expectedVersion!: string;
  @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;
}

function StatusCheck(operation: string) {
  return applyDecorators(Post(':id/' + operation + '/status'), HttpCode(200), Header('Cache-Control', 'private, no-store'));
}

@Controller('bank-reconciliation')
@UseGuards(JwtAuthGuard)
export class BankReconciliationController {
  constructor(private bank: BankReconciliationService) {}

  @Get('accounts')
  @Header('Cache-Control', 'private, no-store')
  async accounts(@CurrentUser() user: CurrentUserData) {
    return { data: await this.bank.accounts(user) };
  }

  @Get('imports')
  @Header('Cache-Control', 'private, no-store')
  imports(@CurrentUser() user: CurrentUserData, @Query('page') page = '1', @Query('pageSize') size = '10') {
    return this.bank.imports(user, Number(page), Number(size));
  }

  @Post('imports/:id/preview')
  async reviewImport(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ImportChange) {
    return { data: await this.bank.changeImport(user, id, dto) };
  }

  @Post('imports/:id/change')
  async changeImport(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ConfirmImportChange) {
    return { data: await this.bank.changeImport(user, id, dto, dto) };
  }

  @Post('imports/:id/change/status')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async importChangeStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ConfirmImportChange) {
    return { data: await this.bank.importChangeStatus(user, id, dto) };
  }

  @Post('import/status')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async importStatus(@CurrentUser() user: CurrentUserData, @Body() dto: ImportStatus) {
    return { data: await this.bank.importStatus(user, dto) };
  }

  @Post('import')
  async importCsv(@CurrentUser() user: CurrentUserData, @Body() dto: ImportBankCsvDto) {
    return { data: await this.bank.importCsv(user.businessId, user.userId, dto.account, dto.csv, dto.mapping, false, dto.references, dto) };
  }

  @Post('columns')
  columns(@Body() dto: BankFileDto) {
    return { data: inspectBankCsv(dto.csv) };
  }

  @Post('preview')
  async preview(@CurrentUser() user: CurrentUserData, @Body() dto: ImportBankCsvDto) {
    return { data: await this.bank.importCsv(user.businessId, user.userId, dto.account, dto.csv, dto.mapping, true, dto.references, dto) };
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() user: CurrentUserData, @Query() filters: BankFilters,
    @Query('page') page = '1', @Query('pageSize') size = '20', @Query('status') status?: string) {
    return this.bank.list(user.businessId, Number(page), Number(size), status, filters);
  }

  @Get(':id/candidates')
  @Header('Cache-Control', 'private, no-store')
  candidates(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Query('q') q = '',
    @Query('page') page = '1', @Query('pageSize') size = '20', @Query('correction') correction?: string,
    @Query('includeExcess') includeExcess?: string) {
    return this.bank.candidates(user.businessId, id, q, Number(page), Number(size), correction, includeExcess === 'true');
  }

  @Get(':id/receipt-candidates')
  @Header('Cache-Control', 'private, no-store')
  receiptCandidates(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Query('q') q = '',
    @Query('page') page = '1', @Query('pageSize') size = '20') {
    return this.bank.receiptCandidates(user, id, q, Number(page), Number(size));
  }

  @Post(':id/receipts/preview')
  async previewReceipts(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ReceiptLinks) {
    return { data: await this.bank.linkReceipts(user, id, dto, false) };
  }

  @Post(':id/receipts')
  async linkReceipts(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ReceiptLinks) {
    return { data: await this.bank.linkReceipts(user, id, dto, true) };
  }

  @Get(':id/allocation-candidates')
  @Header('Cache-Control', 'private, no-store')
  allocationCandidates(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Query('q') q = '',
    @Query('page') page = '1', @Query('pageSize') size = '20') {
    return this.bank.allocationCandidates(user.businessId, id, q, Number(page), Number(size));
  }

  @Post(':id/allocations/preview')
  async allocationPreview(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: AllocationDto) {
    return { data: await this.bank.allocate(user, id, dto, false) };
  }

  @Post(':id/allocations')
  async allocate(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: AllocationDto) {
    return { data: await this.bank.allocate(user, id, dto, true) };
  }

  @Get(':id/history')
  @Header('Cache-Control', 'private, no-store')
  history(@CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Query('page') page = '1', @Query('pageSize') size = '10') {
    return this.bank.history(user.businessId, id, Number(page), Number(size));
  }

  @Get(':id/records')
  @Header('Cache-Control', 'private, no-store')
  records(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Query('q') q = '',
    @Query('page') page = '1', @Query('pageSize') size = '20') {
    return this.bank.records(user.businessId, id, q, Number(page), Number(size));
  }

  @Post(':id/expense/preview')
  async reviewExpense(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: BankExpenseInput) {
    return { data: await this.bank.expense(user, id, dto) };
  }

  @Post(':id/expense')
  async createExpense(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ConfirmBankExpense) {
    return { data: await this.bank.expense(user, id, dto, dto) };
  }

  @Post(':id/record')
  async record(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: LinkRecordDto) {
    return { data: await this.bank.record(user, id, { kind: dto.kind, id: dto.id, expectedVersion: dto.expectedVersion }) };
  }

  @Post(':id/unlink-record')
  async unlinkRecord(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: UnlinkRecordDto) {
    return { data: await this.bank.record(user, id, { reason: dto.reason, expectedVersion: dto.expectedVersion }) };
  }

  @Post(':id/confirm')
  async confirm(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ConfirmBankMatchDto) {
    return { data: await this.bank.confirm(user.businessId, user.userId, id, dto.invoiceId, dto.paymentId, dto.expectedVersion, dto) };
  }

  @Post(':id/correction/preview')
  async previewCorrection(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: CorrectionDto) {
    return { data: await this.bank.correct(user, id, dto, false) };
  }

  @Post(':id/correction')
  async correct(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: CorrectionDto) {
    return { data: await this.bank.correct(user, id, dto, true) };
  }

  @StatusCheck('confirm')
  async confirmStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ConfirmBankMatchDto) {
    return { data: await this.bank.status(user, id, { type: 'confirm', input: dto }) };
  }

  @StatusCheck('correction')
  async correctionStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: CorrectionDto) {
    return { data: await this.bank.status(user, id, { type: 'correction', input: dto }) };
  }

  @StatusCheck('allocations')
  async allocationsStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: AllocationDto) {
    return { data: await this.bank.status(user, id, { type: 'allocations', input: dto }) };
  }

  @StatusCheck('receipts')
  async receiptsStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ReceiptLinks) {
    return { data: await this.bank.status(user, id, { type: 'receipts', input: dto }) };
  }

  @StatusCheck('expense')
  async expenseStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ConfirmBankExpense) {
    return { data: await this.bank.status(user, id, { type: 'expense', input: dto }) };
  }

  @StatusCheck('record')
  async recordStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: LinkRecordDto) {
    return { data: await this.bank.status(user, id, { type: 'record', input: { expectedVersion: dto.expectedVersion, kind: dto.kind, id: dto.id } }) };
  }

  @StatusCheck('unlink-record')
  async unlinkRecordStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: UnlinkRecordDto) {
    return { data: await this.bank.status(user, id, { type: 'record', input: { expectedVersion: dto.expectedVersion, reason: dto.reason } }) };
  }
}
