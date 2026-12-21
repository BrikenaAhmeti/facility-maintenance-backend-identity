import { Body, Controller, Get, Header, HttpCode, HttpStatus, Patch } from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Audited } from '../audit/audit-http';
import { CurrentUser, type AuthenticatedUser } from '../shared/auth-decorators';
import { ChangePasswordCommand, GetProfileQuery, UpdateProfileCommand } from './profile-commands';
import { ChangePasswordDto, UpdateProfileDto } from './profile-dto';

@Controller('users/me')
export class ProfileController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Get()
  @Audited('user.read_profile', 'user', 'record')
  @Header('Cache-Control', 'no-store')
  getProfile(@CurrentUser() { sub }: AuthenticatedUser) {
    return this.queries.execute(new GetProfileQuery(sub));
  }

  @Patch()
  @Audited('user.update_profile', 'user')
  @Header('Cache-Control', 'no-store')
  updateProfile(@CurrentUser() { sub }: AuthenticatedUser, @Body() body: UpdateProfileDto) {
    return this.commands.execute(new UpdateProfileCommand(sub, body));
  }

  @Patch('password')
  @Audited('user.change_password', 'user')
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Body() { currentPassword, newPassword }: ChangePasswordDto,
  ) {
    await this.commands.execute(new ChangePasswordCommand(sub, currentPassword, newPassword));
  }
}
