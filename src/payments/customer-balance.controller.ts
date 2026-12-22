import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CustomerBalanceService, type BalanceInput, type ChangeInput } from './customer-balance.service';

class BalanceDto implements BalanceInput {
  @IsUUID('4') requestId!: string;
  @IsIn(['refund', 'apply']) kind!: 'refund' | 'apply';
  @Transform(({ obj }) => obj.amount) @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER)
  amount!: number;
  @Matches(/^\d{4}-\d{2}-\d{2}$/) date!: string;
  @Transform(({ obj }) => obj.cashAccountId)
  @ValidateIf((_, value) => value !== undefined) @IsString() @IsNotEmpty() @MaxLength(128) cashAccountId?: string;
  @Transform(({ obj }) => typeof obj.reason === 'string' ? obj.reason.trim() : obj.reason)
  @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;
  @IsOptional() @IsIn(['cash', 'transfer']) method?: 'cash' | 'transfer';
  @Transform(({ obj }) => obj.targetInvoiceId)
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(128) targetInvoiceId?: string;
  // Avoid treating a nonempty string such as "false" as confirmation.
  @Transform(({ obj }) => obj.confirmed)
  @IsOptional() @IsBoolean() confirmed?: boolean;
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) reviewVersion?: string;
}

class ChangeDto implements ChangeInput {
  @IsUUID('4') requestId!: string;
  @Transform(({ obj }) => obj.cashAccountId)
  @ValidateIf((_, value) => value !== undefined) @IsString() @IsNotEmpty() @MaxLength(128) cashAccountId?: string;
  @IsIn(['cancel', 'correct']) action!: 'cancel' | 'correct';
  @Transform(({ obj }) => typeof obj.reason === 'string' ? obj.reason.trim() : obj.reason)
  @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;
  @Transform(({ obj }) => obj.amount)
  @IsOptional() @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER)
  amount?: number;
  @IsOptional() @IsIn(['cash', 'transfer']) method?: 'cash' | 'transfer';
  @Transform(({ obj }) => obj.targetInvoiceId)
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(128) targetInvoiceId?: string;
  @Transform(({ obj }) => obj.confirmed)
  @IsOptional() @IsBoolean() confirmed?: boolean;
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) reviewVersion?: string;
}

@Controller('customer-balances')
@UseGuards(JwtAuthGuard)
export class CustomerBalanceController {
  constructor(private balances: CustomerBalanceService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@CurrentUser() user: CurrentUserData) {
    return { data: await this.balances.list(user) };
  }

  @Get('requests/:key')
  @Header('Cache-Control', 'private, no-store')
  async findRequest(@CurrentUser() user: CurrentUserData, @Param('key', ParseUUIDPipe) key: string,
    @Query('sourceInvoiceId') sourceInvoiceId?: string, @Query('useId') useId?: string,
    @Query('targetInvoiceId') targetInvoiceId?: string) {
    return { data: await this.balances.findRequest(user, key, { sourceInvoiceId, useId, targetInvoiceId }) };
  }

  @Post(':invoiceId/uses/:useId/change/preview')
  async previewChange(@CurrentUser() user: CurrentUserData, @Param('invoiceId') invoiceId: string,
    @Param('useId') useId: string, @Body() input: ChangeDto) {
    return { data: await this.balances.change(user, invoiceId, useId, input, false) };
  }

  @Post(':invoiceId/uses/:useId/change')
  async change(@CurrentUser() user: CurrentUserData, @Param('invoiceId') invoiceId: string,
    @Param('useId') useId: string, @Body() input: ChangeDto) {
    return { data: await this.balances.change(user, invoiceId, useId, input, true) };
  }

  @Post(':invoiceId/preview')
  async preview(@CurrentUser() user: CurrentUserData, @Param('invoiceId') id: string, @Body() body: BalanceDto) {
    return { data: await this.balances.review(user, id, body, false) };
  }

  @Post(':invoiceId')
  async use(@CurrentUser() user: CurrentUserData, @Param('invoiceId') id: string, @Body() body: BalanceDto) {
    return { data: await this.balances.review(user, id, body, true) };
  }
}
