import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  NotEquals,
  ValidateIf,
} from 'class-validator';
import { paymentOutcome } from '../database/checkout-schema';
import { PaginationDto } from '../pagination';
import type { PaymentOutcome } from '../checkout/test-payment-adapter';

export const billingDatePattern = /^[1-9]\d{3}-\d{2}-\d{2}$/;

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

export class RetryPaymentDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(paymentOutcome.enumValues)
  testOutcome?: PaymentOutcome;
}

export class RenewSubscriptionDto extends RetryPaymentDto {
  @Matches(billingDatePattern)
  @IsDateString({ strict: true })
  renewalOn!: string;
}

class CashPeriodsDto {
  @IsInt()
  @Min(1)
  @Max(12)
  periods = 1;
}

export class CashPreviewDto extends CashPeriodsDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Matches(billingDatePattern)
  @IsDateString({ strict: true })
  collectedOn?: string;
}

export class RecordCashDto extends CashPeriodsDto {
  @Matches(billingDatePattern)
  @IsDateString({ strict: true })
  collectedOn!: string;

  @Matches(billingDatePattern)
  @IsDateString({ strict: true })
  startsOn!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 120)
  reference!: string;

  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  amountCents!: number;
}

export class CashCorrectionDto {
  @IsInt()
  @Min(-2_147_483_647)
  @Max(2_147_483_647)
  @NotEquals(0)
  deltaCents!: number;

  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  reason!: string;
}

export class RecordCashPermissionDto {
  @IsBoolean()
  granted!: boolean;
}

export class InvoiceFiltersDto extends PaginationDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID()
  organizationId?: string;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID()
  subscriptionId?: string;
}
