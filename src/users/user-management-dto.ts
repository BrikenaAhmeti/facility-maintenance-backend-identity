import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { InvitationRecipientDto } from '../auth/auth-dto';
import { userRole, userStatus, type User } from '../database/identity-schema';
import { SearchPaginationDto } from '../pagination';

const codePattern = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const whenDefined = (_: unknown, value: unknown) => value !== undefined;

function TeamCodes() {
  return applyDecorators(
    Transform(({ value }: { value: unknown }) =>
      Array.isArray(value)
        ? value.map((code: unknown) =>
            typeof code === 'string' ? code.trim().toLowerCase() : code,
          )
        : value,
    ),
    ValidateIf(whenDefined),
    IsArray(),
    ArrayUnique(),
    IsString({ each: true }),
    Matches(codePattern, { each: true }),
    MaxLength(64, { each: true }),
  );
}

export class InviteUserDto extends InvitationRecipientDto {
  @IsIn(userRole.enumValues)
  role!: User['role'];

  @TeamCodes()
  cityCodes?: string[];

  @TeamCodes()
  skills?: string[];

  @ValidateIf(whenDefined)
  @IsBoolean()
  allSkills?: boolean;
}

export class ListUsersDto extends SearchPaginationDto {
  @IsOptional()
  @IsIn(userRole.enumValues)
  role?: User['role'];

  @IsOptional()
  @IsIn(userStatus.enumValues)
  status?: User['status'];

  @IsOptional()
  @IsUUID()
  orgId?: string;
}

export class UpdateUserDto {
  @TeamCodes()
  skills?: string[];

  @TeamCodes()
  cityCodes?: string[];

  @ValidateIf(whenDefined)
  @IsBoolean()
  allSkills?: boolean;

  @ValidateIf(whenDefined)
  @IsArray()
  @IsString({ each: true })
  @Matches(/\S/u, { each: true })
  unitIds?: string[];
}

export class ManageMaintenancePermissionDto {
  @IsBoolean()
  granted!: boolean;
}

export class UpdateUserStatusDto {
  @IsIn(userStatus.enumValues)
  status!: User['status'];
}
