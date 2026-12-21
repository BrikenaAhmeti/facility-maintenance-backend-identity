import {
  Body,
  Controller,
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
import { RecordCashPermissionDto } from '../billing/billing-dto';
import { SetCashPermissionCommand } from '../billing/cash-recording';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { userInviters, userManagers, userReaders } from './user-management-access';
import {
  InviteUserCommand,
  ResendInvitationCommand,
  SetManageMaintenanceCommand,
  UpdateUserCommand,
  UpdateUserStatusCommand,
} from './user-management-commands';
import {
  InviteUserDto,
  ListUsersDto,
  ManageMaintenancePermissionDto,
  UpdateUserDto,
  UpdateUserStatusDto,
} from './user-management-dto';
import { ListUsersQuery } from './user-management-queries';

@Roles(...userManagers)
@Controller('users')
export class UserManagementController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Post('invitations')
  @Audited('user.invite', 'user')
  @Roles(...userInviters)
  @Header('Cache-Control', 'no-store')
  invite(@CurrentUser() { sub }: AuthenticatedUser, @Body() body: InviteUserDto) {
    return this.commands.execute(new InviteUserCommand(sub, body));
  }

  @Get()
  @Audited('user.list', 'user', 'list')
  @Roles(...userReaders)
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() { sub }: AuthenticatedUser, @Query() filters: ListUsersDto) {
    return this.queries.execute(new ListUsersQuery(sub, filters));
  }

  @Patch(':id')
  @Audited('user.update', 'user')
  @Header('Cache-Control', 'no-store')
  update(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateUserDto,
  ) {
    return this.commands.execute(new UpdateUserCommand(sub, id, body));
  }

  @Patch(':id/status')
  @Audited('user.change_status', 'user')
  @Header('Cache-Control', 'no-store')
  updateStatus(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { status }: UpdateUserStatusDto,
  ) {
    return this.commands.execute(new UpdateUserStatusCommand(sub, id, status));
  }

  @Patch(':id/permissions/record-cash')
  @Audited('user.record_cash_permission', 'user')
  @Roles('platform_admin')
  @Header('Cache-Control', 'no-store')
  setCashPermission(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { granted }: RecordCashPermissionDto,
  ) {
    return this.commands.execute(new SetCashPermissionCommand(sub, id, granted));
  }

  @Patch(':id/permissions/manage-maintenance')
  @Audited('user.manage_maintenance_permission', 'user')
  @Roles('client_admin')
  @Header('Cache-Control', 'no-store')
  setManageMaintenance(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { granted }: ManageMaintenancePermissionDto,
  ) {
    return this.commands.execute(new SetManageMaintenanceCommand(sub, id, granted));
  }

  @Post(':id/resend-invitation')
  @Audited('user.resend_invitation', 'user')
  @Roles(...userInviters)
  @HttpCode(HttpStatus.NO_CONTENT)
  async resend(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.commands.execute(new ResendInvitationCommand(sub, id));
  }
}
