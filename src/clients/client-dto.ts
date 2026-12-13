import { Transform, Type } from 'class-transformer';
import {
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { InvitationRecipientDto } from '../auth/auth-dto';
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
