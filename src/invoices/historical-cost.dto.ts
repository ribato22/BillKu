import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsDateString, IsInt, IsOptional, IsString, IsUUID,
  Length, Matches, Max, Min, ValidateIf, ValidateNested } from 'class-validator';

export class HistoricalCostQuery {
  @IsOptional() @Matches(/^[a-zA-Z]{3}$/) currencyCode?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

// The global validation pipe would otherwise coerce an empty string to zero.
const raw = () => Transform(({ obj, key }) => obj[key]);

class HistoricalCostLine {
  @raw() @IsString() @Length(1, 128) invoiceItemId!: string;
  @raw() @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) unitCost!: number;
}

export class PreviewHistoricalCostDto {
  @raw() @ValidateIf((_, value) => value !== undefined) @IsBoolean() correction?: boolean;
  @raw() @Matches(/^[a-f0-9]{64}$/) expectedVersion!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(250)
  @ValidateNested({ each: true }) @Type(() => HistoricalCostLine) items!: HistoricalCostLine[];
}

export class SaveHistoricalCostDto extends PreviewHistoricalCostDto {
  @raw() @IsUUID('4') requestId!: string;
  @raw() @IsString() @Length(1, 300) reason!: string;
}
