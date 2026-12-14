import { IsString, IsOptional, IsDateString, IsArray, ValidateNested, IsNumber, IsInt, Min, IsIn, ArrayMinSize, Max, Matches, IsUUID } from 'class-validator';
import { Type } from 'class-transformer';

export class QuotationItemDto {
  @IsOptional()
  @IsString()
  productId?: string;

  @IsString()
  description!: string;

  @IsNumber()
  @Min(0.01)
  qty!: number;

  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  unitPrice!: number;
}

export class CreateQuotationDto {
  @IsString()
  customerId!: string;

  @IsDateString()
  issueDate!: string;

  @IsDateString()
  validUntil!: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currencyCode?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => QuotationItemDto)
  items!: QuotationItemDto[];
}

export class CreateQuotationRevisionDto extends CreateQuotationDto {
  @IsUUID('4')
  requestId!: string;
}

export class PublishQuotationDto {
  @IsInt()
  @Min(0)
  expectedVersion!: number;
}

export class ManageQuotationLinkDto extends PublishQuotationDto {
  @IsInt()
  @Min(1)
  expectedGeneration!: number;
}

export class SendQuotationDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedVersion?: number;
}

export class QuotationDecisionDto {
  @IsIn(['accepted', 'rejected'])
  decision!: 'accepted' | 'rejected';
}

export class UpdateQuotationDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedVersion?: number;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currencyCode?: string;

  @IsOptional()
  @IsString()
  customerId?: string;

  @IsOptional()
  @IsDateString()
  issueDate?: string;

  @IsOptional()
  @IsDateString()
  validUntil?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  @IsIn(['draft', 'sent', 'accepted', 'rejected'])
  status?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => QuotationItemDto)
  items?: QuotationItemDto[];
}
