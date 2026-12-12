import { Module } from '@nestjs/common';
import { AccessTokenSigner } from './auth/access-token';
import { LoginHandler, LogoutHandler, RefreshHandler } from './auth/auth-commands';
import { AuthController } from './auth/auth-controller';
import { AuthSessions } from './auth/auth-sessions';
import { LoginIpGuard, LoginRateLimit } from './auth/login-rate-limit';
import { Database } from './database/database';
import { HealthController } from './health/health-controller';
import { SharedModule } from './shared/shared-module';

@Module({
  imports: [SharedModule.forService('identity')],
  controllers: [HealthController, AuthController],
  providers: [
    Database,
    AccessTokenSigner,
    AuthSessions,
    LoginRateLimit,
    LoginIpGuard,
    LoginHandler,
    RefreshHandler,
    LogoutHandler,
  ],
})
export class AppModule {}
