import { IsString, IsInt, Min, Max, IsOptional, IsEnum } from 'class-validator';
import { PaymentGatewayProvider } from '@prisma/client';

export class CreatePaymentLinkDto {
  @IsOptional()
  @IsEnum(PaymentGatewayProvider)
  provider?: PaymentGatewayProvider;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(10080)
  expiryMinutes?: number;

  @IsOptional()
  @IsString()
  redirectUrl?: string;
}
