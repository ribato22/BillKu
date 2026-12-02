import {
  IsString,
  IsOptional,
  IsArray,
  IsDateString,
  IsEnum,
  IsIn,
  IsBoolean,
  IsNumber,
  IsInt,
  Max,
  Min,
  ValidateNested,
  MaxLength,
  Matches,
} from 'class-validator';
import { Type } from 'class-transformer';

export class InvoiceItemDto {
  @IsOptional()
  @IsString()
  productId?: string;

  @IsString()
  @MaxLength(500)
  description!: string;

  @IsNumber()
  @Min(0.01)
  qty!: number;

  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  unitPrice!: number; // Minor units
}

export class CreateInvoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;

  @IsString()
  customerId!: string;

  @IsDateString()
  issueDate!: string;

  @IsDateString()
  dueDate!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currencyCode?: string;

  @IsOptional()
  @IsBoolean()
  taxEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2147483647)
  taxRateBps?: number; // e.g. 1100 = 11%

  @IsOptional()
  @IsEnum(['percent', 'amount'])
  discountType?: 'percent' | 'amount';

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2147483647)
  discountValue?: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => InvoiceItemDto)
  items!: InvoiceItemDto[];
}

export class UpdateInvoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;

  @IsOptional()
  @IsString()
  customerId?: string;

  @IsOptional()
  @IsDateString()
  issueDate?: string;

  @IsOptional()
  @IsDateString()
  dueDate?: string;

  @IsOptional()
  @IsBoolean()
  taxEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2147483647)
  taxRateBps?: number;

  @IsOptional()
  @IsEnum(['percent', 'amount'])
  discountType?: 'percent' | 'amount';

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2147483647)
  discountValue?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => InvoiceItemDto)
  items?: InvoiceItemDto[];
}

export class UpdateInvoiceStatusDto {
  @IsIn(['sent', 'paid'])
  status!: 'sent' | 'paid';
}
