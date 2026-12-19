import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { isIn, isUUID } from 'class-validator';
import { CompactSign, compactVerify } from 'jose';
import { hkdfSync, randomUUID } from 'node:crypto';
import { AuthKeys } from '../auth/auth-keys';
import { paymentOutcome } from '../database/checkout-schema';
import { isRecord } from '../shared/event';

export type PaymentOutcome = (typeof paymentOutcome.enumValues)[number];

type Payment = {
  invoiceId: string;
  reference: string;
  amountCents: number;
  currency: string;
};

export type PaymentResult = Payment & {
  eventId: string;
  outcome: PaymentOutcome;
};

const callbackType = 'identity-test-payment';

function isPaymentResult(value: unknown): value is PaymentResult {
  return (
    isRecord(value) &&
    isUUID(value.eventId, '4') &&
    isUUID(value.invoiceId) &&
    isUUID(value.reference) &&
    typeof value.amountCents === 'number' &&
    Number.isSafeInteger(value.amountCents) &&
    value.amountCents >= 0 &&
    typeof value.currency === 'string' &&
    /^[A-Z]{3}$/.test(value.currency) &&
    isIn(value.outcome, paymentOutcome.enumValues)
  );
}

@Injectable()
export class TestPaymentAdapter {
  private readonly key: Buffer;

  constructor(keys: AuthKeys) {
    const material = keys.signingKey.export({ type: 'pkcs8', format: 'der' });
    this.key = Buffer.from(hkdfSync('sha256', material, '', callbackType, 32));
  }

  requireAvailable() {
    if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
      throw new NotFoundException({
        code: 'TEST_PAYMENT_DISABLED',
        message: 'Test payments are unavailable',
      });
    }
  }

  simulate(payment: Payment, outcome: PaymentOutcome) {
    this.requireAvailable();
    const result: PaymentResult = { ...payment, outcome, eventId: randomUUID() };
    return new CompactSign(Buffer.from(JSON.stringify(result)))
      .setProtectedHeader({ alg: 'HS256', typ: callbackType })
      .sign(this.key);
  }

  async verify(signedResult: string): Promise<PaymentResult> {
    this.requireAvailable();
    try {
      const { payload, protectedHeader } = await compactVerify(signedResult, this.key, {
        algorithms: ['HS256'],
      });
      const result: unknown = JSON.parse(Buffer.from(payload).toString('utf8'));
      if (protectedHeader.typ === callbackType && isPaymentResult(result)) return result;
    } catch {
      throw this.invalidCallback();
    }
    throw this.invalidCallback();
  }

  private invalidCallback() {
    return new UnauthorizedException({
      code: 'PAYMENT_CALLBACK_INVALID',
      message: 'The payment callback could not be verified',
    });
  }
}
