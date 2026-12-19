import { Transform, Type } from 'class-transformer';
import {
  IsDateString,
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { InvitationRecipientDto } from '../auth/auth-dto';
import { billingDatePattern } from '../billing/billing-dto';
import { billingPeriod, type Subscription } from '../database/checkout-schema';
import {
  maintenanceMode,
  organizationStatus,
  organizationType,
  type Organization,
} from '../database/identity-schema';

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

class ClientDetailsDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 64)
  businessNumber?: string | null;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  buildingName?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  unitCount?: number | null;
}

class ClientAccessGrantDto {
  @Matches(billingDatePattern)
  @IsDateString({ strict: true })
  validThrough!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  reason!: string;
}

export class CreateClientDto extends ClientDetailsDto {
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name!: string;

  @IsIn(organizationType.enumValues)
  type!: Organization['type'];

  @IsIn(maintenanceMode.enumValues)
  maintenanceMode: Organization['maintenanceMode'] = 'managed';

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => InvitationRecipientDto)
  admin!: InvitationRecipientDto;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID()
  quoteId?: string;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(billingPeriod.enumValues)
  billingPeriod?: Subscription['billingPeriod'];

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => ClientAccessGrantDto)
  grant?: ClientAccessGrantDto;
}

export class UpdateClientDto extends ClientDetailsDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  name?: string;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(organizationType.enumValues)
  type?: Organization['type'];
}

export class UpdateClientModeDto {
  @IsIn(maintenanceMode.enumValues)
  maintenanceMode!: Organization['maintenanceMode'];
}

export class UpdateClientStatusDto {
  @IsIn(organizationStatus.enumValues)
  status!: Organization['status'];
}
