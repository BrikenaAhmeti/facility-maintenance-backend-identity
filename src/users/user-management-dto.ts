import { Transform } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { EmailDto } from '../auth/auth-dto';
import { userLanguage, userRole, userStatus, type User } from '../database/identity-schema';

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

function queryInteger({ value }: { value: unknown }) {
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
}

export class InviteUserDto extends EmailDto {
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  fullName!: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  @Length(1, 32)
  phone?: string | null;

  @IsIn(userRole.enumValues)
  role!: User['role'];

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(userLanguage.enumValues)
  language?: User['language'];
}

export class ListUsersDto {
  @IsOptional()
  @IsIn(userRole.enumValues)
  role?: User['role'];

  @IsOptional()
  @IsIn(userStatus.enumValues)
  status?: User['status'];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(254)
  search?: string;

  @IsOptional()
  @IsUUID()
  orgId?: string;

  @Transform(queryInteger)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  page = 1;

  @Transform(queryInteger)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;
}

export class UpdateUserDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsArray()
  @IsString({ each: true })
  @Matches(/\S/u, { each: true })
  skills?: string[];

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsArray()
  @IsString({ each: true })
  @Matches(/\S/u, { each: true })
  unitIds?: string[];
}

export class UpdateUserStatusDto {
  @IsIn(userStatus.enumValues)
  status!: User['status'];
}
