import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { billingPeriod } from '../database/checkout-schema';
import {
  maintenanceMode,
  organizationType,
  registrationRequestStatus,
  registrationSiteScopes,
  userLanguage,
  type RegistrationRequest,
  type RegistrationSite,
} from '../database/identity-schema';
import { PaginationDto } from '../pagination';

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

const maxInteger = 2_147_483_647;

class RegistrationSiteDto {
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name!: string;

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
}

export class SubmitRegistrationDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 120)
  fullName!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 32)
  phone?: string | null;

  @IsIn(organizationType.enumValues)
  organizationType!: RegistrationRequest['organizationType'];

  @IsOptional()
  @IsIn(maintenanceMode.enumValues)
  maintenanceMode?: RegistrationRequest['maintenanceMode'];

  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => RegistrationSiteDto)
  sites?: RegistrationSiteDto[] | null;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID()
  quoteId?: string;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(billingPeriod.enumValues)
  billingPeriod?: (typeof billingPeriod.enumValues)[number];

  @IsOptional()
  @IsIn(userLanguage.enumValues)
  language?: RegistrationRequest['language'];

  @ValidateIf(
    (body: SubmitRegistrationDto, value: unknown) =>
      body.organizationType === 'business' || value != null,
  )
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  organizationName?: string | null;

  @ValidateIf(
    (body: SubmitRegistrationDto, value: unknown) =>
      body.organizationType === 'business' || value != null,
  )
  @Transform(trim)
  @IsString()
  @Length(1, 64)
  businessNumber?: string | null;

  @ValidateIf(
    (body: SubmitRegistrationDto, value: unknown) =>
      body.organizationType === 'building' || value != null,
  )
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  buildingName?: string | null;

  @ValidateIf(
    (body: SubmitRegistrationDto, value: unknown) =>
      body.organizationType === 'building' || value != null,
  )
  @IsInt()
  @Min(1)
  @Max(maxInteger)
  unitCount?: number | null;
}

export class VerifyRegistrationDto {
  @IsString()
  @MaxLength(64)
  code!: string;
}

export class ListRegistrationsDto extends PaginationDto {
  @IsOptional()
  @IsIn(registrationRequestStatus.enumValues)
  status?: RegistrationRequest['status'];
}

export class ReviewRegistrationDto {
  @IsIn(['approve', 'reject'])
  decision!: 'approve' | 'reject';

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID()
  quoteId?: string;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(billingPeriod.enumValues)
  billingPeriod?: (typeof billingPeriod.enumValues)[number];

  @ValidateIf(
    (body: ReviewRegistrationDto, value: unknown) => body.decision === 'reject' || value != null,
  )
  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  reason?: string | null;
}
