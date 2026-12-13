import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { authClient, userLanguage, type AuthClient, type User } from '../database/identity-schema';

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

export const passwordMinLength = 15;
export const passwordMaxLength = 128;

export class EmailDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class InvitationRecipientDto extends EmailDto {
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  fullName!: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  @Length(1, 32)
  phone?: string | null;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(userLanguage.enumValues)
  language?: User['language'];
}

export class LoginDto extends EmailDto {
  @IsString()
  @IsNotEmpty()
  password!: string;

  @IsIn(authClient.enumValues)
  client!: AuthClient;
}

export class SessionDto {
  @IsOptional()
  @IsIn(authClient.enumValues)
  client?: AuthClient;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  refreshToken?: string;
}

export class ActivateDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;

  @IsString()
  @Length(passwordMinLength, passwordMaxLength)
  @Matches(/\S/u)
  password!: string;
}

export class ResetPasswordDto extends EmailDto {
  @IsString()
  @Matches(/^[0-9]{6}$/)
  code!: string;

  @IsString()
  @Length(passwordMinLength, passwordMaxLength)
  @Matches(/\S/u)
  password!: string;
}
