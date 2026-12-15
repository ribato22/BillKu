import {
  IsString,
  IsOptional,
  IsUUID,
  ValidateIf,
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
import { Transform, TransformFnParams, Type } from 'class-transformer';

function invoiceTaxFlag({ obj, key }: TransformFnParams) {
  // Previously implicit conversion treated the literal "false" from older clients as true.
  const value: unknown = obj[key];
  if (value === 'false') return false;
  if (value === 'true') return true;
  return value;
}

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
  @ValidateIf((_, value) => value !== undefined)
  @IsUUID('4')
  clientRequestId?: string;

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
  @Transform(invoiceTaxFlag)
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

class InvoiceRevisionDto {
  // Echo the ISO timestamp from GET. Older clients can still omit it.
  @ValidateIf((_, value) => value !== undefined)
  @IsDateString({ strict: true, strictSeparator: true })
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  expectedUpdatedAt?: string;
}

export class UpdateInvoiceDto extends InvoiceRevisionDto {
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
  @Transform(invoiceTaxFlag)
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

export class UpdateInvoiceStatusDto extends InvoiceRevisionDto {
  @IsIn(['sent', 'paid'])
  status!: 'sent' | 'paid';
}
