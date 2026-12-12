import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateIf,
} from 'class-validator';
import { passwordMaxLength, passwordMinLength } from '../auth/auth-dto';
import { userLanguage, type User } from '../database/identity-schema';

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

export class UpdateProfileDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  fullName?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 32)
  phone?: string | null;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(userLanguage.enumValues)
  language?: User['language'];
}

export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  currentPassword!: string;

  @IsString()
  @Length(passwordMinLength, passwordMaxLength)
  @Matches(/\S/u)
  newPassword!: string;
}
