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
import { IsUUID } from 'class-validator';
import { Public } from '../shared/auth-decorators';
import { StartCheckoutCommand } from './checkout-commands';
import { readCheckoutCredential } from './checkout-credential';
import { GetCheckoutQuery } from './checkout-queries';

class StartCheckoutDto {
  @IsUUID()
  registrationRequestId!: string;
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
    @Body() { registrationRequestId }: StartCheckoutDto,
    @Headers('authorization') authorization?: string,
  ) {
    const credential = readCheckoutCredential(authorization);
    return this.commands.execute(new StartCheckoutCommand(registrationRequestId, credential));
  }

  @Get(':registrationRequestId')
  @Header('Cache-Control', 'no-store')
  status(
    @Param('registrationRequestId', ParseUUIDPipe) registrationRequestId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const credential = readCheckoutCredential(authorization);
    return this.queries.execute(new GetCheckoutQuery(registrationRequestId, credential));
  }
}
