import { IsString, IsOptional, IsDateString, IsInt, IsEnum, IsUUID, Max, Min } from 'class-validator';

enum ExpenseCategory {
  operational = 'operational',
  material = 'material',
  salary = 'salary',
  utilities = 'utilities',
  marketing = 'marketing',
  other = 'other',
}

export class CreateExpenseDto {
  @IsOptional()
  @IsUUID('4')
  idempotencyKey?: string;

  @IsEnum(ExpenseCategory)
  categoryType!: string;

  @IsString()
  description!: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  amount!: number;

  @IsDateString()
  date!: string;

  @IsOptional()
  @IsString()
  vendorName?: string;

  @IsOptional()
  @IsString()
  receiptUrl?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  currencyCode?: string;
}

export class UpdateExpenseDto {
  @IsOptional()
  @IsEnum(ExpenseCategory)
  categoryType?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  amount?: number;

  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsString()
  vendorName?: string;

  @IsOptional()
  @IsString()
  receiptUrl?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}
