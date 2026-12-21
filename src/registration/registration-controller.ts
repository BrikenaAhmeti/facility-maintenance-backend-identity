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
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Audited } from '../audit/audit-http';
import { CurrentUser, Public, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import {
  ResendVerificationCommand,
  SubmitRegistrationCommand,
  VerifyRegistrationCommand,
} from './registration-commands';
import {
  ListRegistrationsDto,
  ReviewRegistrationDto,
  SubmitRegistrationDto,
  VerifyRegistrationDto,
} from './registration-dto';
import { GetRegistrationQuery, ListRegistrationsQuery } from './registration-queries';
import { ReviewRegistrationCommand } from './registration-review';

function preferredLanguage(header?: string) {
  return (
    header
      ?.toLowerCase()
      .split(',')
      .map((value) => value.trim().split(/[-;]/, 1)[0])
      .find((language) => language === 'en' || language === 'sq') ?? 'en'
  );
}

@Roles('platform_admin')
@Controller('registration-requests')
export class RegistrationController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Public()
  @Post()
  submit(@Body() body: SubmitRegistrationDto, @Headers('accept-language') language?: string) {
    return this.commands.execute(
      new SubmitRegistrationCommand(body, body.language ?? preferredLanguage(language)),
    );
  }

  @Public()
  @Post(':id/verify')
  @Audited('registration.verify', 'registration')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  verify(@Param('id', ParseUUIDPipe) id: string, @Body() { code }: VerifyRegistrationDto) {
    return this.commands.execute(new VerifyRegistrationCommand(id, code));
  }

  @Public()
  @Post(':id/resend-code')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  resend(@Param('id', ParseUUIDPipe) id: string) {
    return this.commands.execute(new ResendVerificationCommand(id));
  }

  @Get()
  @Audited('registration.list', 'registration', 'list')
  @Header('Cache-Control', 'no-store')
  list(@Query() query: ListRegistrationsDto) {
    return this.queries.execute(new ListRegistrationsQuery(query));
  }

  @Get(':id')
  @Audited('registration.read', 'registration', 'record')
  @Header('Cache-Control', 'no-store')
  details(@Param('id', ParseUUIDPipe) id: string) {
    return this.queries.execute(new GetRegistrationQuery(id));
  }

  @Patch(':id')
  @Audited('registration.review', 'registration')
  @Header('Cache-Control', 'no-store')
  review(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ReviewRegistrationDto,
  ) {
    return this.commands.execute(new ReviewRegistrationCommand(id, user.sub, body));
  }
}
