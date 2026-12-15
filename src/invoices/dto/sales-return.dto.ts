import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsString,
  IsUUID, Length, Matches, Max, Min, ValidateIf, ValidateNested } from 'class-validator';

// Keep wire types intact even when the global validator uses implicit conversion.
const raw = () => Transform(({ obj, key }) => obj[key]);
export const refundMethods = ['cash', 'transfer', 'ewallet', 'qris', 'other'];

class ReturnLineDto {
  @raw() @IsString() @Length(1, 128) invoiceItemId!: string;
  @raw() @IsNumber({ maxDecimalPlaces: 6 }) @Min(0.000001) @Max(Number.MAX_SAFE_INTEGER) qty!: number;
  @raw() @IsBoolean() restock!: boolean;
}

export class PreviewSalesReturnDto {
  @raw() @Matches(/^[a-f0-9]{64}$/) expectedVersion!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(250)
  @ValidateNested({ each: true }) @Type(() => ReturnLineDto) items!: ReturnLineDto[];
}

export class CreateSalesReturnDto extends PreviewSalesReturnDto {
  @raw() @IsUUID('4') requestId!: string;
  @raw() @IsString() @Length(1, 300) reason!: string;
  @raw() @ValidateIf((_, value) => value !== undefined) @IsIn(refundMethods) refundMethod?: string;
  @raw() @ValidateIf((_, value) => value !== undefined) @IsString() @Length(1, 128) cashAccountId?: string;
  @raw() @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) confirmedRefundAmount!: number;
}

export class PreviewReturnRevisionDto {
  @raw() @Matches(/^[a-f0-9]{64}$/) expectedVersion!: string;
  // An explicitly empty list cancels the entire return. Missing items are invalid.
  @IsArray() @ArrayMaxSize(250)
  @ValidateNested({ each: true }) @Type(() => ReturnLineDto) items!: ReturnLineDto[];
}

export class SaveReturnRevisionDto extends PreviewReturnRevisionDto {
  @raw() @IsUUID('4') requestId!: string;
  @raw() @IsString() @Length(1, 300) reason!: string;
  @raw() @ValidateIf((_, value) => value !== undefined) @IsIn(refundMethods) refundMethod?: string;
  @raw() @ValidateIf((_, value) => value !== undefined) @IsString() @Length(1, 128) cashAccountId?: string;
  @raw() @IsInt() @Min(-Number.MAX_SAFE_INTEGER) @Max(Number.MAX_SAFE_INTEGER) confirmedRefundDelta!: number;
}
