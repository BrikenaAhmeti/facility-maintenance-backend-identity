import { desc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Pool } from 'pg';
import { hashToken } from '../src/auth/account-store';
import { AuthKeys } from '../src/auth/auth-keys';
import { AuthSessions } from '../src/auth/auth-sessions';
import { IdentityEvents } from '../src/auth/identity-events';
import { hashPassword } from '../src/auth/password-hash';
import type { InvoiceDetails } from '../src/billing/billing-queries';
import { calendarDate, renewalDeadlines, shiftBillingDays } from '../src/billing/billing-calendar';
import { RenewalSchedule } from '../src/billing/renewal-schedule';
import { Database } from '../src/database/database';
import type { checkoutStatus } from '../src/checkout/checkout-store';
import { TestPaymentAdapter, type PaymentOutcome } from '../src/checkout/test-payment-adapter';
import {
  cashPayments,
  checkoutCredentials,
  invoiceLines,
  invoices,
  paymentAttempts,
  paymentResults,
  receipts,
  registrationQuotes,
  renewalReminders,
  subscriptions,
  subscriptionTerms,
} from '../src/database/checkout-schema';
import { readDatabaseUrl } from '../src/database/database-url';
import {
  emailVerifications,
  identityEvents,
  invitations,
  organizations,
  refreshTokens,
  registrationRequests,
  users,
} from '../src/database/identity-schema';
import { planVersions } from '../src/database/plan-catalog-schema';
import { quotes, type Quote } from '../src/database/quote-schema';
import { seedPlanCatalog } from '../src/database/seed-plan-catalog';
import { IdentityReplay } from '../src/events-replay';
import { createApp } from '../src/main';
import { isRecord, type EventEnvelope, type NewEvent } from '../src/shared/event';
import { EventPublisher } from '../src/shared/event-publisher';

type Checkout = Awaited<ReturnType<typeof checkoutStatus>>;
type Verification = {
  id: string;
  status: 'awaiting_payment';
  checkoutCredential: string;
  checkoutExpiresAt: string;
};

const baseSites = [
  { name: 'North office', city: 'Tirana', address: '10 Park Street', scope: 'business' },
  { name: 'South office', city: 'Tirana', address: '20 Park Street', scope: 'business' },
] as const;

