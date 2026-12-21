import 'reflect-metadata';
import { RequestMethod, type NestApplicationOptions } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { AppModule } from './app-module';
import { AuditAttemptGuard, AuditExceptionFilter, AuditReads } from './audit/audit-http';
import { CurrentMembershipGuard, IdentityRequestGuard } from './auth/identity-request-guards';
import { apiPrefix, parsePort } from './environment';
import { JwtGuard, RolesGuard } from './shared/auth-guards';
import { metricsPath } from './shared/metrics';
import { SharedModule } from './shared/shared-module';

export async function createApp(options: NestApplicationOptions = {}) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    abortOnError: false,
    bufferLogs: options.logger === undefined,
    ...options,
  });
  const trustedProxies = process.env.TRUST_PROXY?.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (trustedProxies?.length) app.set('trust proxy', trustedProxies);
  SharedModule.configure(app, options);
  app.useGlobalGuards(
    app.get(AuditAttemptGuard),
    app.get(IdentityRequestGuard),
    app.get(JwtGuard),
    app.get(CurrentMembershipGuard),
    app.get(RolesGuard),
  );
  app.useGlobalInterceptors(app.get(AuditReads));
  app.useGlobalFilters(app.get(AuditExceptionFilter));
  app.setGlobalPrefix(apiPrefix, {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: metricsPath, method: RequestMethod.GET },
    ],
  });

  return app;
}

async function bootstrap() {
  if (existsSync('.env')) loadEnvFile();

  const port = parsePort(process.env.PORT);
  const app = await createApp();
  app.enableShutdownHooks();
  await app.listen(port);
}

if (require.main === module) void bootstrap();
