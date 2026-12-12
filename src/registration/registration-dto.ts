import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  maintenanceMode,
  organizationType,
  registrationRequestStatus,
  userLanguage,
  type RegistrationRequest,
} from '../database/identity-schema';

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

function queryInteger({ value }: { value: unknown }) {
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
}

const maxInteger = 2_147_483_647;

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

export class ListRegistrationsDto {
  @IsOptional()
  @IsIn(registrationRequestStatus.enumValues)
  status?: RegistrationRequest['status'];

  @Transform(queryInteger)
  @IsInt()
  @Min(1)
  @Max(maxInteger)
  page = 1;

  @Transform(queryInteger)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;
}

export class ReviewRegistrationDto {
  @IsIn(['approve', 'reject'])
  decision!: 'approve' | 'reject';

  @ValidateIf(
    (body: ReviewRegistrationDto, value: unknown) => body.decision === 'reject' || value != null,
  )
  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  reason?: string | null;
}
