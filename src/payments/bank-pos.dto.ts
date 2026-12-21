import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsInt, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';

const original = () => Transform(({ obj, key }) => obj[key]);

export class PosSelection {
  @Matches(/^\d{1,10}\.[a-f0-9]{64}$/) expectedVersion!: string;
  @original() @IsArray() @ArrayUnique() @ArrayMinSize(1) @ArrayMaxSize(20)
  @IsString({ each: true }) @MaxLength(128, { each: true }) transactionIds!: string[];
  @original() @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) fee!: number;
}

export class PosConfirmation extends PosSelection {
  @Matches(/^[a-f0-9]{64}$/) reviewVersion!: string;
  @IsUUID('4') requestId!: string;
}

export class PosUnlink {
  @Matches(/^\d{1,10}\.[a-f0-9]{64}$/) expectedVersion!: string;
  @Matches(/^[a-f0-9]{64}$/) reviewVersion!: string;
  @IsUUID('4') requestId!: string;
  @original() @IsString() @MaxLength(500) reason!: string;
}
