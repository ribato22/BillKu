import { IsString, IsOptional, IsDateString, IsArray, ValidateNested, IsNumber, IsPositive, ArrayNotEmpty } from 'class-validator';
import { Type } from 'class-transformer';

export class DeliveryNoteItemDto {
  @IsString()
  description!: string;

  @IsNumber()
  @IsPositive()
  qty!: number;

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsString()
  productId?: string;

  @IsOptional()
  @IsString()
  invoiceItemId?: string;
}

export class CreateDeliveryNoteDto {
  @IsString()
  invoiceId!: string;

  @IsDateString()
  deliveryDate!: string;

  @IsString()
  recipient!: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => DeliveryNoteItemDto)
  items!: DeliveryNoteItemDto[];
}

class DeliveryLineMatch {
  @IsString()
  deliveryItemId!: string;

  // Null explicitly marks a free-text line as outside the invoice, with no stock change.
  @IsOptional()
  @IsString()
  invoiceItemId!: string | null;
}

export class ConfirmDeliveryNoteDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DeliveryLineMatch)
  matches?: DeliveryLineMatch[];
}
