import { IsArray, IsIn, IsOptional, IsString, IsUUID, Matches, ValidateIf } from 'class-validator';
import { InvitationRecipientDto } from '../auth/auth-dto';
import { userRole, userStatus, type User } from '../database/identity-schema';
import { SearchPaginationDto } from '../pagination';

export class InviteUserDto extends InvitationRecipientDto {
  @IsIn(userRole.enumValues)
  role!: User['role'];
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
