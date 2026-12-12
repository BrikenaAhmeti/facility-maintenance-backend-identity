import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { authClient, type AuthClient } from '../database/identity-schema';

export class LoginDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @MaxLength(254)
  email!: string;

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
