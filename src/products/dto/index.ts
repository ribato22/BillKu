import {
  IsDefined,
  IsString,
  IsOptional,
  MaxLength,
  IsInt,
  IsUUID,
  IsBoolean,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { Transform } from 'class-transformer';

const rawNumber = ({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key];

class ProductCostDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  unitCost?: number | null;

  @IsOptional()
  @Matches(/^[A-Z]{3}$/)
  unitCostCurrencyCode?: string | null;
}

export class CreateProductDto extends ProductCostDto {
  @IsOptional()
  @IsUUID('4')
  offlineId?: string;

  @IsString()
  @MaxLength(100)
  name!: string;

  @IsInt()
  @Min(0)
  price!: number; // Price in minor units (cents/sen)

  @IsOptional()
  @IsString()
  @MaxLength(20)
  unit?: string; // e.g., "pcs", "kg", "hour"

  @IsOptional()
  @IsBoolean()
  trackStock?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  currentStock?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  lowStockAlert?: number;
}

export class UpdateProductDto extends ProductCostDto {
  @IsOptional()
  @Matches(/^[a-f0-9]{64}$/)
  expectedCostVersion?: string;

  @IsOptional()
  @IsUUID('4')
  costRequestId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  price?: number;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  unit?: string;

  @IsOptional()
  @IsBoolean()
  trackStock?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  currentStock?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  lowStockAlert?: number;
}

export class ArchiveProductDto {
  // Do not coerce the string "false" to true when implicit conversion is enabled.
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  archived!: boolean;
}

export class StockCountDto {
  @IsUUID()
  requestId!: string;

  @Transform(rawNumber)
  @IsDefined()
  @IsInt()
  @Min(0)
  @Max(2147483647)
  expectedStock!: number;

  @Transform(rawNumber)
  @IsInt()
  @Min(0)
  @Max(2147483647)
  actualStock!: number;

  @IsString()
  @MaxLength(500)
  @Matches(/\S/)
  reason!: string;
}

export class AdjustStockDto {
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsOptional()
  @Transform(rawNumber)
  @IsInt()
  @Min(0)
  @Max(2147483647)
  expectedStock?: number;

  @Transform(rawNumber)
  @IsInt()
  @Min(-2147483647)
  @Max(2147483647)
  adjustment!: number; // positive to add, negative to deduct

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
