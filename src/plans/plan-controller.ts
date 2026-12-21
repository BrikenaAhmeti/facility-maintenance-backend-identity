import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Audited } from '../audit/audit-http';
import { CurrentUser, Public, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { ChangePlanCommand } from './plan-commands';
import { CreatePlanDraftDto, EditPlanDraftDto, PlanFiltersDto } from './plan-dto';
import { ListPlansQuery, ListPlanVersionsQuery } from './plan-queries';
import { planAdmins } from './plan-store';

@Roles(...planAdmins)
@Controller('plans')
export class PlanController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Public()
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() filters: PlanFiltersDto) {
    return this.queries.execute(new ListPlansQuery(filters));
  }

  @Get('versions')
  @Audited('plan.list_versions', 'plan_version', 'list')
  @Header('Cache-Control', 'no-store')
  versions(@CurrentUser() { sub }: AuthenticatedUser) {
    return this.queries.execute(new ListPlanVersionsQuery(sub));
  }

  @Get('versions/:id')
  @Audited('plan.read_version', 'plan_version', 'record')
  @Header('Cache-Control', 'no-store')
  version(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queries.execute(new ListPlanVersionsQuery(sub, id));
  }

  @Post()
  @Audited('plan.create', 'plan_version')
  create(@CurrentUser() { sub }: AuthenticatedUser, @Body() input: CreatePlanDraftDto) {
    return this.commands.execute(new ChangePlanCommand(sub, { type: 'create', input }));
  }

  @Patch(':id')
  @Audited('plan.edit', 'plan_version')
  edit(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: EditPlanDraftDto,
  ) {
    return this.commands.execute(new ChangePlanCommand(sub, { type: 'edit', id, input }));
  }

  @Post(':id/publish')
  @Audited('plan.publish', 'plan_version')
  @HttpCode(HttpStatus.OK)
  publish(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.commands.execute(new ChangePlanCommand(sub, { type: 'publish', id }));
  }

  @Post(':id/archive')
  @Audited('plan.archive', 'plan_version')
  @HttpCode(HttpStatus.OK)
  archive(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.commands.execute(new ChangePlanCommand(sub, { type: 'archive', id }));
  }

  @Delete(':id')
  @Audited('plan.delete', 'plan_version')
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.commands.execute(new ChangePlanCommand(sub, { type: 'delete', id }));
  }
}
