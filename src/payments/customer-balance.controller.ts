import { Body, Controller, Get, Header, Param, Post, UseGuards } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CustomerBalanceService, type BalanceInput } from './customer-balance.service';

class BalanceDto implements BalanceInput {
  @IsUUID('4') requestId!: string;
  @IsIn(['refund', 'apply']) kind!: 'refund' | 'apply';
  @Transform(({ obj }) => obj.amount) @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER)
  amount!: number;
  @Matches(/^\d{4}-\d{2}-\d{2}$/) date!: string;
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

@Controller('customer-balances')
@UseGuards(JwtAuthGuard)
export class CustomerBalanceController {
  constructor(private balances: CustomerBalanceService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@CurrentUser() user: CurrentUserData) {
    return { data: await this.balances.list(user) };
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
