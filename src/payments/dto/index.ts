import {
  IsString,
  IsOptional,
  IsDateString,
  IsInt,
  Max,
  IsEnum,
  IsUUID,
  Min,
  MaxLength,
} from 'class-validator';

export class CreatePaymentDto {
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

  @IsEnum(['cash', 'transfer', 'ewallet', 'qris', 'other'])
  method!: 'cash' | 'transfer' | 'ewallet' | 'qris' | 'other';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
