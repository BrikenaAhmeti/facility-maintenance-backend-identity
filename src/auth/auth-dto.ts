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
} from 'class-validator';
import { authClient, type AuthClient } from '../database/identity-schema';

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
