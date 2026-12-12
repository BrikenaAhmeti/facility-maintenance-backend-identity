import { Body, Controller, Get, Header, HttpCode, HttpStatus, Patch } from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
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
  @Header('Cache-Control', 'no-store')
  getProfile(@CurrentUser() { sub }: AuthenticatedUser) {
    return this.queries.execute(new GetProfileQuery(sub));
  }

  @Patch()
  @Header('Cache-Control', 'no-store')
  updateProfile(@CurrentUser() { sub }: AuthenticatedUser, @Body() body: UpdateProfileDto) {
    return this.commands.execute(new UpdateProfileCommand(sub, body));
  }

  @Patch('password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Body() { currentPassword, newPassword }: ChangePasswordDto,
  ) {
    await this.commands.execute(new ChangePasswordCommand(sub, currentPassword, newPassword));
  }
}
