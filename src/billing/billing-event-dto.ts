import { Type } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const notNull = (_: unknown, value: unknown) => value !== null;

class WorkOrderPart {
  @IsString()
  @Length(1, 160)
  name!: string;

  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  quantity!: number;

  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  unitPriceCents!: number;
}

export class ApprovedWorkOrderChargesEvent {
  @IsUUID()
  workOrderId!: string;

  @IsUUID()
  clientId!: string;

  @IsUUID()
  siteRef!: string;

  @IsUUID()
  subscriptionId!: string;

  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  estimateRevision!: number;

  @IsUUID()
  approvedBy!: string;

  @IsISO8601({ strict: true, strictSeparator: true })
  confirmedAt!: string;

  @IsIn(['EUR'])
  currency!: 'EUR';

  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  minutes!: number;

  @IsIn([60])
  includedMinutes!: number;

  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  excessMinutes!: number;

  @IsArray()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => WorkOrderPart)
  parts!: WorkOrderPart[];

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  partsCents!: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  laborCents!: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  additionalVisitCents!: number;

  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  totalCents!: number;
}

export class WorkOrderUsageEvent {
  @IsUUID()
  clientId!: string;

  @IsUUID()
  siteRef!: string;

  @IsInt()
  @Min(1)
  @Max(9999)
  year!: number;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  revision!: number;

  @ValidateIf(notNull)
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  membershipRevision!: number | null;

  @ValidateIf(notNull)
  @IsUUID()
  subscriptionId!: string | null;

  @ValidateIf(notNull)
  @IsUUID()
  planVersionId!: string | null;

  @IsBoolean()
  siteOnPlan!: boolean;

  @ValidateIf(notNull)
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  includedVisitLimit!: number | null;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  reservedVisits!: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  consumedVisits!: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  reservedIncludedVisits!: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  consumedIncludedVisits!: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  unresolvedJobs!: number;
}

class LayoutCounts {
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  activeSites!: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  activeNodes!: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  registeredAcUnits!: number;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  coveredUnits!: number;
}

class SiteLayoutCounts extends LayoutCounts {
  @IsUUID()
  siteRef!: string;

  @IsString()
  @Length(1, 120)
  city!: string;
}

export class LayoutUsageEvent extends LayoutCounts {
  @IsUUID()
  clientId!: string;

  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((site: SiteLayoutCounts | null) => site?.siteRef)
  @ValidateNested({ each: true })
  @Type(() => SiteLayoutCounts)
  sites!: SiteLayoutCounts[];
}
