import { IsString, IsOptional, IsDateString, IsArray, ValidateNested, IsInt, IsUUID, Min, Max, ArrayMinSize, IsEnum, Matches } from 'class-validator';
import { Type } from 'class-transformer';
import { CreditNoteStatus } from '@prisma/client';

class CreditNoteItemDto {
  @IsOptional()
  @IsString()
  productId?: string;

  @IsString()
  description: string;

  @IsInt()
  @Min(1)
  @Max(2147483647)
  qty: number;

  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  unitPrice: number;
}

export class CreateCreditNoteDto {
  @IsOptional()
  @IsUUID('4')
  requestId?: string;

  @IsString()
  customerId: string;

  @IsOptional()
  @IsString()
  invoiceId?: string;

  @IsOptional()
  @Matches(/^[A-Z]{3}$/)
  currencyCode?: string;

  @IsDateString()
  issueDate: string;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreditNoteItemDto)
  items: CreditNoteItemDto[];
}

export class UpdateCreditNoteDto {
  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsEnum(CreditNoteStatus)
  status?: CreditNoteStatus;
}
