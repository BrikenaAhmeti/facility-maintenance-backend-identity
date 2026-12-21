import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { Audited } from '../audit/audit-http';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { billingRoles, cashRoles } from './billing-access';
import {
  CashCorrectionDto,
  CashPreviewDto,
  InvoiceFiltersDto,
  RecordCashDto,
  RenewSubscriptionDto,
  RetryPaymentDto,
} from './billing-dto';
import { GetInvoiceQuery, GetSubscriptionQuery, ListInvoicesQuery } from './billing-queries';
import { CorrectCashCommand, PreviewCashQuery, RecordCashCommand } from './cash-recording';
import { receiptPdf } from './receipt-pdf';
import {
  AcceptSubscriptionChangeCommand,
  QuoteSubscriptionChangeCommand,
  ReadSubscriptionChangeQuery,
} from './subscription-change-commands';
import { QuoteSubscriptionChangeDto } from './subscription-change-dto';
import { CancelSubscriptionCommand, PaySubscriptionCommand } from './subscription-commands';

@Roles(...billingRoles)
@Controller('subscriptions')
export class SubscriptionController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Get(':id')
  @Audited('billing.read_subscription', 'subscription', 'record')
  @Header('Cache-Control', 'no-store')
  get(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queries.execute(new GetSubscriptionQuery(sub, id));
  }

  @Post(':id/changes/quote')
  @Audited('billing.quote_plan_change', 'subscription')
  @Header('Cache-Control', 'no-store')
  quoteChange(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: QuoteSubscriptionChangeDto,
  ) {
    return this.commands.execute(new QuoteSubscriptionChangeCommand(sub, id, input));
  }

  @Post(':id/changes/:changeId/accept')
  @Audited('billing.accept_plan_change', 'subscription')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  acceptChange(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
  ) {
    return this.commands.execute(new AcceptSubscriptionChangeCommand(sub, id, changeId));
  }

  @Get(':id/changes/:changeId')
  @Audited('billing.read_plan_change', 'plan_change')
  @Header('Cache-Control', 'no-store')
  change(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
  ) {
    return this.queries.execute(new ReadSubscriptionChangeQuery(sub, id, changeId));
  }

  @Post(':id/renew')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  renew(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { renewalOn, testOutcome }: RenewSubscriptionDto,
  ) {
    return this.commands.execute(
      new PaySubscriptionCommand(sub, { subscriptionId: id, renewalOn }, testOutcome),
    );
  }

  @Post(':id/cancel-at-term-end')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  cancel(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.commands.execute(new CancelSubscriptionCommand(sub, id));
  }

  @Post(':id/cash/preview')
  @Audited('billing.preview_cash', 'subscription')
  @Roles(...cashRoles)
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  previewCash(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CashPreviewDto,
  ) {
    return this.queries.execute(new PreviewCashQuery(sub, id, body));
  }

  @Post(':id/cash')
  @Audited('billing.record_cash', 'subscription')
  @Roles(...cashRoles)
  @Header('Cache-Control', 'no-store')
  recordCash(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RecordCashDto,
  ) {
    return this.commands.execute(new RecordCashCommand(sub, id, body));
  }
}

@Roles(...billingRoles)
@Controller('invoices')
export class InvoiceController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Get()
  @Audited('billing.list_invoices', 'invoice', 'list')
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() { sub }: AuthenticatedUser, @Query() filters: InvoiceFiltersDto) {
    return this.queries.execute(new ListInvoicesQuery(sub, filters));
  }

  @Get(':id')
  @Audited('billing.read_invoice', 'invoice', 'record')
  @Header('Cache-Control', 'no-store')
  get(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queries.execute(new GetInvoiceQuery(sub, id));
  }

  @Get(':id/receipt.pdf')
  @Audited('billing.read_receipt', 'invoice')
  @Header('Cache-Control', 'no-store')
  async receipt(@CurrentUser() { sub }: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    const invoice = await this.queries.execute(new GetInvoiceQuery(sub, id, true));
    const receipt = await receiptPdf(invoice);
    return new StreamableFile(receipt.data, {
      type: 'application/pdf',
      disposition: 'attachment; filename="receipt-' + receipt.id + '.pdf"',
    });
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  retry(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { testOutcome }: RetryPaymentDto,
  ) {
    return this.commands.execute(new PaySubscriptionCommand(sub, { invoiceId: id }, testOutcome));
  }

  @Post(':id/cash-corrections')
  @Audited('billing.correct_cash', 'invoice')
  @Roles(...cashRoles)
  @Header('Cache-Control', 'no-store')
  correctCash(
    @CurrentUser() { sub }: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CashCorrectionDto,
  ) {
    return this.commands.execute(new CorrectCashCommand(sub, id, body));
  }
}