test(
  'registration binds quotes and authorizes checkout',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const url = new URL(readDatabaseUrl());
    const admin = new Pool({ connectionString: url.href });
    const name = 'identity_checkout_' + randomBytes(8).toString('hex');
    url.pathname = '/' + name;
    const pool = new Pool({ connectionString: url.href });
    let created = false;
    context.after(async () => {
      try {
        await pool.end();
        if (created) await admin.query('DROP DATABASE ' + name);
      } finally {
        await admin.end();
      }
    });
    await admin.query('CREATE DATABASE ' + name);
    created = true;
    const database = drizzle(pool);
    await migrate(database, { migrationsFolder: 'migrations' });
    await database.transaction(seedPlanCatalog);
    const [comfort] = await database
      .select()
      .from(planVersions)
      .where(eq(planVersions.code, 'comfort'));
    assert.ok(comfort);

    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
    process.env.DATABASE_URL = url.href;
    process.env.CORS_ORIGIN = 'https://frontend.example.test';
    process.env.API_RATE_LIMIT_PER_MINUTE = '1000';
    process.env.REDIS_URL ??= 'redis://127.0.0.1:1';
    process.env.RABBITMQ_URL ??= 'amqp://127.0.0.1:1';

    const previousMode = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    const app = await createApp({ logger: false });
    try {
      const outbox = app.get(IdentityEvents);
      const startOutbox = outbox.onApplicationBootstrap.bind(outbox);
      context.mock.method(outbox, 'onApplicationBootstrap', () => {});
      const keys = app.get(AuthKeys);
      const [reviewer] = await database
        .insert(users)
        .values({
          email: 'reviewer@example.test',
          fullName: 'Plan Reviewer',
          role: 'platform_admin',
          status: 'active',
          passwordHash: await hashPassword(randomBytes(24).toString('base64url')),
        })
        .returning({ id: users.id });
      await app.listen(0, '127.0.0.1');
      const base = (await app.getUrl()) + '/api/v1';
      const adminToken = await new SignJWT({ roles: ['platform_admin'] })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(reviewer.id)
        .setExpirationTime('5m')
        .sign(privateKey);

      function request(method: string, path: string, body?: object, credential?: string) {
        return fetch(base + path, {
          method,
          headers: {
            ...(body && { 'content-type': 'application/json' }),
            ...(credential && { authorization: 'Bearer ' + credential }),
          },
          body: body && JSON.stringify(body),
        });
      }

      async function checkError(response: Response, status: number, code: string) {
        assert.equal(response.status, status);
        assert.equal(((await response.json()) as { code: string }).code, code);
      }

      async function createQuote(buyerEmail: string, segmentCode = 'business') {
        const response = await request('POST', '/quotes', {
          planVersionId: comfort.id,
          buyerEmail,
          segmentCode,
          sites: baseSites.map(({ city, address, scope }) => ({
            city,
            address,
            scope,
            staffCount: 12,
            extras: { urgent: true },
          })),
        });
        assert.equal(response.status, 201);
        return (await response.json()) as Pick<
          Quote,
          'id' | 'monthlyTotalCents' | 'annualTotalCents'
        >;
      }

      function application(email: string) {
        return {
          email,
          fullName: 'Company Admin',
          organizationName: 'Company',
          businessNumber: 'company-001',
          organizationType: 'business',
          maintenanceMode: 'managed',
          sites: baseSites,
        };
      }

      async function submit(fields: object) {
        const response = await request('POST', '/registration-requests', fields);
        assert.equal(response.status, 201);
        const result = (await response.json()) as { id: string; status: string };
        assert.equal(result.status, 'pending_verification');
        return result.id;
      }

      async function codeFor(id: string) {
        const [verification] = await database
          .select({ id: emailVerifications.id })
          .from(emailVerifications)
          .where(eq(emailVerifications.registrationRequestId, id))
          .orderBy(desc(emailVerifications.createdAt), desc(emailVerifications.id))
          .limit(1);
        assert.ok(verification);
        return keys.verificationCode(verification.id);
      }

      function verify(id: string, code: string) {
        return request('POST', '/registration-requests/' + id + '/verify', { code });
      }

      async function verifyCheckout(id: string, code: string) {
        const response = await verify(id, code);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const verified = (await response.json()) as Verification;
        assert.equal(verified.id, id);
        assert.equal(verified.status, 'awaiting_payment');
        assert.match(verified.checkoutCredential, /^[\w-]{43}$/);
        const remaining = Date.parse(verified.checkoutExpiresAt) - Date.now();
        assert.ok(remaining > 0 && remaining <= 600_000);
        return verified;
      }

      function checkout(id: string, credential: string, testOutcome?: PaymentOutcome) {
        return request('POST', '/checkout', { registrationRequestId: id, testOutcome }, credential);
      }

      async function checkoutResult(id: string, credential: string, testOutcome?: PaymentOutcome) {
        const response = await checkout(id, credential, testOutcome);
        assert.equal(response.status, 200);
        const result = (await response.json()) as Checkout;
        assert.ok(result.invoice);
        assert.ok(result.invoice.paymentAttempt);
        return { result, invoice: result.invoice, attempt: result.invoice.paymentAttempt };
      }

      function status(id: string, credential?: string) {
        return request('GET', '/checkout/' + id, undefined, credential);
      }

      function resend(id: string) {
        return request('POST', '/registration-requests/' + id + '/resend-code');
      }

      async function expireQuote(id: string) {
        await database
          .update(quotes)
          .set({ createdAt: new Date(0), expiresAt: new Date(30 * 60_000) })
          .where(eq(quotes.id, id));
      }

      await context.test(
        'rejects changed addresses, scopes and quotes for another email',
        async () => {
          const email = 'changed@example.test';
          const quote = await createQuote(email);
          const fields = { ...application(email), quoteId: quote.id };
          for (const changed of [{ address: '11 Park Street' }, { scope: 'home' }]) {
            await checkError(
              await request('POST', '/registration-requests', {
                ...fields,
                sites: [{ ...baseSites[0], ...changed }, baseSites[1]],
              }),
              422,
              'QUOTE_SITES_MISMATCH',
            );
          }
          await checkError(
            await request('POST', '/registration-requests', {
              ...fields,
              email: 'other@example.test',
            }),
            404,
            'QUOTE_NOT_FOUND',
          );
          assert.deepEqual(await database.select().from(registrationQuotes), []);
        },
      );

      await context.test('rejects expired quotes before creating a registration', async () => {
        const email = 'expired@example.test';
        const quote = await createQuote(email);
        await expireQuote(quote.id);
        await checkError(
          await request('POST', '/registration-requests', {
            ...application(email),
            quoteId: quote.id,
          }),
          409,
          'QUOTE_EXPIRED',
        );
        assert.deepEqual(
          await database
            .select()
            .from(registrationRequests)
            .where(eq(registrationRequests.email, email)),
          [],
        );
      });

      await context.test('keeps unsupported and legacy applications in manual review', async () => {
        const email = 'manual@example.test';
        const quote = await createQuote(email, 'private');
        const unsupported = await submit({ ...application(email), quoteId: quote.id });
        const legacy = await submit({ ...application('legacy@example.test'), sites: undefined });
        for (const id of [unsupported, legacy]) {
          const verified = await verify(id, await codeFor(id));
          assert.equal(verified.status, 200);
          assert.deepEqual(await verified.json(), { id, status: 'pending' });
        }
        assert.deepEqual(await database.select().from(checkoutCredentials), []);
      });

      await context.test(
        'scopes credentials and creates exactly one invoice across checkout retries',
        async () => {
          const email = 'buyer@example.test';
          const quote = await createQuote(email);
          assert.equal(quote.monthlyTotalCents, 7400);
          assert.equal(quote.annualTotalCents, 74000);
          const id = await submit({
            ...application(email.toUpperCase()),
            quoteId: quote.id,
            billingPeriod: 'annual',
            sites: [
              baseSites[1],
              { ...baseSites[0], city: ' TIRANA ', address: '10  Park Street' },
            ],
          });
          const secondEmail = 'second@example.test';
          const secondQuote = await createQuote(secondEmail);
          const secondId = await submit({ ...application(secondEmail), quoteId: secondQuote.id });
          const second = await verifyCheckout(secondId, await codeFor(secondId));
          await checkError(
            await checkout(id, second.checkoutCredential),
            401,
            'CHECKOUT_CREDENTIAL_INVALID',
          );

          await expireQuote(quote.id);
          const firstCode = await codeFor(id);
          const verified = await verifyCheckout(id, firstCode);
          const credential = verified.checkoutCredential;
          const captured = await status(id, credential);
          assert.equal(captured.status, 200);
          assert.equal(captured.headers.get('cache-control'), 'no-store');
          assert.deepEqual(await captured.json(), {
            registrationRequestId: id,
            status: 'awaiting_payment',
            invoice: null,
          });
          await checkError(await status(id), 401, 'CHECKOUT_CREDENTIAL_INVALID');
          await checkError(
            await status(id, second.checkoutCredential),
            401,
            'CHECKOUT_CREDENTIAL_INVALID',
          );
          await checkError(
            await checkout(secondId, credential),
            401,
            'CHECKOUT_CREDENTIAL_INVALID',
          );

          const manual = await request('GET', '/registration-requests', undefined, adminToken);
          const manualList = (await manual.json()) as { data: { id: string }[] };
          assert.equal(manual.status, 200);
          assert.ok(!manualList.data.some((registration) => registration.id === id));
          const awaiting = await request(
            'GET',
            '/registration-requests?status=awaiting_payment',
            undefined,
            adminToken,
          );
          assert.equal(awaiting.status, 200);
          const waitingList = (await awaiting.json()) as { data: { id: string }[] };
          assert.ok(waitingList.data.some((registration) => registration.id === id));

          const forged = await request(
            'POST',
            '/checkout',
            { registrationRequestId: id, totalCents: 1 },
            credential,
          );
          assert.equal(forged.status, 400);

          const responses = await Promise.all([checkout(id, credential), checkout(id, credential)]);
          assert.deepEqual(
            responses.map(({ status }) => status),
            [200, 200],
          );
          const [first, secondClick] = (await Promise.all(
            responses.map((response) => response.json()),
          )) as Checkout[];
          assert.deepEqual(secondClick, first);
          assert.ok(first.invoice);
          const invoice = first.invoice;
          assert.deepEqual(
            [invoice.totalCents, invoice.currency, invoice.billingPeriod, invoice.status],
            [quote.annualTotalCents, 'EUR', 'annual', 'pending'],
          );
          assert.equal(
            invoice.lines.reduce((total, line) => total + line.quantity * line.unitPriceCents, 0),
            invoice.totalCents,
          );
          assert.equal(
            new Set(invoice.lines.flatMap(({ siteRef }) => (siteRef ? [siteRef] : []))).size,
            2,
          );
          assert.equal(invoice.paymentAttempt?.status, 'pending');
          assert.equal(invoice.receipt, null);
          assert.deepEqual(await (await status(id, credential)).json(), first);
          assert.equal((await database.select().from(subscriptions)).length, 1);
          assert.equal((await database.select().from(invoices)).length, 1);
          assert.equal((await database.select().from(invoiceLines)).length, invoice.lines.length);
          assert.equal((await database.select().from(paymentAttempts)).length, 1);
          assert.deepEqual(await database.select().from(receipts), []);

          await checkError(await resend(id), 409, 'CHECKOUT_CREDENTIAL_ACTIVE');
          const [saved] = await database
            .select()
            .from(checkoutCredentials)
            .where(eq(checkoutCredentials.registrationRequestId, id));
          assert.equal(saved.tokenHash, hashToken(credential));
          assert.equal(saved.expiresAt.getTime() - saved.createdAt.getTime(), 600_000);

          await database
            .update(checkoutCredentials)
            .set({ createdAt: new Date(0), expiresAt: new Date(600_000) })
            .where(eq(checkoutCredentials.registrationRequestId, id));
          await database
            .update(emailVerifications)
            .set({ createdAt: new Date(0) })
            .where(eq(emailVerifications.registrationRequestId, id));
          await checkError(await checkout(id, credential), 401, 'CHECKOUT_CREDENTIAL_EXPIRED');
          await checkError(await status(id, credential), 401, 'CHECKOUT_CREDENTIAL_EXPIRED');

          const resent = await resend(id);
          assert.equal(resent.status, 200);
          assert.equal(((await resent.json()) as { status: string }).status, 'awaiting_payment');
          const newCode = await codeFor(id);
          assert.notEqual(newCode, firstCode);
          await checkError(await verify(id, firstCode), 400, 'VERIFICATION_CODE_INVALID');
          const renewed = await verifyCheckout(id, newCode);
          assert.notEqual(renewed.checkoutCredential, credential);
          await checkError(await status(id, credential), 401, 'CHECKOUT_CREDENTIAL_INVALID');
          const reopened = await checkout(id, renewed.checkoutCredential);
          assert.equal(reopened.status, 200);
          assert.deepEqual(await reopened.json(), first);
          const events = await database
            .select()
            .from(identityEvents)
            .where(sql`${identityEvents.event}->'data'->>'registrationRequestId' = ${id}`);
          assert.equal(
            events.filter(({ event }) => event.type === 'RegistrationSubmitted').length,
            1,
          );
          assert.equal(
            events.filter(({ event }) => event.type === 'EmailVerificationRequested').length,
            2,
          );
        },
      );
      const published: EventEnvelope<Record<string, unknown>>[] = [];
      context.mock.method(app.get(EventPublisher), 'publish', async (event: NewEvent) => {
        assert.ok(event.eventId && event.occurredAt && isRecord(event.data));
        const message = {
          ...event,
          eventId: event.eventId,
          occurredAt: event.occurredAt,
          data: event.data,
          producer: 'identity',
        };
        published.push(message);
        return message;
      });
      startOutbox();

      const adapter = app.get(TestPaymentAdapter);
      function callback(body: string) {
        return request('POST', '/checkout/payment-callback', { callback: body });
      }

      async function publishedEvent(
        type: string,
        id: string,
        matches: (data: Record<string, unknown>) => boolean = () => true,
      ) {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const event = published.find(
            ({ type: actual, data }) =>
              actual === type &&
              (data.registrationRequestId === id || data.orgId === id || data.clientId === id) &&
              matches(data),
          );
          if (event) return event;
          await setTimeout(25);
        }
        assert.fail('Event ' + type + ' was not published');
      }

      await context.test(
        'checks payment callbacks and ignores duplicates and late results',
        async () => {
          const email = 'settlement@example.test';
          const quote = await createQuote(email);
          const id = await submit({
            ...application(email),
            quoteId: quote.id,
            billingPeriod: 'annual',
          });
          const { checkoutCredential } = await verifyCheckout(id, await codeFor(id));
          const { invoice, attempt } = await checkoutResult(id, checkoutCredential);
          const payment = {
            invoiceId: invoice.id,
            reference: attempt.id,
            amountCents: quote.annualTotalCents,
            currency: 'EUR',
          };

          const forged = await request(
            'POST',
            '/checkout',
            { registrationRequestId: id, success: true },
            checkoutCredential,
          );
          assert.equal(forged.status, 400);
          await checkError(await callback('invalid-signature'), 401, 'PAYMENT_CALLBACK_INVALID');
          for (const mismatch of [
            { invoiceId: randomUUID() },
            { reference: randomUUID() },
            { amountCents: payment.amountCents - 1 },
            { currency: 'USD' },
          ]) {
            const signed = await adapter.simulate({ ...payment, ...mismatch }, 'success');
            await checkError(await callback(signed), 422, 'PAYMENT_CALLBACK_MISMATCH');
          }
          const waiting = (await (await status(id, checkoutCredential)).json()) as Checkout;
          assert.equal(waiting.invoice?.status, 'pending');
          assert.deepEqual(await database.select().from(paymentResults), []);

          const lateSuccess = await adapter.simulate(payment, 'success');
          const declined = await checkoutResult(id, checkoutCredential, 'decline');
          assert.equal(declined.invoice.id, invoice.id);
          assert.equal(declined.attempt.status, 'failed');
          assert.equal(declined.invoice.receipt, null);
          await publishedEvent('PaymentFailed', id, ({ reason }) => reason === 'declined');

          const ignored = await callback(lateSuccess);
          assert.equal(ignored.status, 200);
          assert.deepEqual(await ignored.json(), { status: 'ignored' });
          assert.deepEqual(await database.select().from(users).where(eq(users.email, email)), []);

          const cancelled = await checkoutResult(id, checkoutCredential, 'cancel');
          assert.equal(cancelled.invoice.id, invoice.id);
          assert.notEqual(cancelled.attempt.id, attempt.id);
          assert.equal(cancelled.attempt.status, 'cancelled');
          await publishedEvent('PaymentFailed', id, ({ reason }) => reason === 'cancelled');

          const retry = await checkoutResult(id, checkoutCredential);
          assert.equal(retry.invoice.id, invoice.id);
          assert.notEqual(retry.attempt.id, cancelled.attempt.id);
          assert.equal(retry.attempt.status, 'pending');
          const success = await adapter.simulate(
            { ...payment, reference: retry.attempt.id },
            'success',
          );
          const results = await Promise.all([callback(success), callback(success)]);
          assert.deepEqual(
            results.map((response) => response.status),
            [200, 200],
          );
          const acknowledgements = (await Promise.all(
            results.map((response) => response.json()),
          )) as { status: string }[];
          assert.deepEqual(acknowledgements.map(({ status }) => status).sort(), [
            'duplicate',
            'processed',
          ]);

          const settled = await checkoutResult(id, checkoutCredential, 'success');
          assert.equal(settled.result.status, 'approved');
          assert.equal(settled.invoice.id, invoice.id);
          assert.equal(settled.invoice.status, 'paid');
          assert.equal(settled.attempt.id, retry.attempt.id);
          assert.equal(settled.attempt.status, 'succeeded');
          assert.ok(settled.invoice.receipt);

          const lateDecline = await adapter.simulate(
            { ...payment, reference: retry.attempt.id },
            'decline',
          );
          assert.deepEqual(await (await callback(lateDecline)).json(), { status: 'ignored' });
          const attempts = await database
            .select()
            .from(paymentAttempts)
            .where(eq(paymentAttempts.invoiceId, invoice.id));
          assert.deepEqual(attempts.map(({ status }) => status).sort(), [
            'cancelled',
            'failed',
            'succeeded',
          ]);
          const [subscription] = await database
            .select()
            .from(subscriptions)
            .where(eq(subscriptions.id, invoice.subscriptionId));
          const [term] = await database
            .select()
            .from(subscriptionTerms)
            .where(eq(subscriptionTerms.invoiceId, invoice.id));
          const issuedReceipts = await database
            .select()
            .from(receipts)
            .where(eq(receipts.invoiceId, invoice.id));
          const administrators = await database.select().from(users).where(eq(users.email, email));
          assert.equal(subscription.status, 'active');
          assert.equal(term.endsAt.getUTCFullYear(), term.startsAt.getUTCFullYear() + 1);
          assert.equal(issuedReceipts.length, 1);
          assert.equal(issuedReceipts[0].issuedAt.getTime(), term.startsAt.getTime());
          assert.equal(administrators.length, 1);
          assert.equal(administrators[0].organizationId, subscription.organizationId);

          const paid = await publishedEvent('PaymentSucceeded', id);
          assert.deepEqual(
            [paid.data.invoiceId, paid.data.amountCents, paid.data.receiptId],
            [invoice.id, quote.annualTotalCents, settled.invoice.receipt.id],
          );
          const invitation = await publishedEvent('RegistrationApproved', id);
          assert.equal(invitation.version, 2);
          assert.equal(invitation.data.organizationId, subscription.organizationId);
          assert.equal(invitation.data.userId, administrators[0].id);
          const savedInvitations = await database
            .select()
            .from(invitations)
            .where(eq(invitations.userId, administrators[0].id));
          assert.equal(savedInvitations.length, 1);
          const activation = await request('POST', '/auth/activate', {
            token: invitation.data.token,
            password: 'Reviewed-Account2026!',
          });
          assert.equal(activation.status, 204);
        },
      );

      await context.test(
        'disables simulation and callbacks outside development and test',
        async () => {
          const email = 'production-check@example.test';
          const quote = await createQuote(email);
          const id = await submit({ ...application(email), quoteId: quote.id });
          const { checkoutCredential } = await verifyCheckout(id, await codeFor(id));
          const { invoice, attempt } = await checkoutResult(id, checkoutCredential);
          const signed = await adapter.simulate(
            {
              invoiceId: invoice.id,
              reference: attempt.id,
              amountCents: invoice.totalCents,
              currency: invoice.currency,
            },
            'success',
          );
          process.env.NODE_ENV = 'production';
          try {
            await checkError(
              await checkout(id, checkoutCredential, 'success'),
              404,
              'TEST_PAYMENT_DISABLED',
            );
            await checkError(await callback(signed), 404, 'TEST_PAYMENT_DISABLED');
            const current = await checkoutResult(id, checkoutCredential);
            assert.equal(current.invoice.status, 'pending');
            assert.equal(current.attempt.id, attempt.id);
            assert.equal(current.invoice.receipt, null);
          } finally {
            process.env.NODE_ENV = 'test';
          }
        },
      );

      await context.test(
        'sends manual approvals to paid checkout before provisioning',
        async () => {
          for (const quoted of [true, false]) {
            const email = quoted ? 'manual-quoted@example.test' : 'manual-legacy@example.test';
            const quote = await createQuote(email, quoted ? 'private' : 'business');
            const id = await submit({
              ...application(email),
              quoteId: quoted ? quote.id : undefined,
              sites: quoted ? baseSites : undefined,
            });
            const firstCode = await codeFor(id);
            const verified = await verify(id, firstCode);
            assert.equal(verified.status, 200);
            assert.deepEqual(await verified.json(), { id, status: 'pending' });

            const path = '/registration-requests/' + id;
            if (!quoted) {
              await checkError(
                await request('PATCH', path, { decision: 'approve' }, adminToken),
                422,
                'REGISTRATION_QUOTE_REQUIRED',
              );
            }
            const approval = await request(
              'PATCH',
              path,
              {
                decision: 'approve',
                quoteId: quoted ? undefined : quote.id,
              },
              adminToken,
            );
            assert.equal(approval.status, 200);
            const review = (await approval.json()) as { status: string; sites: unknown[] };
            assert.equal(review.status, 'awaiting_payment');
            assert.equal(review.sites.length, 2);
            assert.deepEqual(await database.select().from(users).where(eq(users.email, email)), []);
            assert.deepEqual(
              await database
                .select()
                .from(subscriptions)
                .where(eq(subscriptions.registrationRequestId, id)),
              [],
            );

            const newCode = await codeFor(id);
            assert.notEqual(newCode, firstCode);
            await publishedEvent('EmailVerificationRequested', id, ({ code }) => code === newCode);
            await checkError(await verify(id, firstCode), 400, 'VERIFICATION_CODE_INVALID');
            const { checkoutCredential } = await verifyCheckout(id, newCode);
            const settled = await checkoutResult(id, checkoutCredential, 'success');
            assert.equal(settled.result.status, 'approved');
            assert.equal(settled.invoice.totalCents, quote.monthlyTotalCents);
            assert.equal(settled.invoice.status, 'paid');
            assert.equal(settled.attempt.status, 'succeeded');
            assert.ok(settled.invoice.receipt);
            assert.equal((await publishedEvent('RegistrationApproved', id)).version, 2);
          }
        },
      );

      await context.test(
        'records cash for three monthly periods and keeps a scoped audit trail',
        async () => {
          const [cashier] = await database
            .insert(users)
            .values({
              email: 'cashier@example.test',
              fullName: 'Cash Collector',
              role: 'dispatcher',
              status: 'active',
              passwordHash: await hashPassword(randomBytes(24).toString('base64url')),
            })
            .returning();

          async function tokenFor(userId: string, role: string, orgId: string | null = null) {
            return new SignJWT({ roles: [role], orgId })
              .setProtectedHeader({ alg: 'RS256' })
              .setSubject(userId)
              .setExpirationTime('5m')
              .sign(privateKey);
          }

          async function createPending(email: string, billingPeriod: 'monthly' | 'annual') {
            const quote = await createQuote(email);
            assert.equal(quote.monthlyTotalCents, 7400);
            const result = await request(
              'POST',
              '/clients',
              {
                name: 'Çerdhja e re',
                type: 'business',
                businessNumber: 'company-billing',
                admin: { email, fullName: 'Client Administrator', language: 'sq' },
                quoteId: quote.id,
                billingPeriod,
              },
              adminToken,
            );
            assert.equal(result.status, 201);
            const pending = (await result.json()) as {
              id: string;
              status: string;
              subscriptionId: string;
              invoiceId: string;
            };
            assert.equal(pending.status, 'awaiting_payment');
            assert.deepEqual(await database.select().from(users).where(eq(users.email, email)), []);
            return pending;
          }

          async function activateClient(id: string) {
            const invitation = await publishedEvent('RegistrationApproved', id);
            const { token, userId, organizationId } = invitation.data;
            assert.ok(typeof userId === 'string' && typeof organizationId === 'string');
            assert.equal(
              (
                await request('POST', '/auth/activate', {
                  token,
                  password: 'Billing-Checks2026!',
                })
              ).status,
              204,
            );
            return {
              token: await tokenFor(userId, 'client_admin', organizationId),
              organizationId,
              userId,
            };
          }

          const cashierToken = await tokenFor(cashier.id, 'dispatcher');
          const monthly = await createPending('cash-monthly@example.test', 'monthly');
          const path = '/subscriptions/' + monthly.subscriptionId;
          const permission = '/users/' + cashier.id + '/permissions/record-cash';
          const firstPreview = { periods: 1, collectedOn: '2025-01-31' };
          await checkError(
            await request('POST', path + '/cash/preview', firstPreview, cashierToken),
            403,
            'RECORD_CASH_REQUIRED',
          );
          assert.equal(
            (await request('PATCH', permission, { granted: true }, cashierToken)).status,
            403,
          );
          assert.equal(
            (await request('PATCH', permission, { granted: true }, adminToken)).status,
            200,
          );
          const opened = await request(
            'POST',
            path + '/cash',
            {
              ...firstPreview,
              amountCents: 7400,
              startsOn: firstPreview.collectedOn,
              reference: 'CASH-FIRST',
            },
            cashierToken,
          );
          assert.equal(opened.status, 201);
          assert.equal(
            ((await opened.json()) as { invoiceId: string }).invoiceId,
            monthly.invoiceId,
          );
          const client = await activateClient(monthly.id);
          assert.equal(
            (await request('POST', path + '/cash/preview', firstPreview, client.token)).status,
            403,
          );

          const periods = { periods: 3, collectedOn: '2025-02-27' };
          const preview = await request('POST', path + '/cash/preview', periods, cashierToken);
          assert.equal(preview.status, 200);
          const terms = (await preview.json()) as {
            amountCents: number;
            startsOn: string;
            endsAt: string;
            paidThrough: string;
          };
          assert.deepEqual(
            [terms.amountCents, terms.startsOn, terms.endsAt, terms.paidThrough],
            [22_200, '2025-02-28', '2025-05-31T00:00:00.000Z', '2025-05-30'],
          );
          const cash = {
            ...periods,
            amountCents: terms.amountCents,
            startsOn: terms.startsOn,
            reference: 'CASH-222',
          };
          await checkError(
            await request('POST', path + '/cash', { ...cash, amountCents: 7400 }, cashierToken),
            422,
            'CASH_AMOUNT_MISMATCH',
          );
          const [firstPayment, secondPayment] = await Promise.all([
            request('POST', path + '/cash', cash, cashierToken),
            request('POST', path + '/cash', cash, cashierToken),
          ]);
          const [recorded, duplicate] =
            firstPayment.status === 201
              ? [firstPayment, secondPayment]
              : [secondPayment, firstPayment];
          assert.equal(recorded.status, 201);
          const payment = (await recorded.json()) as { invoiceId: string; receiptId: string };
          await checkError(duplicate, 409, 'CASH_REFERENCE_IN_USE');
          const [ledger] = await database
            .select()
            .from(cashPayments)
            .where(eq(cashPayments.invoiceId, payment.invoiceId));
          assert.deepEqual(
            [
              ledger.collectorId,
              ledger.amountCents,
              ledger.reference,
              ledger.collectedOn,
              ledger.paidThrough,
            ],
            [cashier.id, 22_200, 'CASH-222', '2025-02-27', '2025-05-30'],
          );
          const cashEvent = await publishedEvent(
            'SubscriptionRenewalPaid',
            monthly.id,
            ({ invoiceId }) => invoiceId === payment.invoiceId,
          );
          assert.deepEqual(
            [cashEvent.version, cashEvent.data.method, cashEvent.data.amountCents],
            [1, 'cash', 22_200],
          );

          const correction = '/invoices/' + payment.invoiceId + '/cash-corrections';
          assert.equal(
            (await request('POST', correction, { deltaCents: -200, reason: '   ' }, cashierToken))
              .status,
            400,
          );
          assert.equal(
            (
              await request(
                'POST',
                correction,
                { deltaCents: -200, reason: 'Corrected counted cash' },
                cashierToken,
              )
            ).status,
            201,
          );
          const detail = await request(
            'GET',
            '/invoices/' + payment.invoiceId,
            undefined,
            client.token,
          );
          assert.equal(detail.status, 200);
          const invoice = (await detail.json()) as InvoiceDetails;
          assert.equal(invoice.totalCents, 22_200);
          assert.equal(
            invoice.lines.reduce(
              (total, { quantity, unitPriceCents }) => total + quantity * unitPriceCents,
              0,
            ),
            22_200,
          );
          assert.equal(invoice.corrections[0].invoiceId, payment.invoiceId);
          assert.equal(invoice.corrections[0].reason, 'Corrected counted cash');
          assert.equal(invoice.cash?.amountCents, 22_200);

          const receiptPath = '/invoices/' + payment.invoiceId + '/receipt.pdf';
          const pdf = await request('GET', receiptPath, undefined, client.token);
          assert.equal(pdf.status, 200);
          assert.equal(pdf.headers.get('content-type'), 'application/pdf');
          assert.equal(pdf.headers.get('cache-control'), 'no-store');
          assert.match(pdf.headers.get('content-disposition') ?? '', new RegExp(payment.receiptId));
          assert.equal(
            Buffer.from(await pdf.arrayBuffer())
              .subarray(0, 5)
              .toString(),
            '%PDF-',
          );

          for (const [action, actor] of [
            ['billing.record_cash', cashier.id],
            ['billing.reverse_cash', cashier.id],
            ['billing.read_receipt', client.userId],
          ]) {
            const audit = await publishedEvent(
              'AuditRecorded',
              client.organizationId,
              (data) =>
                data.action === action &&
                isRecord(data.target) &&
                data.target.id === payment.invoiceId,
            );
            assert.equal(audit.version, 1);
            assert.equal(audit.data.actor, actor);
            assert.equal(audit.data.outcome, 'succeeded');
            const serialized = JSON.stringify(audit.data);
            assert.doesNotMatch(serialized, /CASH-222|Corrected counted cash|"amountCents":22200/);
          }

          const annual = await createPending('annual-renewal@example.test', 'annual');
          const annualPath = '/subscriptions/' + annual.subscriptionId;
          await checkError(
            await request(
              'POST',
              annualPath + '/cash/preview',
              { ...periods, periods: 2 },
              cashierToken,
            ),
            422,
            'INVALID_BILLING_PERIODS',
          );
          const yearly = await request(
            'POST',
            annualPath + '/cash/preview',
            { ...periods, periods: 1 },
            cashierToken,
          );
          assert.equal(yearly.status, 200);
          const annualCash = (await yearly.json()) as { startsOn: string; amountCents: number };
          assert.equal(annualCash.amountCents, 74_000);
          await checkError(
            await request(
              'POST',
              annualPath + '/cash',
              {
                periods: 1,
                collectedOn: periods.collectedOn,
                startsOn: annualCash.startsOn,
                amountCents: annualCash.amountCents,
                reference: '  cash-222  ',
              },
              cashierToken,
            ),
            409,
            'CASH_REFERENCE_IN_USE',
          );
          assert.equal(
            (await request('PATCH', permission, { granted: false }, adminToken)).status,
            200,
          );
          await checkError(
            await request(
              'POST',
              correction,
              { deltaCents: -200, reason: 'No longer authorized' },
              cashierToken,
            ),
            403,
            'RECORD_CASH_REQUIRED',
          );

          const annualVerified = await verifyCheckout(annual.id, await codeFor(annual.id));
          await checkoutResult(annual.id, annualVerified.checkoutCredential, 'success');
          const other = await activateClient(annual.id);
          assert.equal((await request('GET', receiptPath, undefined, other.token)).status, 404);
          assert.equal(
            (
              await request(
                'GET',
                '/invoices?organizationId=' + client.organizationId,
                undefined,
                other.token,
              )
            ).status,
            404,
          );
          const history = await request('GET', '/invoices', undefined, client.token);
          assert.equal(history.status, 200);
          const page = (await history.json()) as { data: { subscriptionId: string }[] };
          assert.deepEqual(
            page.data.map(({ subscriptionId }) => subscriptionId),
            [monthly.subscriptionId, monthly.subscriptionId],
          );

          const renew = { renewalOn: '2025-05-31', testOutcome: 'decline' };
          assert.equal((await request('POST', path + '/renew', renew, other.token)).status, 404);
          process.env.NODE_ENV = 'production';
          try {
            await checkError(
              await request('POST', path + '/renew', renew, client.token),
              404,
              'TEST_PAYMENT_DISABLED',
            );
          } finally {
            process.env.NODE_ENV = 'test';
          }
          const declined = await request('POST', path + '/renew', renew, client.token);
          assert.equal(declined.status, 200);
          const unpaid = (await declined.json()) as NonNullable<Checkout['invoice']>;
          assert.equal(unpaid.status, 'pending');
          assert.equal(unpaid.paymentAttempt?.status, 'failed');
          const failure = await publishedEvent(
            'SubscriptionRenewalFailed',
            monthly.id,
            ({ invoiceId }) => invoiceId === unpaid.id,
          );
          assert.equal(failure.data.reason, 'declined');
          const retry = '/invoices/' + unpaid.id + '/retry';
          const succeeded = await request('POST', retry, { testOutcome: 'success' }, client.token);
          assert.equal(succeeded.status, 200);
          const paid = (await succeeded.json()) as NonNullable<Checkout['invoice']>;
          assert.equal(paid.id, unpaid.id);
          assert.equal(paid.status, 'paid');
          assert.notEqual(paid.paymentAttempt?.id, unpaid.paymentAttempt?.id);
          const paidEvent = await publishedEvent(
            'SubscriptionRenewalPaid',
            monthly.id,
            ({ invoiceId }) => invoiceId === paid.id,
          );
          assert.equal(paidEvent.data.paidThrough, '2025-06-29');
          const repeated = await request(
            'POST',
            path + '/renew',
            { ...renew, testOutcome: 'success' },
            client.token,
          );
          assert.equal(repeated.status, 200);
          assert.deepEqual(await repeated.json(), paid);

          const annualState = await request('GET', annualPath, undefined, other.token);
          assert.equal(annualState.status, 200);
          const nextYear = (await annualState.json()) as { renewalOn: string };
          const annualRenewal = await request(
            'POST',
            annualPath + '/renew',
            {
              renewalOn: nextYear.renewalOn,
              testOutcome: 'success',
            },
            other.token,
          );
          assert.equal(annualRenewal.status, 200);
          const annualPaid = (await annualRenewal.json()) as NonNullable<Checkout['invoice']>;
          assert.equal(annualPaid.totalCents, 74_000);
          assert.equal(annualPaid.status, 'paid');

          const next = await request('GET', annualPath, undefined, other.token);
          const { renewalOn } = (await next.json()) as { renewalOn: string };
          const pending = await request('POST', annualPath + '/renew', { renewalOn }, other.token);
          assert.equal(pending.status, 200);
          const lastInvoice = (await pending.json()) as NonNullable<Checkout['invoice']>;
          assert.ok(lastInvoice.paymentAttempt);
          const cancellation = await request(
            'POST',
            annualPath + '/cancel-at-term-end',
            undefined,
            other.token,
          );
          assert.equal(cancellation.status, 200);
          const state = (await cancellation.json()) as {
            status: string;
            cancelAt: string;
            renewalOn: null;
          };
          assert.equal(state.status, 'active');
          assert.equal(state.cancelAt.slice(0, 10), renewalOn);
          assert.equal(state.renewalOn, null);
          const late = await adapter.simulate(
            {
              invoiceId: lastInvoice.id,
              reference: lastInvoice.paymentAttempt.id,
              amountCents: lastInvoice.totalCents,
              currency: lastInvoice.currency,
            },
            'success',
          );
          assert.deepEqual(await (await callback(late)).json(), { status: 'ignored' });
          await checkError(
            await request('POST', '/invoices/' + lastInvoice.id + '/retry', {}, other.token),
            409,
            'SUBSCRIPTION_NOT_PAYABLE',
          );
          const terminated = await request(
            'POST',
            path + '/cancel-at-term-end',
            undefined,
            client.token,
          );
          assert.equal(terminated.status, 200);
          assert.equal(((await terminated.json()) as { status: string }).status, 'cancelled');
        },
      );

      async function billedClient(email: string, dueAt: Date) {
        const quote = await createQuote(email);
        const id = await submit({ ...application(email), quoteId: quote.id });
        const verified = await verifyCheckout(id, await codeFor(id));
        const { invoice } = await checkoutResult(id, verified.checkoutCredential, 'success');
        const invitation = await publishedEvent('RegistrationApproved', id);
        const { organizationId, userId, token } = invitation.data;
        assert.ok(typeof organizationId === 'string' && typeof userId === 'string');
        const activated = await request('POST', '/auth/activate', {
          token,
          password: 'Billing-Access2026!',
        });
        assert.equal(activated.status, 204);
        const startsAt = shiftBillingDays(dueAt, -30);
        await database
          .update(subscriptionTerms)
          .set({ startsAt, endsAt: dueAt })
          .where(eq(subscriptionTerms.invoiceId, invoice.id));
        await database
          .update(subscriptions)
          .set({ anchorAt: startsAt })
          .where(eq(subscriptions.id, invoice.subscriptionId));
        return { id, organizationId, userId, subscriptionId: invoice.subscriptionId };
      }

      const schedule = app.get(RenewalSchedule);

      await context.test(
        'a payment during grace preserves the original renewal boundary',
        async () => {
          const dueAt = shiftBillingDays(new Date(), -3);
          const client = await billedClient('in-grace@example.test', dueAt);
          assert.equal(await schedule.run(dueAt), 1);
          const failed = await publishedEvent(
            'SubscriptionRenewalFailed',
            client.id,
            ({ reason }) => reason === 'missed',
          );
          assert.equal((failed.data.payer as { email: string }).email, 'in-grace@example.test');
          assert.ok(
            (failed.data.staff as { email: string }[]).some(
              ({ email }) => email === 'reviewer@example.test',
            ),
          );

          const renewed = await request(
            'POST',
            '/subscriptions/' + client.subscriptionId + '/renew',
            {
              renewalOn: calendarDate(dueAt),
              testOutcome: 'success',
            },
            adminToken,
          );
          assert.equal(renewed.status, 200);
          const invoice = (await renewed.json()) as NonNullable<Checkout['invoice']>;
          const [term] = await database
            .select()
            .from(subscriptionTerms)
            .where(eq(subscriptionTerms.invoiceId, invoice.id));
          assert.equal(term.startsAt.toISOString(), dueAt.toISOString());
          const restored = await publishedEvent('SubscriptionAccessRestored', client.id);
          assert.equal(restored.data.accessActive, true);
          assert.equal(restored.data.manualHold, false);
          assert.deepEqual(restored.data.payer, failed.data.payer);
          assert.deepEqual(restored.data.staff, failed.data.staff);
        },
      );

      await context.test(
        'day ten revokes sessions and owner-only recovery preserves a manual hold',
        async () => {
          const dueAt = shiftBillingDays(new Date(Date.now() - 3_600_000), -10);
          const { warningAt, graceEndsAt } = renewalDeadlines(dueAt);
          const client = await billedClient('recovery-owner@example.test', dueAt);
          const replay = new IdentityReplay(app.get(Database));
          const snapshots = async () => {
            const events = [];
            for await (const event of replay.events()) {
              if (event.data.orgId === client.organizationId) events.push(event);
            }
            return events;
          };
          const [owner] = await database.select().from(users).where(eq(users.id, client.userId));
          assert.ok(owner.passwordHash);
          const [otherAdmin, inactive] = await database
            .insert(users)
            .values([
              {
                organizationId: client.organizationId,
                email: 'non-owner@example.test',
                fullName: 'Other Client Admin',
                role: 'client_admin',
                status: 'active',
                passwordHash: owner.passwordHash,
              },
              {
                organizationId: client.organizationId,
                email: 'former-member@example.test',
                fullName: 'Former Member',
                role: 'client_user',
                status: 'deactivated',
              },
            ])
            .returning();
          const auth = app.get(AuthSessions);
          const ownerSession = await auth.issue(owner.id, owner.passwordHash, 'mobile');
          const adminSession = await auth.issue(otherAdmin.id, owner.passwordHash, 'mobile');

          await database.transaction(async (transaction) => {
            await transaction.execute(
              sql`select pg_advisory_xact_lock(hashtextextended('identity:renewal-schedule', 0))`,
            );
            assert.equal(await schedule.run(dueAt), 0);
          });
          const checked = await Promise.all([schedule.run(dueAt), schedule.run(dueAt)]);
          assert.deepEqual(checked.sort(), [0, 1]);
          assert.equal(await schedule.run(new Date(warningAt.getTime() - 1)), 0);
          assert.equal(await schedule.run(warningAt), 1);
          const warning = await publishedEvent('SubscriptionRenewalWarning', client.id);
          assert.equal(warning.data.graceEndsAt, graceEndsAt.toISOString());
          assert.equal(await schedule.run(new Date(graceEndsAt.getTime() - 1)), 0);
          assert.equal(
            (await request('GET', '/users/me', undefined, ownerSession.accessToken)).status,
            200,
          );
          assert.equal(await schedule.run(graceEndsAt), 1);
          assert.equal(await schedule.run(graceEndsAt), 0);

          const suspended = await publishedEvent('SubscriptionAccessSuspended', client.id);
          assert.equal(suspended.occurredAt, graceEndsAt.toISOString());
          await checkError(
            await request('GET', '/users/me', undefined, ownerSession.accessToken),
            403,
            'AUTH_ORGANIZATION_SUSPENDED',
          );
          await checkError(
            await request('GET', '/users/me', undefined, adminSession.accessToken),
            403,
            'AUTH_ORGANIZATION_SUSPENDED',
          );
          for (const session of [ownerSession, adminSession]) {
            const [record] = await database
              .select()
              .from(refreshTokens)
              .where(eq(refreshTokens.tokenHash, hashToken(session.refreshToken)));
            assert.equal(record.revokedAt?.toISOString(), graceEndsAt.toISOString());
            assert.equal(
              (
                await request('POST', '/auth/refresh', {
                  client: 'mobile',
                  refreshToken: session.refreshToken,
                })
              ).status,
              401,
            );
          }
          const beforePayment = (await snapshots()).find(
            (event) => event.type === 'ClientAccessSnapshot',
          );
          assert.ok(beforePayment?.type === 'ClientAccessSnapshot');
          assert.equal(beforePayment.data.billingSuspendedAt, graceEndsAt.toISOString());
          assert.equal(beforePayment.data.manualHold, false);
          assert.ok(beforePayment.data.members.every(({ active }) => !active));

          const hold = '/clients/' + client.organizationId + '/status';
          assert.equal(
            (await request('PATCH', hold, { status: 'suspended' }, adminToken)).status,
            200,
          );
          assert.equal(
            (await request('POST', '/subscription-recovery/request', { email: otherAdmin.email }))
              .status,
            204,
          );
          assert.equal(
            (await request('POST', '/subscription-recovery/request', { email: owner.email }))
              .status,
            204,
          );
          const recovery = await publishedEvent('SubscriptionRecoveryRequested', client.id);
          assert.equal(recovery.data.email, owner.email);
          assert.equal(typeof recovery.data.token, 'string');
          assert.equal(
            published.some(
              ({ type, data }) =>
                type === 'SubscriptionRecoveryRequested' && data.email === otherAdmin.email,
            ),
            false,
          );
          const recoveryPath = '/subscription-recovery/' + client.subscriptionId;
          await checkError(
            await request(
              'POST',
              recoveryPath + '/checkout',
              { testOutcome: 'success' },
              'x'.repeat(43),
            ),
            401,
            'RENEWAL_RECOVERY_INVALID',
          );
          const token = String(recovery.data.token);
          const ready = await request('GET', recoveryPath, undefined, token);
          assert.equal(ready.status, 200);
          assert.equal(
            ((await ready.json()) as { renewalOn: string }).renewalOn,
            calendarDate(dueAt),
          );

          const settlementStarted = Date.now();
          const payment = await request(
            'POST',
            recoveryPath + '/checkout',
            { testOutcome: 'success' },
            token,
          );
          assert.equal(payment.status, 200);
          const { invoice } = (await payment.json()) as {
            invoice: NonNullable<Checkout['invoice']>;
          };
          assert.equal(invoice.status, 'paid');
          const [term] = await database
            .select()
            .from(subscriptionTerms)
            .where(eq(subscriptionTerms.invoiceId, invoice.id));
          assert.ok(term.startsAt.getTime() >= settlementStarted);
          const [subscription] = await database
            .select()
            .from(subscriptions)
            .where(eq(subscriptions.id, client.subscriptionId));
          assert.equal(subscription.anchorAt?.toISOString(), term.startsAt.toISOString());
          const restored = await publishedEvent('SubscriptionAccessRestored', client.id);
          assert.equal(restored.data.accessActive, false);
          assert.equal(restored.data.manualHold, true);
          assert.equal((restored.data.payer as { email: string }).email, owner.email);
          assert.ok(
            (restored.data.staff as { email: string }[]).some(
              ({ email }) => email === 'reviewer@example.test',
            ),
          );

          const [organization] = await database
            .select()
            .from(organizations)
            .where(eq(organizations.id, client.organizationId));
          assert.equal(organization.status, 'suspended');
          assert.equal(organization.billingSuspendedAt, null);
          const [unchanged] = await database.select().from(users).where(eq(users.id, inactive.id));
          assert.equal(unchanged.status, 'deactivated');
          await checkError(
            await request('GET', '/users/me', undefined, ownerSession.accessToken),
            403,
            'AUTH_ORGANIZATION_SUSPENDED',
          );
          const reminders = await database
            .select()
            .from(renewalReminders)
            .where(eq(renewalReminders.subscriptionId, client.subscriptionId));
          assert.deepEqual(reminders.map(({ kind }) => kind).sort(), [
            'missed',
            'restored',
            'suspended',
            'warning',
          ]);
          const repeated = await request(
            'POST',
            recoveryPath + '/checkout',
            { testOutcome: 'success' },
            token,
          );
          assert.equal(repeated.status, 200);
          assert.equal(
            ((await repeated.json()) as { invoice: { id: string } }).invoice.id,
            invoice.id,
          );

          const events = await snapshots();
          assert.deepEqual(await snapshots(), events);
          const access = events.find((event) => event.type === 'ClientAccessSnapshot');
          const plan = events.find((event) => event.type === 'ClientPlanSnapshot');
          assert.equal(access?.version, 1);
          assert.equal(plan?.version, 1);
          assert.ok(access?.type === 'ClientAccessSnapshot' && plan?.type === 'ClientPlanSnapshot');
          assert.equal(access.data.billingSuspendedAt, null);
          assert.equal(access.data.manualHold, true);
          assert.ok(access.data.members.every(({ active }) => !active));
          assert.equal(plan.data.membershipRevision, access.data.membershipRevision);
          assert.equal(plan.data.mode, 'managed');
          assert.equal(plan.data.sites[0].scope, 'business');
          assert.equal(plan.data.addOns[0].code, 'urgent');
          assert.ok(plan.data.categories.some(({ categoryCode }) => categoryCode === 'plumbing'));
          assert.equal(plan.data.limits?.maxNodesPerSite, 500);
          assert.equal(plan.data.hours.length, 7);
          assert.equal(plan.data.startsAt, term.startsAt.toISOString());
          assert.equal(plan.data.endsAt, term.endsAt.toISOString());
          const liveAccess = await publishedEvent(
            'ClientAccessSnapshot',
            client.organizationId,
            ({ membershipRevision }) => membershipRevision === access.data.membershipRevision,
          );
          const livePlan = await publishedEvent(
            'ClientPlanSnapshot',
            client.organizationId,
            ({ membershipRevision }) => membershipRevision === plan.data.membershipRevision,
          );
          assert.deepEqual(liveAccess.data, access.data);
          assert.deepEqual(livePlan.data, plan.data);
          assert.ok(events.every(({ type }) => !type.startsWith('Subscription')));
          await request('PATCH', hold, { status: 'active' }, adminToken);
          const afterHold = await snapshots();
          const active = afterHold.find((event) => event.type === 'ClientAccessSnapshot');
          assert.ok(active?.type === 'ClientAccessSnapshot');
          assert.equal(
            active.data.members.find(({ userId }) => userId === inactive.id)?.active,
            false,
          );
          assert.equal(active.data.members.find(({ userId }) => userId === owner.id)?.active, true);
          assert.ok(active.data.membershipRevision > access.data.membershipRevision);
        },
      );
    } finally {
      await app.close();
      if (previousMode === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousMode;
    }
  },
);
