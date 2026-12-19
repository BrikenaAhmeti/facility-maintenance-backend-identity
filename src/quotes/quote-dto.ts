import { Transform, Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { registrationSiteScopes, type RegistrationSite } from '../database/identity-schema';

const maxInteger = 2_147_483_647;

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

function provided(_: unknown, value: unknown) {
  return value !== undefined;
}

class QuoteExtrasDto {
  @ValidateIf(provided)
  @IsBoolean()
  elevatorCoordination?: boolean;

  @ValidateIf(provided)
  @IsBoolean()
  heating?: boolean;

  @ValidateIf(provided)
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  extraAcUnits?: number;

  @ValidateIf(provided)
  @IsBoolean()
  urgent?: boolean;

  @ValidateIf(provided)
  @IsBoolean()
  roundTheClock?: boolean;
}

export class QuoteSiteDto {
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  city!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 254)
  address!: string;

  @IsIn(registrationSiteScopes)
  scope!: RegistrationSite['scope'];

  @ValidateIf(provided)
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  coveredUnitCount?: number;

  @ValidateIf(provided)
  @IsInt()
  @Min(1)
  @Max(maxInteger)
  staffCount?: number;

  @ValidateIf(provided)
  @IsObject()
  @ValidateNested()
  @Type(() => QuoteExtrasDto)
  extras?: QuoteExtrasDto;
}

export class CreateQuoteDto {
  @IsUUID()
  planVersionId!: string;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @MaxLength(254)
  buyerEmail!: string;

  @MaxLength(64)
  @Matches(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/)
  segmentCode!: string;

  @IsArray()
  @ArrayNotEmpty()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => QuoteSiteDto)
  sites!: QuoteSiteDto[];
}
