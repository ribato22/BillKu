import {
  ArrayMaxSize, ArrayNotEmpty, IsArray, IsDateString, IsIn, IsInt, IsNotEmpty, IsOptional,
  IsDefined, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

// Keep a blank or boolean value from becoming an unintended zero-priced item or a full reversal.
const originalValue = ({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key];

class SupplierAccountDto {
  @Transform(originalValue)
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(128)
  @Matches(/\S/)
  cashAccountId?: string;
}

class StockExpectationDto {
  // Null means the user saw an untracked line. Older clients omit the field.
  @IsOptional()
  @Transform(originalValue)
  @IsString()
  @IsNotEmpty()
  expectedStockProductId?: string | null;
}

export class PurchaseOrderItemDto extends StockExpectationDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  productId?: string;

  @IsString()
  @MaxLength(500)
  description: string;

  @Transform(originalValue)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  qty: number;

  @Transform(originalValue)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  unitPrice: number;
}

export class CreatePurchaseOrderDto {
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsOptional()
  @IsString()
  currencyCode?: string;

  @IsString()
  @MaxLength(200)
  vendorName: string;

  @IsOptional()
  @IsString()
  vendorEmail?: string;

  @IsOptional()
  @IsString()
  vendorPhone?: string;

  @IsDateString({ strict: true })
  orderDate: string;

  @IsOptional()
  @IsDateString({ strict: true })
  expectedDate?: string;

  @IsOptional()
  @IsIn(['credit', 'cash'])
  paymentTerms?: 'credit' | 'cash';

  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  dueDate?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PurchaseOrderItemDto)
  items: PurchaseOrderItemDto[];
}

export class UpdatePurchaseOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  vendorName?: string;

  @IsOptional()
  @IsString()
  vendorEmail?: string;

  @IsOptional()
  @IsString()
  vendorPhone?: string;

  @IsOptional()
  @IsIn(['sent', 'cancelled'])
  status?: 'sent' | 'cancelled';

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PurchaseOrderItemDto)
  items?: PurchaseOrderItemDto[];
}

export class ReceivePurchaseItemDto extends StockExpectationDto {
  @IsString()
  @IsNotEmpty()
  itemId: string;

  @Transform(originalValue)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  qty: number;

  @Transform(originalValue)
  @IsInt()
  @Min(0)
  @Max(2147483647)
  expectedReceivedQty: number;
}

export class ReceivePurchaseDto extends SupplierAccountDto {
  // Empty body remains the original all-at-once API.
  @ValidateIf(dto => dto.requestId !== undefined || dto.items !== undefined)
  @IsUUID()
  requestId?: string;

  @ValidateIf(dto => dto.requestId !== undefined || dto.items !== undefined)
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ReceivePurchaseItemDto)
  items?: ReceivePurchaseItemDto[];
}

export class CorrectPurchaseReceiptDto {
  @IsUUID()
  requestId: string;

  @Transform(originalValue)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  expectedQty: number;

  @Transform(originalValue)
  @IsInt()
  @Min(0)
  @Max(2147483647)
  actualQty: number;

  @Transform(originalValue)
  @IsString()
  @MaxLength(500)
  reason: string;
}

export class SupplierPaymentDto extends SupplierAccountDto {
  @IsUUID()
  requestId: string;

  @Transform(originalValue)
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  amount: number;

  // Orders larger than Number.MAX_SAFE_INTEGER are serialized as digit strings.
  @Transform(originalValue)
  @IsDefined()
  expectedRemainingAmount: number | string;

  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;

  @IsOptional()
  @Transform(originalValue)
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class CorrectSupplierPaymentDto {
  @IsUUID()
  requestId: string;

  @Transform(originalValue)
  @IsInt()
  @Min(0)
  @Max(2147483646)
  expectedRevision: number;

  @Transform(originalValue)
  @IsDefined()
  expectedRemainingAmount: number | string;

  // Only an explicit numeric zero cancels a recorded installment.
  @Transform(originalValue)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  actualAmount: number;

  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date: string;

  @Transform(originalValue)
  @IsString()
  @Matches(/\S/)
  @MaxLength(300)
  reason: string;
}

export class PreviewReturnCorrectionDto {
  @Transform(originalValue) @Matches(/^[a-f0-9]{64}$/) expectedVersion: string;
  @Transform(originalValue) @IsInt() @Min(0) @Max(2147483647) actualQty: number;
}

export class CorrectPurchaseReturnDto extends PreviewReturnCorrectionDto {
  @Transform(originalValue) @IsUUID() requestId: string;
  @Transform(originalValue) @Matches(/^[a-f0-9]{64}$/) reviewVersion: string;
  @Transform(originalValue) @IsString() @Matches(/\S/) @MaxLength(300) reason: string;
}

export class PurchaseReturnDto {
  @Transform(originalValue) @IsUUID() requestId: string;
  @Transform(originalValue) @Matches(/^[a-f0-9]{64}$/) expectedVersion: string;
  @Transform(originalValue) @ValidateIf((_, value) => value !== undefined)
  @IsString() @MaxLength(128) @Matches(/\S/) sourceSettlementId?: string;
  @Transform(originalValue) @IsInt() @Min(1) @Max(2147483647) qty: number;
  @Transform(originalValue) @IsIn(['refund', 'replacement']) mode: 'refund' | 'replacement';
  @Transform(originalValue) @IsString() @Matches(/\S/) @MaxLength(300) reason: string;
}

export const supplierRefundMethods = ['cash', 'transfer', 'ewallet', 'qris', 'other'];

export class SettlePurchaseReturnDto extends SupplierAccountDto {
  @Transform(originalValue) @IsUUID() requestId: string;
  @Transform(originalValue) @IsDateString({ strict: true }) @Matches(/^\d{4}-\d{2}-\d{2}$/) date: string;
  @Transform(originalValue) @ValidateIf((_, value) => value !== undefined) @IsIn(supplierRefundMethods) refundMethod?: string;

  // v1.23 clients sent neither a quantity nor an amount for one full settlement.
  @Transform(originalValue)
  @ValidateIf(dto => dto.expectedVersion !== undefined || dto.amount !== undefined || dto.qty !== undefined)
  @Matches(/^[a-f0-9]{64}$/) expectedVersion?: string;
  @Transform(originalValue) @ValidateIf((_, value) => value !== undefined)
  @IsInt() @Min(1) @Max(2147483647) qty?: number;
  @Transform(originalValue) @ValidateIf((_, value) => value !== undefined) @IsDefined() amount?: number | string;
}

export class CorrectReturnSettlementDto {
  @Transform(originalValue) @IsUUID() requestId: string;
  @Transform(originalValue) @Matches(/^[a-f0-9]{64}$/) expectedVersion: string;
  @Transform(originalValue) @IsDateString({ strict: true }) @Matches(/^\d{4}-\d{2}-\d{2}$/) date: string;
  @Transform(originalValue) @IsString() @Matches(/\S/) @MaxLength(300) reason: string;
  @Transform(originalValue) @ValidateIf((_, value) => value !== undefined)
  @IsInt() @Min(0) @Max(2147483647) actualQty?: number;
  @Transform(originalValue) @ValidateIf((_, value) => value !== undefined)
  @IsInt() @Min(0) @Max(2147483647) expectedReturnedQty?: number;
  @Transform(originalValue) @ValidateIf((_, value) => value !== undefined) @IsDefined() actualAmount?: number | string;
}
