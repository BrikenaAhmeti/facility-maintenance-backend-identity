import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { SearchPaginationDto } from '../pagination';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { CreateClientCommand, UpdateClientCommand } from './client-commands';
import {
  CreateClientDto,
  UpdateClientDto,
  UpdateClientModeDto,
  UpdateClientStatusDto,
} from './client-dto';
import { GetClientQuery, ListClientsQuery } from './client-queries';
import { clientManagers } from './client-store';

@Roles(...clientManagers)
@Controller('clients')
export class ClientController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Post()
  @Header('Cache-Control', 'no-store')
  create(@CurrentUser() { sub }: AuthenticatedUser, @Body() body: CreateClientDto) {
    return this.commands.execute(new CreateClientCommand(sub, body));
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() { sub }: AuthenticatedUser, @Query() filters: SearchPaginationDto) {
    return this.queries.execute(new ListClientsQuery(sub, filters));
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  get(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queries.execute(new GetClientQuery(sub, id));
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  update(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateClientDto,
  ) {
    return this.commands.execute(new UpdateClientCommand(sub, id, body));
  }

  @Patch(':id/mode')
  @Header('Cache-Control', 'no-store')
  updateMode(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateClientModeDto,
  ) {
    return this.commands.execute(new UpdateClientCommand(sub, id, body));
  }

  @Patch(':id/status')
  @Header('Cache-Control', 'no-store')
  updateStatus(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateClientStatusDto,
  ) {
    return this.commands.execute(new UpdateClientCommand(sub, id, body));
  }
}
