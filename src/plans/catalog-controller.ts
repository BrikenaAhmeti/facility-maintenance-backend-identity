import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { CurrentUser, Public, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { EditCatalogCommand, ListCatalogQuery } from './catalog-commands';
import {
  CreateCatalogEntryDto,
  CreateSegmentDto,
  UpdateCatalogEntryDto,
  UpdateSegmentDto,
} from './plan-dto';
import { planAdmins } from './plan-store';

@Roles(...planAdmins)
@Controller()
export class CatalogController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Public()
  @Get('segments')
  listSegments() {
    return this.queries.execute(new ListCatalogQuery('segments'));
  }

  @Post('segments')
  createSegment(@CurrentUser() { sub }: AuthenticatedUser, @Body() input: CreateSegmentDto) {
    return this.commands.execute(new EditCatalogCommand(sub, { type: 'createSegment', input }));
  }

  @Patch('segments/:code')
  updateSegment(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('code') code: string,
    @Body() input: UpdateSegmentDto,
  ) {
    return this.commands.execute(
      new EditCatalogCommand(sub, { type: 'updateSegment', code, input }),
    );
  }

  @Public()
  @Get('cities')
  listCities() {
    return this.queries.execute(new ListCatalogQuery('cities'));
  }

  @Post('cities')
  createCity(@CurrentUser() { sub }: AuthenticatedUser, @Body() input: CreateCatalogEntryDto) {
    return this.commands.execute(new EditCatalogCommand(sub, { type: 'createCity', input }));
  }

  @Patch('cities/:code')
  updateCity(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('code') code: string,
    @Body() input: UpdateCatalogEntryDto,
  ) {
    return this.commands.execute(new EditCatalogCommand(sub, { type: 'updateCity', code, input }));
  }
}
