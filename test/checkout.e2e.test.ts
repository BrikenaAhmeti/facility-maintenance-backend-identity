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
import { IdentityEvents } from '../src/auth/identity-events';
import { hashPassword } from '../src/auth/password-hash';
import type { checkoutStatus } from '../src/checkout/checkout-store';
import { TestPaymentAdapter, type PaymentOutcome } from '../src/checkout/test-payment-adapter';
import {
  checkoutCredentials,
  invoiceLines,
  invoices,
  paymentAttempts,
  paymentResults,
  receipts,
  registrationQuotes,
  subscriptions,
  subscriptionTerms,
} from '../src/database/checkout-schema';
import { readDatabaseUrl } from '../src/database/database-url';
import {
  emailVerifications,
  identityEvents,
  invitations,
  registrationRequests,
  users,
} from '../src/database/identity-schema';
import { planVersions } from '../src/database/plan-catalog-schema';
import { quotes, type Quote } from '../src/database/quote-schema';
import { seedPlanCatalog } from '../src/database/seed-plan-catalog';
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
              actual === type && data.registrationRequestId === id && matches(data),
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
    } finally {
      await app.close();
      if (previousMode === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousMode;
    }
  },
);
