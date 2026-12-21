import { UnprocessableEntityException } from '@nestjs/common';
import type { SubscriptionProration } from '../database/checkout-schema';
import { calendarDate, dateStart } from './billing-calendar';

export function prorateSubscriptionIncrease(
  startsAt: Date,
  endsAt: Date,
  now: Date,
  termDifferenceCents: number,
  prepaidDifferenceCents = 0,
): SubscriptionProration {
  const days = (date: Date) => dateStart(calendarDate(date)).getTime() / 86_400_000;
  const termDays = days(endsAt) - days(startsAt);
  const remainingDays = Math.max(0, Math.min(termDays, days(endsAt) - days(now)));
  const denominator = BigInt(termDays);
  const prorated =
    denominator > 0n
      ? (BigInt(termDifferenceCents) * BigInt(remainingDays) + denominator / 2n) / denominator
      : 0n;
  const total = prorated + BigInt(prepaidDifferenceCents);
  if (total < 0 || total > 2_147_483_647n)
    throw new UnprocessableEntityException({
      code: 'INVOICE_TOTAL_OUT_OF_RANGE',
      message: 'The prorated amount is outside the supported range',
    });
  return {
    termDays,
    remainingDays,
    termDifferenceCents,
    prepaidDifferenceCents,
    amountCents: Number(total),
  };
}
