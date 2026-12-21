import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Audited } from '../audit/audit-http';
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
  @Audited('segment.create', 'customer_segment')
  createSegment(@CurrentUser() { sub }: AuthenticatedUser, @Body() input: CreateSegmentDto) {
    return this.commands.execute(new EditCatalogCommand(sub, { type: 'createSegment', input }));
  }

  @Patch('segments/:code')
  @Audited('segment.edit', 'customer_segment')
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
  @Audited('city.create', 'city')
  createCity(@CurrentUser() { sub }: AuthenticatedUser, @Body() input: CreateCatalogEntryDto) {
    return this.commands.execute(new EditCatalogCommand(sub, { type: 'createCity', input }));
  }

  @Patch('cities/:code')
  @Audited('city.edit', 'city')
  updateCity(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('code') code: string,
    @Body() input: UpdateCatalogEntryDto,
  ) {
    return this.commands.execute(new EditCatalogCommand(sub, { type: 'updateCity', code, input }));
  }
}
