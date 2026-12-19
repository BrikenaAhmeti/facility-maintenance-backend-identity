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
import { RecordCashPermissionDto } from '../billing/billing-dto';
import { SetCashPermissionCommand } from '../billing/cash-recording';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { userManagers, userReaders } from './user-management-access';
import {
  InviteUserCommand,
  ResendInvitationCommand,
  UpdateUserCommand,
  UpdateUserStatusCommand,
} from './user-management-commands';
import {
  InviteUserDto,
  ListUsersDto,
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
  @Header('Cache-Control', 'no-store')
  invite(@CurrentUser() { sub }: AuthenticatedUser, @Body() body: InviteUserDto) {
    return this.commands.execute(new InviteUserCommand(sub, body));
  }

  @Get()
  @Roles(...userReaders)
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() { sub }: AuthenticatedUser, @Query() filters: ListUsersDto) {
    return this.queries.execute(new ListUsersQuery(sub, filters));
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  update(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateUserDto,
  ) {
    return this.commands.execute(new UpdateUserCommand(sub, id, body));
  }

  @Patch(':id/status')
  @Header('Cache-Control', 'no-store')
  updateStatus(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { status }: UpdateUserStatusDto,
  ) {
    return this.commands.execute(new UpdateUserStatusCommand(sub, id, status));
  }

  @Patch(':id/permissions/record-cash')
  @Roles('platform_admin')
  @Header('Cache-Control', 'no-store')
  setCashPermission(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { granted }: RecordCashPermissionDto,
  ) {
    return this.commands.execute(new SetCashPermissionCommand(sub, id, granted));
  }

  @Post(':id/resend-invitation')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resend(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.commands.execute(new ResendInvitationCommand(sub, id));
  }
}
