import {
  IsString,
  IsOptional,
  IsDateString,
  IsInt,
  IsBoolean,
  Max,
  IsEnum,
  IsUUID,
  Min,
  MaxLength,
  IsNotEmpty,
} from 'class-validator';
import { Transform } from 'class-transformer';

export class CancelPaymentDto {
  @Transform(({ obj }) => typeof obj.reason === 'string' ? obj.reason.trim() : obj.reason)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

export class CreatePaymentDto {
  @Transform(({ obj }) => obj.cashAccountId)
  @IsOptional()
  @IsString()
  @MaxLength(128)
  cashAccountId?: string;

  @IsOptional()
  @IsUUID('4')
  idempotencyKey?: string;

  @IsOptional()
  @IsString()
  invoiceId?: string;

  @IsDateString()
  date!: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  amount!: number; // Minor units

  @Transform(({ obj }) => obj.saveExcess)
  @IsOptional()
  @IsBoolean()
  saveExcess?: boolean;

  @Transform(({ obj }) => obj.expectedRemaining)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  expectedRemaining?: number;

  @IsEnum(['cash', 'transfer', 'ewallet', 'qris', 'other'])
  method!: 'cash' | 'transfer' | 'ewallet' | 'qris' | 'other';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
