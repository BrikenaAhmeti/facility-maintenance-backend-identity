import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { Audited } from '../audit/audit-http';
import type { Request } from 'express';
import { EmailDto } from '../auth/auth-dto';
import { requestIp } from '../auth/auth-rate-limit';
import { Public } from '../shared/auth-decorators';
import { RetryPaymentDto } from './billing-dto';
import {
  invalidRecoveryLink,
  RenewalRecoveryCheckoutCommand,
  RequestRenewalRecoveryCommand,
} from './renewal-recovery';

function readRecoveryCredential(authorization?: string) {
  const token = /^Bearer +([\w-]{43})$/i.exec(authorization ?? '')?.[1];
  if (!token) throw invalidRecoveryLink();
  return token;
}

@Public()
@Controller('subscription-recovery')
export class RenewalRecoveryController {
  private readonly logger = new Logger(RenewalRecoveryController.name);

  constructor(private readonly commands: CommandBus) {}

  @Post('request')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  request(@Body() { email }: EmailDto, @Req() request: Request) {
    void this.commands
      .execute(new RequestRenewalRecoveryCommand(email, requestIp(request)))
      .catch(() => {
        this.logger.error('Could not request renewal recovery');
      });
  }

  @Get(':id')
  @Audited('billing.read_recovery', 'subscription', 'record')
  @Header('Cache-Control', 'no-store')
  status(@Param('id', ParseUUIDPipe) id: string, @Headers('authorization') authorization?: string) {
    return this.commands.execute(
      new RenewalRecoveryCheckoutCommand(id, readRecoveryCredential(authorization), false),
    );
  }

  @Post(':id/checkout')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  checkout(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { testOutcome }: RetryPaymentDto,
    @Headers('authorization') authorization?: string,
  ) {
    return this.commands.execute(
      new RenewalRecoveryCheckoutCommand(
        id,
        readRecoveryCredential(authorization),
        true,
        testOutcome,
      ),
    );
  }
}
