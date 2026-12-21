import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { isEmail } from 'class-validator';
import type { CookieOptions, Request, Response } from 'express';
import { Audited } from '../audit/audit-http';
import type { AuthClient } from '../database/identity-schema';
import { apiPrefix } from '../environment';
import { Public } from '../shared/auth-decorators';
import { isRecord } from '../shared/event';
import { SharedConfig } from '../shared/shared-config';
import { ActivateCommand, ForgotPasswordCommand, ResetPasswordCommand } from './account-commands';
import { LoginCommand, LogoutCommand, RefreshCommand } from './auth-commands';
import { ActivateDto, LoginDto, ResetPasswordDto, SessionDto } from './auth-dto';
import { LoginIpGuard, requestIp } from './auth-rate-limit';
import type { SessionCredentials, SessionTokens } from './auth-sessions';
import { invalidOrigin } from './identity-request-guards';

export const refreshCookie = '__Secure-refresh-token';
export const refreshCookiePath = `/${apiPrefix}/auth`;
const cookieOptions: CookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'none',
  path: refreshCookiePath,
};

function sendTokens(response: Response, client: AuthClient, tokens: SessionTokens) {
  const { accessToken, refreshToken, refreshExpiresAt } = tokens;
  if (client === 'mobile') return { accessToken, refreshToken };

  response.cookie(refreshCookie, refreshToken, {
    ...cookieOptions,
    maxAge: Math.max(0, refreshExpiresAt.getTime() - Date.now()),
  });
  return { accessToken };
}

@Public()
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly commands: CommandBus,
    private readonly config: SharedConfig,
  ) {}

  @Post('login')
  @Audited('auth.login', 'session')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @UseGuards(LoginIpGuard)
  async login(
    @Body() body: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (body.client === 'web') this.checkWebOrigin(request);

    const tokens = await this.commands.execute(
      new LoginCommand(body.email, body.password, body.client),
    );
    return sendTokens(response, body.client, tokens);
  }

  @Post('refresh')
  @Audited('auth.refresh', 'session')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async refresh(
    @Body() body: SessionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const credentials = this.credentials(request, body);
    try {
      const tokens = await this.commands.execute(new RefreshCommand(credentials));
      return sendTokens(response, credentials.client, tokens);
    } catch (error) {
      if (
        credentials.client === 'web' &&
        (error instanceof UnauthorizedException || error instanceof ForbiddenException)
      ) {
        response.clearCookie(refreshCookie, cookieOptions);
      }
      throw error;
    }
  }

  @Post('logout')
  @Audited('auth.logout', 'session')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Body() body: SessionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const credentials = this.credentials(request, body);
    await this.commands.execute(new LogoutCommand(credentials));
    if (credentials.client === 'web') response.clearCookie(refreshCookie, cookieOptions);
  }

  @Post('activate')
  @Audited('auth.activate', 'user')
  @HttpCode(HttpStatus.NO_CONTENT)
  async activate(@Body() { token, password }: ActivateDto) {
    await this.commands.execute(new ActivateCommand(token, password));
  }

  @Post('forgot-password')
  @Audited('auth.forgot_password', 'user')
  @HttpCode(HttpStatus.NO_CONTENT)
  forgotPassword(@Body() body: unknown, @Req() request: Request) {
    if (!isRecord(body) || Object.keys(body).length !== 1 || typeof body.email !== 'string') return;

    const email = body.email.trim().toLowerCase();
    if (email.length > 254 || !isEmail(email)) return;

    void this.commands.execute(new ForgotPasswordCommand(email, requestIp(request))).catch(() => {
      this.logger.error('Could not request a password reset');
    });
  }

  @Post('reset-password')
  @Audited('auth.reset_password', 'user')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resetPassword(
    @Body() { email, code, password }: ResetPasswordDto,
    @Req() request: Request,
  ) {
    await this.commands.execute(
      new ResetPasswordCommand(email, code, password, requestIp(request)),
    );
  }

  private credentials(request: Request, body?: SessionDto): SessionCredentials {
    const cookie = request
      .get('cookie')
      ?.split(';')
      .map((pair) => pair.trim())
      .find((pair) => pair.startsWith(`${refreshCookie}=`))
      ?.slice(refreshCookie.length + 1);
    const client = body?.client ?? (body?.refreshToken == null ? 'web' : 'mobile');
    if (
      (client === 'web' && body?.refreshToken != null) ||
      (client === 'mobile' && cookie !== undefined)
    ) {
      throw new BadRequestException('Provide a web cookie or a mobile refresh token');
    }
    if (client === 'web') this.checkWebOrigin(request);

    return { client, refreshToken: client === 'web' ? cookie : body?.refreshToken };
  }

  private checkWebOrigin(request: Request) {
    if (!this.config.allowsOrigin(request.get('origin'))) throw invalidOrigin();
  }
}
