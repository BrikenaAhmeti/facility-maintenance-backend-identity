import { Module } from '@nestjs/common';
import { AccessTokenSigner } from './auth/access-token';
import {
  ActivateHandler,
  ForgotPasswordHandler,
  ResetPasswordHandler,
} from './auth/account-commands';
import { LoginHandler, LogoutHandler, RefreshHandler } from './auth/auth-commands';
import { AuthController } from './auth/auth-controller';
import { AuthKeys } from './auth/auth-keys';
import { AuthRateLimit, LoginIpGuard } from './auth/auth-rate-limit';
import { AuthSessions } from './auth/auth-sessions';
import { IdentityEvents } from './auth/identity-events';
import { Database } from './database/database';
import { HealthController } from './health/health-controller';
import { SharedModule } from './shared/shared-module';
import {
  ChangePasswordHandler,
  GetProfileHandler,
  UpdateProfileHandler,
} from './users/profile-commands';
import { ProfileController } from './users/profile-controller';

@Module({
  imports: [SharedModule.forService('identity')],
  controllers: [HealthController, AuthController, ProfileController],
  providers: [
    Database,
    AuthKeys,
    AccessTokenSigner,
    AuthSessions,
    AuthRateLimit,
    LoginIpGuard,
    IdentityEvents,
    LoginHandler,
    RefreshHandler,
    LogoutHandler,
    ActivateHandler,
    ForgotPasswordHandler,
    ResetPasswordHandler,
    GetProfileHandler,
    UpdateProfileHandler,
    ChangePasswordHandler,
  ],
})
export class AppModule {}
