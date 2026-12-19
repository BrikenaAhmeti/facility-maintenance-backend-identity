import { Transform, Type } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsTimeZone,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { maintenanceMode, organizationType } from '../database/identity-schema';
import type { PlanVersion } from './plan-store';

const codePattern = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const clockTime = /^(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d|24:00:00)$/;
const maxInteger = 2_147_483_647;

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

function withSeconds({ value }: { value: unknown }) {
  return typeof value === 'string' && value.length === 5 ? value + ':00' : value;
}

function provided(_: unknown, value: unknown) {
  return value !== undefined;
}

export class PlanFiltersDto {
  @ValidateIf(provided)
  @IsIn(maintenanceMode.enumValues)
  mode?: PlanVersion['maintenanceMode'];

  @ValidateIf(provided)
  @MaxLength(64)
  @Matches(codePattern)
  segment?: string;
}

class SitePricingDto {
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  includedSites!: number;

  @IsInt()
  @Min(0)
  @Max(maxInteger)
  extraSitePriceCents!: number;
}

class PlanLimitsDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  maxNodes?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  maxTechnicians?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  maxNodesPerSite?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  visitsPerSitePerYear?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  registeredAcUnitsPerSite?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  acCleaningsPerSitePerYear?: number | null;
}

class CoverageDto {
  @IsBoolean()
  covered!: boolean;

  @ValidateIf(provided)
  @IsBoolean()
  emergencyOnly?: boolean;
}

class CategoryCoverageDto extends CoverageDto {
  @MaxLength(64)
  @Matches(codePattern)
  categoryCode!: string;
}

class ItemCoverageDto extends CoverageDto {
  @Transform(trim)
  @IsString()
  @Length(1, 128)
  itemTypeId!: string;
}

class ServiceHoursDto {
  @IsInt()
  @Min(1)
  @Max(7)
  isoWeekday!: number;

  @Transform(withSeconds)
  @Matches(clockTime)
  opensAt!: string;

  @Transform(withSeconds)
  @Matches(clockTime)
  closesAt!: string;

  @IsTimeZone()
  timeZone!: string;
}

export class CreateCatalogEntryDto {
  @MaxLength(64)
  @Matches(codePattern)
  code!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 120)
  nameEn!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 120)
  nameSq!: string;
}

export class UpdateCatalogEntryDto {
  @ValidateIf(provided)
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  nameEn?: string;

  @ValidateIf(provided)
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  nameSq?: string;
}

export class CreateSegmentDto extends CreateCatalogEntryDto {
  @IsIn(organizationType.enumValues)
  organizationType!: (typeof organizationType.enumValues)[number];
}

export class UpdateSegmentDto extends UpdateCatalogEntryDto {
  @ValidateIf(provided)
  @IsIn(organizationType.enumValues)
  organizationType?: (typeof organizationType.enumValues)[number];
}

class AddOnDto extends CreateCatalogEntryDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  priceCents?: number | null;

  @IsOptional()
  @MaxLength(64)
  @Matches(codePattern)
  requiredCategoryCode?: string | null;

  @ValidateIf(provided)
  @IsArray()
  @ArrayUnique()
  @MaxLength(64, { each: true })
  @Matches(codePattern, { each: true })
  segmentCodes?: string[];

  @ValidateIf(provided)
  @IsBoolean()
  extendsHours24x7?: boolean;
}

export class EditPlanDraftDto {
  @ValidateIf(provided)
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name?: string;

  @ValidateIf(provided)
  @IsIn(maintenanceMode.enumValues)
  maintenanceMode?: PlanVersion['maintenanceMode'];

  @ValidateIf(provided)
  @IsInt()
  @Min(1)
  @Max(maxInteger)
  billingIntervalMonths?: number;

  @ValidateIf(provided)
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  basePriceCents?: number;

  @ValidateIf(provided)
  @IsArray()
  @ArrayUnique()
  @MaxLength(64, { each: true })
  @Matches(codePattern, { each: true })
  segmentCodes?: string[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SitePricingDto)
  sitePricing?: SitePricingDto | null;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => PlanLimitsDto)
  limits?: PlanLimitsDto | null;

  @ValidateIf(provided)
  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((row: CategoryCoverageDto | null) => row?.categoryCode)
  @ValidateNested({ each: true })
  @Type(() => CategoryCoverageDto)
  categoryCoverage?: CategoryCoverageDto[];

  @ValidateIf(provided)
  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((row: ItemCoverageDto | null) => row?.itemTypeId)
  @ValidateNested({ each: true })
  @Type(() => ItemCoverageDto)
  itemCoverage?: ItemCoverageDto[];

  @ValidateIf(provided)
  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((row: ServiceHoursDto | null) => row?.isoWeekday + ':' + row?.opensAt)
  @ValidateNested({ each: true })
  @Type(() => ServiceHoursDto)
  serviceHours?: ServiceHoursDto[];

  @ValidateIf(provided)
  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((row: AddOnDto | null) => row?.code)
  @ValidateNested({ each: true })
  @Type(() => AddOnDto)
  addOns?: AddOnDto[];
}

export class CreatePlanDraftDto extends EditPlanDraftDto {
  @MaxLength(64)
  @Matches(codePattern)
  code!: string;
}
