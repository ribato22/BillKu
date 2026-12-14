import {
  IsString,
  IsOptional,
  IsEmail,
  IsIn,
  IsISO8601,
  Matches,
  MaxLength,
} from 'class-validator';

export class ManageCustomerLinkDto {
  @IsIn(['expire', 'rotate', 'revoke', 'revoke-all'])
  action!: 'expire' | 'rotate' | 'revoke' | 'revoke-all';

  @Matches(/^[a-f0-9]{64}$/)
  expectedVersion!: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(/T.*(Z|[+-]\d{2}:\d{2})$/)
  expiresAt?: string | null;
}

export class CreateCustomerDto {
  @IsString()
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  npwp?: string; // NPWP for E-Faktur
}

export class UpdateCustomerDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  npwp?: string; // NPWP for E-Faktur
}

