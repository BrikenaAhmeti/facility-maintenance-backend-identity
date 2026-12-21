import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Audited } from '../audit/audit-http';
import { IsIn, IsString, IsUUID, Length, ValidateIf } from 'class-validator';
import { paymentOutcome } from '../database/checkout-schema';
import { Public } from '../shared/auth-decorators';
import { StartCheckoutCommand } from './checkout-commands';
import { readCheckoutCredential } from './checkout-credential';
import { GetCheckoutQuery } from './checkout-queries';
import { SettlePaymentCommand } from './payment-settlement';
import type { PaymentOutcome } from './test-payment-adapter';

class StartCheckoutDto {
  @IsUUID()
  registrationRequestId!: string;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(paymentOutcome.enumValues)
  testOutcome?: PaymentOutcome;
}

class PaymentCallbackDto {
  @IsString()
  @Length(1, 2048)
  callback!: string;
}

@Public()
@Controller('checkout')
export class CheckoutController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  start(
    @Body() { registrationRequestId, testOutcome }: StartCheckoutDto,
    @Headers('authorization') authorization?: string,
  ) {
    const credential = readCheckoutCredential(authorization);
    return this.commands.execute(
      new StartCheckoutCommand(registrationRequestId, credential, testOutcome),
    );
  }

  @Post('payment-callback')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async callback(@Body() { callback }: PaymentCallbackDto) {
    const { status } = await this.commands.execute(new SettlePaymentCommand(callback));
    return { status };
  }

  @Get(':registrationRequestId')
  @Audited('checkout.read', 'registration', 'record')
  @Header('Cache-Control', 'no-store')
  status(
    @Param('registrationRequestId', ParseUUIDPipe) registrationRequestId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const credential = readCheckoutCredential(authorization);
    return this.queries.execute(new GetCheckoutQuery(registrationRequestId, credential));
  }
}
