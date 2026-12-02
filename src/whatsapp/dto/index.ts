import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, Length, Max, Min, Matches } from 'class-validator';
import { WAProvider } from '@prisma/client';

export class ConnectWhatsAppDto {
  @IsEnum(WAProvider)
  @IsOptional()
  provider?: WAProvider = WAProvider.BAILEYS;
}

export class SendMessageDto {
  @IsString()
  phoneNumber: string;

  @IsString()
  message: string;
}

export class CreateReminderScheduleDto {
  @IsInt()
  @Min(-90)
  @Max(90)
  triggerDays: number; // -3, -1, 0, 1, 7 etc.

  @IsString()
  @Length(1, 4000)
  @Matches(/\S/)
  template: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ReminderMessageDto {
  @IsOptional()
  @IsString()
  @Length(1, 4000)
  template?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  expectedRemaining?: number;
}

export class UpdateReminderScheduleDto {
  @IsOptional()
  @IsInt()
  @Min(-90)
  @Max(90)
  triggerDays?: number;
  @IsString()
  @IsOptional()
  @Length(1, 4000)
  @Matches(/\S/)
  template?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
