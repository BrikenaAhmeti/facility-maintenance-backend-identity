import { Body, Controller, Header, Post } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { Public } from '../shared/auth-decorators';
import { CreateQuoteCommand } from './quote-command';
import { CreateQuoteDto } from './quote-dto';

@Controller('quotes')
export class QuoteController {
  constructor(private readonly commands: CommandBus) {}

  @Public()
  @Post()
  @Header('Cache-Control', 'no-store')
  create(@Body() body: CreateQuoteDto) {
    return this.commands.execute(new CreateQuoteCommand(body));
  }
}
