import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { jwtVerify } from 'jose';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { AccessTokenSigner } from '../src/auth/access-token';
import type { UserRecord } from '../src/auth/account-store';
import { hashPassword } from '../src/auth/password-hash';
import {
  clientAccessGrants,
  invoices,
  registrationQuotes,
  subscriptions,
  subscriptionTerms,
} from '../src/database/checkout-schema';
import { Database } from '../src/database/database';
import {
  emailVerifications,
  identityEvents,
  invitations,
  organizations,
  passwordResets,
  refreshTokens,
  registrationRequests,
  users,
  type Organization,
  type RegistrationRequest,
} from '../src/database/identity-schema';
import { cities } from '../src/database/plan-catalog-schema';
import { quotes } from '../src/database/quote-schema';
import { seedDemoTerms } from '../src/database/seed-demo-terms';
import { seedPlanCatalog } from '../src/database/seed-plan-catalog';
import { IdentityReplay } from '../src/events-replay';
import { createApp } from '../src/main';
import { isRecord, type EventEnvelope, type NewEvent } from '../src/shared/event';
import { EventPublisher } from '../src/shared/event-publisher';
import { RedisClient } from '../src/shared/redis-client';

type TokenResponse = { accessToken: string; refreshToken?: string };

function cookieFrom(response: Response) {
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  assert.match(cookie, /^__Secure-refresh-token=[\w-]+;/);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; Secure/);
  assert.match(cookie, /; Path=\/api\/v1\/auth/);
  assert.match(cookie, /; SameSite=None/);
  return cookie.split(';')[0];
}

test(
  'auth rotates sessions, revokes replays, and enforces login limits',
  {
    skip: process.env.E2E_USE_SERVICES !== 'true',
  },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const origin = 'https://frontend.example.test';
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
    process.env.CORS_ORIGIN = origin;
    process.env.TRUST_PROXY = 'loopback';

    const app = await createApp({ logger: false });
    const database = app.get(Database);
    const redis = app.get(RedisClient);
    const unique = randomBytes(4).toString('hex');
    const email = `auth-${unique}@example.test`;
    const password = randomBytes(24).toString('base64url');
    const ips = new Set<string>();
    const organizationId = randomUUID();
    const userId = randomUUID();

    function redisKey(scope: string, value: string) {
      return `auth:login:${scope}:${createHash('sha256').update(value).digest('hex')}`;
    }
    context.after(async () => {
      try {
        await database.client.delete(users).where(eq(users.id, userId));
        await database.client.delete(organizations).where(eq(organizations.id, organizationId));
        await redis.del(redisKey('email', email), ...[...ips].map((ip) => redisKey('ip', ip)));
      } finally {
        await app.close();
      }
    });

    await migrate(database.client, { migrationsFolder: 'migrations' });
    await database.client.insert(organizations).values({
      id: organizationId,
      name: 'Auth test business',
      type: 'business',
      maintenanceMode: 'self',
    });
    await database.client.insert(users).values({
      id: userId,
      email,
      passwordHash: await hashPassword(password),
      organizationId,
      fullName: 'Auth Test',
      role: 'client_technician',
      status: 'active',
      language: 'sq',
      unitIds: ['unit-1'],
    });
    await app.listen(0, '127.0.0.1');
    const baseUrl = `${await app.getUrl()}/api/v1/auth`;

    function nextIp() {
      return `2001:db8:${unique.slice(0, 4)}:${unique.slice(4)}::${(ips.size + 1).toString(16)}`;
    }

    function post(
      path: string,
      body?: object,
      options: { cookie?: string; ip?: string; origin?: string } = {},
    ) {
      const ip = options.ip ?? nextIp();
      ips.add(ip);
      const headers = new Headers({ origin: options.origin ?? origin, 'x-forwarded-for': ip });
      if (options.cookie) headers.set('cookie', options.cookie);
      if (body) headers.set('content-type', 'application/json');
      return fetch(`${baseUrl}/${path}`, {
        method: 'POST',
        headers,
        body: body && JSON.stringify(body),
      });
    }

    async function mobileLogin() {
      const response = await post('login', { email, password, client: 'mobile' });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('set-cookie'), null);
      const body = (await response.json()) as TokenResponse;
      assert.ok(body.refreshToken);
      return body.refreshToken;
    }

    const web = await post('login', { email: ` ${email.toUpperCase()} `, password, client: 'web' });
    assert.equal(web.status, 200);
    const cookie = cookieFrom(web);
    const webTokens = (await web.json()) as TokenResponse;
    assert.equal(webTokens.refreshToken, undefined);
    const { payload, protectedHeader } = await jwtVerify(webTokens.accessToken, publicKey, {
      algorithms: ['RS256'],
    });
    assert.equal(protectedHeader.alg, 'RS256');
    assert.equal(payload.exp, Number(payload.iat) + 900);
    assert.deepEqual(
      [payload.sub, payload.orgId, payload.role, payload.mode, payload.unitIds, payload.language],
      [userId, organizationId, 'client_technician', 'self', ['unit-1'], 'sq'],
    );
    assert.deepEqual(payload.roles, ['client_technician']);
    const storedHash = createHash('sha256')
      .update(cookie.slice(cookie.indexOf('=') + 1))
      .digest('hex');
    assert.ok(
      await database.client.query.refreshTokens.findFirst({
        where: eq(refreshTokens.tokenHash, storedHash),
      }),
    );

    const otherSession = await mobileLogin();
    assert.equal(
      (await post('refresh', undefined, { cookie, origin: 'https://other.example.test' })).status,
      403,
    );
    const rotated = await post('refresh', undefined, { cookie });
    assert.equal(rotated.status, 200);
    assert.notEqual(cookieFrom(rotated), cookie);
    assert.equal((await post('refresh', undefined, { cookie })).status, 401);
    assert.equal((await post('refresh', { refreshToken: otherSession })).status, 401);
    assert.deepEqual(
      await database.client
        .select()
        .from(refreshTokens)
        .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt))),
      [],
    );

    const concurrent = await mobileLogin();
    const results = await Promise.all([
      post('refresh', { refreshToken: concurrent }),
      post('refresh', { refreshToken: concurrent }),
    ]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 401]);
    const winning = (await results.find(({ status }) => status === 200)?.json()) as TokenResponse;
    assert.equal((await post('refresh', { refreshToken: winning.refreshToken })).status, 401);

    const ending = await mobileLogin();
    const remaining = await mobileLogin();
    const replacement = (await (
      await post('refresh', { refreshToken: ending })
    ).json()) as TokenResponse;
    assert.ok(replacement.refreshToken);
    assert.equal((await post('logout', { refreshToken: ending })).status, 204);
    const [ended] = await database.client
      .select()
      .from(refreshTokens)
      .where(
        eq(
          refreshTokens.tokenHash,
          createHash('sha256').update(replacement.refreshToken).digest('hex'),
        ),
      );
    assert.ok(ended.revokedAt);
    assert.equal((await post('refresh', { refreshToken: remaining })).status, 200);
    const logout = await post('logout');
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get('set-cookie') ?? '', /^__Secure-refresh-token=;/);

    await database.client.update(users).set({ status: 'deactivated' }).where(eq(users.id, userId));
    assert.equal((await post('login', { email, password, client: 'web' })).status, 403);
    await database.client.update(users).set({ status: 'active' }).where(eq(users.id, userId));
    await database.client
      .update(organizations)
      .set({ status: 'suspended' })
      .where(eq(organizations.id, organizationId));
    assert.equal((await post('login', { email, password, client: 'web' })).status, 403);
    await database.client
      .update(organizations)
      .set({ status: 'active' })
      .where(eq(organizations.id, organizationId));

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const failed = await post('login', { email, password: 'invalid', client: 'web' });
      assert.equal(failed.status, attempt === 5 ? 429 : 401);
      if (attempt === 5) {
        assert.equal(((await failed.json()) as { code: string }).code, 'AUTH_LOCKED');
        const retry = Number(failed.headers.get('retry-after'));
        assert.ok(retry > 0 && retry <= 900);
      }
    }
    assert.equal((await post('login', { email, password, client: 'web' })).status, 429);

    const ip = nextIp();
    const limited = await Promise.all(Array.from({ length: 6 }, () => post('login', {}, { ip })));
    assert.deepEqual(limited.map(({ status }) => status).sort(), [400, 400, 400, 400, 400, 429]);
    const blocked = limited.find(({ status }) => status === 429);
    assert.equal(((await blocked?.json()) as { code: string }).code, 'AUTH_RATE_LIMITED');
    assert.ok(Number(blocked?.headers.get('retry-after')) > 0);

    await context.test('activation, profile updates, and password recovery', async (account) => {
      const invitedId = randomUUID();
      const invitedEmail = `invited-${unique}@example.test`;
      const invitation = randomBytes(32).toString('base64url');
      const profileUrl = `${await app.getUrl()}/api/v1/users/me`;
      const attempts: NewEvent[] = [];
      const published: EventEnvelope[] = [];
      account.after(async () => {
        await database.client.delete(users).where(eq(users.id, invitedId));
        await database.client.delete(identityEvents)
          .where(sql`${identityEvents.event}->'data'->>'userId' = ${invitedId}
            or ${identityEvents.event}->'data'->>'orgId' = ${organizationId}`);
        await redis.del(redisKey('email', invitedEmail));
      });

      const publisher = app.get(EventPublisher);
      const publish = publisher.publish.bind(publisher);
      account.mock.method(publisher, 'publish', async (event: NewEvent) => {
        if (
          !isRecord(event.data) ||
          (event.data.userId !== invitedId && event.data.orgId !== organizationId)
        ) {
          return publish(event);
        }

        if (event.data.userId === invitedId) {
          attempts.push(event);
          if (attempts.length === 1) throw new Error('Broker unavailable');
        }
        assert.ok(event.eventId);
        assert.ok(event.occurredAt);
        const envelope = {
          ...event,
          eventId: event.eventId,
          occurredAt: event.occurredAt,
          producer: 'identity',
        };
        published.push(envelope);
        return envelope;
      });

      async function event(type: string) {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const match = published.find((message) => message.type === type);
          if (match) return match;
          await setTimeout(25);
        }
        assert.fail(`Event ${type} was not published`);
      }

      await database.client.insert(users).values({
        id: invitedId,
        email: invitedEmail,
        organizationId,
        fullName: 'Invited Technician',
        role: 'client_technician',
        language: 'sq',
        skills: ['electrical'],
        unitIds: ['unit-2'],
      });
      await database.client.insert(invitations).values({
        userId: invitedId,
        tokenHash: createHash('sha256').update(invitation).digest('hex'),
        expiresAt: new Date(Date.now() + 60_000),
      });
      assert.equal((await post('activate', { token: invitation, password: 'short' })).status, 400);
      const activation = await Promise.all([
        post('activate', { token: invitation, password }),
        post('activate', { token: invitation, password }),
      ]);
      assert.deepEqual(activation.map(({ status }) => status).sort(), [204, 400]);
      const activated = await event('UserActivated');
      assert.equal(attempts[0].eventId, activated.eventId);
      assert.deepEqual(activated.data, {
        userId: invitedId,
        orgId: organizationId,
        email: invitedEmail,
        fullName: 'Invited Technician',
        phone: null,
        role: 'client_technician',
        skills: ['electrical'],
        unitIds: ['unit-2'],
        language: 'sq',
        active: true,
      });

      async function loginWithPassword(value: string) {
        const response = await post('login', {
          email: invitedEmail,
          password: value,
          client: 'mobile',
        });
        assert.equal(response.status, 200);
        return (await response.json()) as Required<TokenResponse>;
      }

      const session = await loginWithPassword(password);
      const other = await loginWithPassword(password);
      function profile(method: string, body?: object, path = '') {
        return fetch(`${profileUrl}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${session.accessToken}`,
            'content-type': 'application/json',
          },
          body: body && JSON.stringify(body),
        });
      }
      assert.equal((await fetch(profileUrl)).status, 401);
      assert.deepEqual(await (await profile('GET')).json(), {
        ...(activated.data as object),
        mode: 'self',
        permissions: [],
      });
      assert.equal((await profile('PATCH', { role: 'platform_admin' })).status, 400);
      const update = await profile('PATCH', {
        fullName: 'Updated Technician',
        phone: '+38344123456',
        language: 'en',
      });
      assert.equal(update.status, 200);
      const updated = (await update.json()) as Record<string, unknown>;
      assert.equal(updated.fullName, 'Updated Technician');
      assert.equal(updated.phone, '+38344123456');
      assert.equal(updated.language, 'en');
      assert.deepEqual(
        { ...((await event('UserUpdated')).data as object), mode: 'self', permissions: [] },
        updated,
      );

      const forgotten = await Promise.all([
        post('forgot-password', { email: invitedEmail.toUpperCase() }),
        post('forgot-password', { email: `missing-${unique}@example.test` }),
        post('forgot-password', { email: 123 }),
      ]);
      assert.deepEqual(
        forgotten.map(({ status }) => status),
        [204, 204, 204],
      );
      const resetEvent = (await event('PasswordResetRequested')).data as {
        email: string;
        code: string;
      };
      assert.equal(resetEvent.email, invitedEmail);
      assert.match(resetEvent.code, /^[0-9]{6}$/);
      const [stored] = await database.client
        .select()
        .from(passwordResets)
        .where(eq(passwordResets.userId, invitedId));
      assert.match(stored.tokenHash, /^[0-9a-f]{64}$/);
      const resetPassword = randomBytes(24).toString('base64url');
      const resetBody = { email: invitedEmail, code: resetEvent.code, password: resetPassword };
      const resetRecord = eq(passwordResets.id, stored.id);
      await database.client
        .update(passwordResets)
        .set({ expiresAt: new Date(0) })
        .where(resetRecord);
      assert.equal((await post('reset-password', resetBody)).status, 400);
      await database.client
        .update(passwordResets)
        .set({ expiresAt: stored.expiresAt, attempts: 5 })
        .where(resetRecord);
      assert.equal((await post('reset-password', resetBody)).status, 400);
      await database.client.update(passwordResets).set({ attempts: 0 }).where(resetRecord);
      const wrongCode = resetEvent.code === '000000' ? '000001' : '000000';
      assert.equal((await post('reset-password', { ...resetBody, code: wrongCode })).status, 400);
      const resets = await Promise.all([
        post('reset-password', resetBody),
        post('reset-password', resetBody),
      ]);
      assert.deepEqual(resets.map(({ status }) => status).sort(), [204, 400]);
      const [used] = await database.client.select().from(passwordResets).where(resetRecord);
      assert.equal(used.attempts, 1);
      assert.ok(used.usedAt);
      assert.deepEqual(
        await database.client
          .select()
          .from(refreshTokens)
          .where(and(eq(refreshTokens.userId, invitedId), isNull(refreshTokens.revokedAt))),
        [],
      );
      for (const refreshToken of [session.refreshToken, other.refreshToken]) {
        assert.equal((await post('refresh', { refreshToken })).status, 401);
      }

      const recovered = await loginWithPassword(resetPassword);
      const newPassword = randomBytes(24).toString('base64url');
      assert.equal(
        (await profile('PATCH', { currentPassword: password, newPassword }, '/password')).status,
        400,
      );
      assert.equal(
        (await profile('PATCH', { currentPassword: resetPassword, newPassword }, '/password'))
          .status,
        204,
      );
      assert.equal((await post('refresh', { refreshToken: recovered.refreshToken })).status, 401);
      await loginWithPassword(newPassword);
    });
  },
);

test(
  'registration and client management enforce review and access rules',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
    process.env.CORS_ORIGIN = 'https://frontend.example.test';
    const app = await createApp({ logger: false });
    const { client } = app.get(Database);
    const prefix = 'registration-' + randomBytes(5).toString('hex') + '-';
    const companyName = 'Company ' + prefix;
    const matchingEmail = prefix + '%@example.test';
    const matchingName = '%' + prefix + '%';
    const published: EventEnvelope<Record<string, unknown>>[] = [];

    context.after(async () => {
      try {
        await client.delete(identityEvents).where(
          sql`${identityEvents.event}->'data'->>'email' like ${matchingEmail}
              or ${identityEvents.event}->'data'->>'name' like ${matchingName}
              or ${identityEvents.event}->'data'->>'orgId' in (
                select ${organizations.id}::text from ${organizations}
                where ${organizations.name} like ${matchingName}
              )`,
        );
        await client
          .delete(registrationRequests)
          .where(sql`${registrationRequests.email} like ${matchingEmail}`);
        await client.delete(clientAccessGrants).where(
          inArray(
            clientAccessGrants.organizationId,
            client
              .select({ id: organizations.id })
              .from(organizations)
              .where(sql`${organizations.name} like ${matchingName}`),
          ),
        );
        await client.delete(users).where(sql`${users.email} like ${matchingEmail}`);
        await client.delete(organizations).where(sql`${organizations.name} like ${matchingName}`);
      } finally {
        await app.close();
      }
    });

    const publisher = app.get(EventPublisher);
    const publish = publisher.publish.bind(publisher);
    context.mock.method(publisher, 'publish', async (event: NewEvent) => {
      if (!isRecord(event.data)) return publish(event);
      const { orgId } = event.data;
      const organization =
        typeof orgId === 'string' &&
        (await client.query.organizations.findFirst({
          columns: { id: true },
          where: sql`${organizations.id} = ${orgId} and ${organizations.name} like ${matchingName}`,
        }));
      if (
        !organization &&
        ![event.data.email, event.data.name].some(
          (value) => typeof value === 'string' && value.includes(prefix),
        )
      ) {
        return publish(event);
      }
      assert.ok(event.eventId && event.occurredAt);
      const envelope = {
        ...event,
        data: event.data,
        eventId: event.eventId,
        occurredAt: event.occurredAt,
        producer: 'identity',
      };
      published.push(envelope);
      return envelope;
    });
    async function findEvent(type: string, reference: string, previousId?: string) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const event = published.find(
          (message) =>
            message.type === type &&
            [message.data.email, message.data.name].includes(reference) &&
            message.eventId !== previousId,
        );
        if (event) return event;
        await setTimeout(25);
      }
      assert.fail('Event ' + type + ' was not published');
    }

    await migrate(client, { migrationsFolder: 'migrations' });
    const password = randomBytes(24).toString('base64url');
    const passwordHash = await hashPassword(password);
    const [admin, dispatcher] = await client
      .insert(users)
      .values([
        {
          email: prefix + 'admin@example.test',
          fullName: 'Platform Admin',
          role: 'platform_admin',
          status: 'active',
          passwordHash,
        },
        {
          email: prefix + 'dispatcher@example.test',
          fullName: 'Dispatcher',
          role: 'dispatcher',
          status: 'active',
          passwordHash,
        },
      ])
      .returning();
    const signer = app.get(AccessTokenSigner);
    const adminToken = await signer.sign(admin, null);
    const dispatcherToken = await signer.sign(dispatcher, null);

    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api/v1';
    const resource = '/registration-requests';
    function request(method: string, path = '', body?: object, token?: string) {
      return send(method, resource + path, body, token);
    }
    function send(method: string, path: string, body?: object, token?: string) {
      const headers = new Headers({ 'accept-language': 'sq-AL,en;q=0.8' });
      if (body) headers.set('content-type', 'application/json');
      if (token) headers.set('authorization', 'Bearer ' + token);
      return fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
    }
    async function checkError(response: Response, status: number, code: string) {
      assert.equal(response.status, status);
      assert.equal(((await response.json()) as { code: string }).code, code);
    }

    const email = prefix + 'company@example.test';
    const business = {
      organizationType: 'business',
      organizationName: companyName,
      businessNumber: 'business-001',
      fullName: 'Company Admin',
      email,
      maintenanceMode: 'self',
    };

    assert.equal(
      (await request('POST', '', { ...business, organizationName: undefined })).status,
      400,
    );
    assert.equal(
      (await request('POST', '', { ...business, businessNumber: undefined })).status,
      400,
    );
    assert.equal(
      (
        await request('POST', '', {
          ...business,
          organizationType: 'building',
          buildingName: 'Building',
          unitCount: 0,
        })
      ).status,
      400,
    );
    await checkError(
      await request('POST', '', { ...business, email: admin.email.toUpperCase() }),
      409,
      'EMAIL_IN_USE',
    );

    const submissions = await Promise.all([
      request('POST', '', business),
      request('POST', '', { ...business, email: ' ' + email.toUpperCase() + ' ' }),
    ]);
    assert.deepEqual(submissions.map(({ status }) => status).sort(), [201, 409]);
    const submitted = (await submissions.find(({ status }) => status === 201)?.json()) as {
      id: string;
      status: string;
    };
    assert.equal(submitted.status, 'pending_verification');
    const path = '/' + submitted.id;
    const resendPath = path + '/resend-code';
    const verifyPath = path + '/verify';

    assert.equal((await request('GET')).status, 401);
    assert.equal((await request('GET', path, undefined, dispatcherToken)).status, 403);
    assert.equal(
      (await request('PATCH', path, { decision: 'approve' }, dispatcherToken)).status,
      403,
    );
    await checkError(
      await request('PATCH', path, { decision: 'approve' }, adminToken),
      409,
      'REGISTRATION_NOT_PENDING',
    );

    const list = await request(
      'GET',
      '?status=pending_verification&page=1&pageSize=1',
      undefined,
      adminToken,
    );
    assert.equal(list.status, 200);
    const page = (await list.json()) as { data: { id: string }[]; meta: unknown };
    assert.deepEqual(
      page.data.map(({ id }) => id),
      [submitted.id],
    );
    assert.deepEqual(page.meta, { page: 1, pageSize: 1, total: 1, totalPages: 1 });

    const first = await findEvent('EmailVerificationRequested', email);
    assert.equal(first.version, 2);
    assert.equal(first.data.language, 'sq');
    assert.equal(first.data.registrationRequestId, submitted.id);
    const code = String(first.data.code);
    assert.match(code, /^[0-9]{6}$/);
    const [verification] = await client
      .select()
      .from(emailVerifications)
      .where(eq(emailVerifications.registrationRequestId, submitted.id));
    assert.match(verification.tokenHash, /^[0-9a-f]{64}$/);
    assert.equal(verification.expiresAt.getTime() - verification.createdAt.getTime(), 900_000);

    const wrongCode = code === '000000' ? '000001' : '000000';
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await checkError(
        await request('POST', verifyPath, { code: wrongCode }),
        400,
        'VERIFICATION_CODE_INVALID',
      );
    }
    await checkError(await request('POST', verifyPath, { code }), 400, 'VERIFICATION_CODE_INVALID');
    const [exhausted] = await client
      .select()
      .from(emailVerifications)
      .where(eq(emailVerifications.id, verification.id));
    assert.equal(exhausted.attempts, 5);
    await client
      .update(emailVerifications)
      .set({ expiresAt: new Date(0) })
      .where(eq(emailVerifications.id, verification.id));
    await checkError(await request('POST', verifyPath, { code }), 400, 'VERIFICATION_CODE_EXPIRED');

    const tooSoon = await request('POST', resendPath);
    assert.ok(Number(tooSoon.headers.get('retry-after')) > 0);
    await checkError(tooSoon, 429, 'VERIFICATION_RESEND_RATE_LIMITED');
    await client
      .update(emailVerifications)
      .set({ createdAt: new Date(Date.now() - 61_000) })
      .where(eq(emailVerifications.id, verification.id));
    const resends = await Promise.all([request('POST', resendPath), request('POST', resendPath)]);
    assert.deepEqual(resends.map(({ status }) => status).sort(), [200, 429]);
    const replacement = await findEvent('EmailVerificationRequested', email, first.eventId);
    assert.notEqual(replacement.data.code, code);
    await checkError(await request('POST', verifyPath, { code }), 400, 'VERIFICATION_CODE_INVALID');

    const verified = await request('POST', verifyPath, { code: replacement.data.code });
    assert.equal(verified.status, 200);
    assert.deepEqual(await verified.json(), { id: submitted.id, status: 'pending' });
    await findEvent('RegistrationSubmitted', email);
    await checkError(
      await request('POST', verifyPath, { code: replacement.data.code }),
      400,
      'VERIFICATION_CODE_INVALID',
    );

    await checkError(
      await request('PATCH', path, { decision: 'approve' }, adminToken),
      422,
      'REGISTRATION_QUOTE_REQUIRED',
    );
    assert.deepEqual(await client.select().from(users).where(eq(users.email, email)), []);
    assert.deepEqual(
      await client.select().from(organizations).where(eq(organizations.name, companyName)),
      [],
    );

    await context.test(
      'keeps distinct sites in the same city with a pending application',
      async () => {
        const sites = [
          {
            name: 'North Building',
            city: 'Tirana',
            address: '10 Main Street',
            scope: 'building_with_units',
          },
          {
            name: 'Shared Courtyard',
            city: 'Tirana',
            address: '12 Main Street',
            scope: 'common_areas',
          },
        ];
        const email = prefix + 'sites@example.test';
        const application = {
          organizationType: 'building',
          buildingName: 'Buildings ' + prefix,
          unitCount: 12,
          fullName: 'Building Admin',
          maintenanceMode: 'managed',
          email,
        };
        await checkError(
          await request('POST', '', {
            ...application,
            sites: [sites[0], { ...sites[1], city: ' TIRANA ', address: '10  main street' }],
          }),
          400,
          'REGISTRATION_DUPLICATE_ADDRESS',
        );
        assert.equal(
          (
            await request('POST', '', {
              ...application,
              sites: [{ ...sites[0], scope: 'private' }],
            })
          ).status,
          400,
        );
        const submitted = await request('POST', '', { ...application, sites });
        assert.equal(submitted.status, 201);
        const { id } = (await submitted.json()) as { id: string };
        const path = '/' + id;
        const details = await request('GET', path, undefined, adminToken);
        assert.equal(details.status, 200);
        const { sites: savedSites } = (await details.json()) as RegistrationRequest;
        assert.ok(savedSites);
        assert.deepEqual(
          savedSites.map(({ name, city, address, scope }) => ({ name, city, address, scope })),
          sites,
        );
        const refs = savedSites.map(({ ref }) => ref);
        assert.equal(new Set(refs).size, sites.length);
        for (const ref of refs) assert.match(ref, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);

        const verification = await findEvent('EmailVerificationRequested', email);
        assert.equal(
          (await request('POST', path + '/verify', { code: verification.data.code })).status,
          200,
        );
        const pending = await request('GET', path, undefined, adminToken);
        assert.equal(pending.status, 200);
        const record = (await pending.json()) as RegistrationRequest;
        assert.equal(record.status, 'pending');
        assert.equal(record.organizationType, 'building');
        assert.equal(record.maintenanceMode, 'managed');
        assert.deepEqual(record.sites, savedSites);
      },
    );

    const buildingEmail = prefix + 'building@example.test';
    const building = await request('POST', '', {
      organizationType: 'building',
      buildingName: 'Building',
      unitCount: 12,
      fullName: 'Building Admin',
      email: buildingEmail,
    });
    assert.equal(building.status, 201);
    const buildingPath = '/' + ((await building.json()) as { id: string }).id;
    const buildingCode = await findEvent('EmailVerificationRequested', buildingEmail);
    assert.equal(
      (await request('POST', buildingPath + '/verify', { code: buildingCode.data.code })).status,
      200,
    );
    assert.equal(
      (await request('PATCH', buildingPath, { decision: 'reject', reason: '   ' }, adminToken))
        .status,
      400,
    );
    const reason = 'Details could not be confirmed.';
    const rejected = await request(
      'PATCH',
      buildingPath,
      { decision: 'reject', reason },
      adminToken,
    );
    assert.equal(rejected.status, 200);
    assert.equal((await findEvent('RegistrationRejected', buildingEmail)).data.reason, reason);
    const details = await request('GET', buildingPath, undefined, adminToken);
    assert.equal(details.status, 200);
    const state = (await details.json()) as { status: string; reason: string; reviewedBy: string };
    assert.deepEqual(
      [state.status, state.reason, state.reviewedBy],
      ['rejected', reason, admin.id],
    );

    await context.test(
      'platform admins can grant dated access, update and suspend a client',
      async () => {
        const validThrough = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
        const input = {
          name: prefix + '% Direct Client',
          type: 'business',
          businessNumber: 'direct-001',
          admin: { email: prefix + 'direct@example.test', fullName: 'Direct Client Admin' },
        };
        assert.equal((await send('POST', '/clients', input, dispatcherToken)).status, 403);
        assert.equal(
          (await send('POST', '/clients', { ...input, businessNumber: null }, adminToken)).status,
          400,
        );
        await checkError(
          await send('POST', '/clients', input, adminToken),
          400,
          'CLIENT_PAYMENT_OR_GRANT_REQUIRED',
        );
        const grant = { validThrough, reason: 'Dated service trial approved by operations' };
        const created = await send('POST', '/clients', { ...input, grant }, adminToken);
        assert.equal(created.status, 201);
        const record = (await created.json()) as Organization & { admin: UserRecord };
        assert.equal(record.status, 'active');
        assert.equal(record.maintenanceMode, 'managed');
        assert.equal(record.admin.role, 'client_admin');
        assert.equal(record.admin.status, 'invited');
        assert.equal(record.admin.orgId, record.id);
        assert.ok(!('token' in record) && !('passwordHash' in record.admin));
        const [audit] = await client
          .select()
          .from(clientAccessGrants)
          .where(eq(clientAccessGrants.organizationId, record.id));
        assert.equal(audit.grantedBy, admin.id);
        assert.equal(audit.reason, grant.reason);
        assert.ok(audit.expiresAt > audit.grantedAt);
        await checkError(
          await send('POST', '/clients', { ...input, grant }, adminToken),
          409,
          'EMAIL_IN_USE',
        );

        const query = new URLSearchParams({ search: prefix.toUpperCase() + '%', pageSize: '1' });
        const list = await send('GET', '/clients?' + query, undefined, adminToken);
        assert.equal(list.status, 200);
        const page = (await list.json()) as { data: Organization[]; meta: unknown };
        assert.deepEqual(page.meta, { page: 1, pageSize: 1, total: 1, totalPages: 1 });
        assert.equal(page.data[0].id, record.id);

        const clientPath = '/clients/' + record.id;
        assert.equal((await send('GET', clientPath, undefined, dispatcherToken)).status, 403);
        const name = input.name + ' Updated';
        assert.equal((await send('PATCH', clientPath, { name }, adminToken)).status, 200);
        assert.equal(
          (await send('PATCH', clientPath + '/mode', { maintenanceMode: 'self' }, adminToken))
            .status,
          200,
        );
        const mode = await findEvent('ClientModeChanged', name);
        assert.equal(mode.data.orgId, record.id);
        assert.equal(mode.data.maintenanceMode, 'self');
        const found = await send('GET', clientPath, undefined, adminToken);
        assert.equal(found.status, 200);
        assert.equal(((await found.json()) as Organization).name, name);

        const invite = await findEvent('UserInvited', input.admin.email);
        assert.equal(
          (await send('POST', '/auth/activate', { token: invite.data.token, password })).status,
          204,
        );
        const login = { email: input.admin.email, password, client: 'mobile' };
        const expiresAt = new Date(Date.now() + 5 * 60_000);
        await client
          .update(clientAccessGrants)
          .set({ expiresAt })
          .where(eq(clientAccessGrants.organizationId, record.id));
        const session = await send('POST', '/auth/login', login);
        assert.equal(session.status, 200);
        const { accessToken, refreshToken } = (await session.json()) as TokenResponse;
        const { payload } = await jwtVerify(accessToken, publicKey);
        assert.equal(payload.exp, Math.floor(expiresAt.getTime() / 1_000));
        assert.equal(
          (await send('PATCH', clientPath + '/status', { status: 'suspended' }, adminToken)).status,
          200,
        );
        await checkError(
          await send('POST', '/auth/login', login),
          403,
          'AUTH_ORGANIZATION_SUSPENDED',
        );
        await checkError(
          await send('POST', '/auth/refresh', { client: 'mobile', refreshToken }),
          403,
          'AUTH_ORGANIZATION_SUSPENDED',
        );
        assert.equal(
          (await send('PATCH', clientPath + '/status', { status: 'active' }, adminToken)).status,
          200,
        );
        assert.equal((await send('POST', '/auth/login', login)).status, 200);
        await client
          .update(clientAccessGrants)
          .set({
            grantedAt: new Date('2025-01-01T00:00:00.000Z'),
            expiresAt: new Date('2025-01-02T00:00:00.000Z'),
          })
          .where(eq(clientAccessGrants.organizationId, record.id));
        await checkError(
          await send('GET', '/users/me', undefined, accessToken),
          403,
          'CLIENT_GRANT_EXPIRED',
        );
      },
    );
  },
);

test(
  'team management scopes invitations and supervisor grants, enforces seats, and revokes sessions',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
    process.env.CORS_ORIGIN = 'https://frontend.example.test';
    const app = await createApp({ logger: false });
    const { client } = app.get(Database);
    const prefix = 'user-management-' + randomBytes(5).toString('hex');
    const city = { code: prefix, nameEn: 'City ' + prefix, nameSq: 'Qytet ' + prefix };
    const selfId = randomUUID();
    const managedId = randomUUID();
    const email = (name: string) => prefix + '-' + name + '@example.test';
    context.after(async () => {
      try {
        await client.delete(identityEvents)
          .where(sql`${identityEvents.event}->'data'->>'email' like ${prefix + '%'}
            or ${identityEvents.event}->'data'->>'orgId' in (${selfId}, ${managedId})`);
        const [subscription] = await client
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.organizationId, selfId));
        if (subscription) {
          await client
            .delete(subscriptionTerms)
            .where(
              inArray(
                subscriptionTerms.invoiceId,
                client
                  .select({ id: invoices.id })
                  .from(invoices)
                  .where(eq(invoices.subscriptionId, subscription.id)),
              ),
            );
          await client.delete(invoices).where(eq(invoices.subscriptionId, subscription.id));
          await client.delete(subscriptions).where(eq(subscriptions.id, subscription.id));
          const [relation] = await client
            .delete(registrationQuotes)
            .where(eq(registrationQuotes.registrationRequestId, subscription.registrationRequestId))
            .returning();
          await client
            .delete(registrationRequests)
            .where(eq(registrationRequests.id, subscription.registrationRequestId));
          if (relation) await client.delete(quotes).where(eq(quotes.id, relation.quoteId));
        }
        await client.delete(users).where(sql`${users.email} like ${prefix + '%'}`);
        await client
          .delete(organizations)
          .where(sql`${organizations.id} in (${selfId}, ${managedId})`);
        await client.delete(cities).where(eq(cities.code, city.code));
      } finally {
        await app.close();
      }
    });

    const events: EventEnvelope<Record<string, unknown>>[] = [];
    const publisher = app.get(EventPublisher);
    const publish = publisher.publish.bind(publisher);
    context.mock.method(publisher, 'publish', async (event: NewEvent) => {
      if (!isRecord(event.data)) return publish(event);
      const { email, orgId } = event.data;
      if (
        orgId !== selfId &&
        orgId !== managedId &&
        (typeof email !== 'string' || !email.startsWith(prefix)) &&
        event.type !== 'PlatformTeamMemberSnapshot'
      ) {
        return publish(event);
      }
      assert.ok(event.eventId && event.occurredAt);
      const envelope = {
        ...event,
        data: event.data,
        eventId: event.eventId,
        occurredAt: event.occurredAt,
        producer: 'identity',
      };
      events.push(envelope);
      return envelope;
    });

    async function findEvent(type: string, recipient: string, previousId?: string) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const event = events.find(
          (event) =>
            event.type === type && event.data.email === recipient && event.eventId !== previousId,
        );
        if (event) return event;
        await setTimeout(25);
      }
      assert.fail(type + ' was not published');
    }

    await migrate(client, { migrationsFolder: 'migrations' });
    await client.insert(organizations).values([
      { id: selfId, name: 'Self-managed test', type: 'business', maintenanceMode: 'self' },
      { id: managedId, name: 'Managed test', type: 'business', maintenanceMode: 'managed' },
    ]);
    const password = randomBytes(24).toString('base64url');
    const passwordHash = await hashPassword(password);
    const [platformAdmin, selfAdmin, managedAdmin] = await client
      .insert(users)
      .values([
        {
          fullName: 'Platform Admin',
          email: email('platform'),
          role: 'platform_admin',
          status: 'active',
          passwordHash,
        },
        {
          fullName: 'Client Admin',
          email: email('self'),
          role: 'client_admin',
          status: 'active',
          passwordHash,
          organizationId: selfId,
        },
        {
          fullName: 'Client Admin',
          email: email('managed'),
          role: 'client_admin',
          status: 'active',
          passwordHash,
          organizationId: managedId,
        },
      ])
      .returning();
    await client.transaction(async (transaction) => {
      await seedPlanCatalog(transaction);
      await transaction.insert(cities).values(city);
      await seedDemoTerms(
        transaction,
        [
          {
            orgId: selfId,
            ownerEmail: selfAdmin.email,
            planCode: 'start',
            segmentCode: 'business',
            site: {
              address: '10 Main Street',
              city: city.nameSq,
              scope: 'business',
              staffCount: 8,
            },
          },
        ],
        new Date(),
      );
    });
    const signer = app.get(AccessTokenSigner);
    const platformToken = await signer.sign(platformAdmin, null);
    const selfToken = await signer.sign(selfAdmin, 'self');
    const managedToken = await signer.sign(managedAdmin, 'managed');
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api/v1';

    function request(method: string, path: string, token?: string, body?: object) {
      const headers = new Headers({ 'content-type': 'application/json' });
      if (token) headers.set('authorization', 'Bearer ' + token);
      return fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
    }

    const dispatcherEmail = email('dispatcher');
    const invite = '/users/invitations';
    const dispatcher = {
      email: ' ' + dispatcherEmail.toUpperCase() + ' ',
      fullName: 'Dispatcher',
      role: 'dispatcher',
      language: 'sq',
    };
    const invites = await Promise.all([
      request('POST', invite, platformToken, dispatcher),
      request('POST', invite, platformToken, dispatcher),
    ]);
    assert.deepEqual(invites.map(({ status }) => status).sort(), [201, 409]);
    const invited = (await invites.find(({ status }) => status === 201)?.json()) as UserRecord;
    assert.equal(invited.email, dispatcherEmail);
    assert.equal(invited.orgId, null);
    assert.equal(invited.status, 'invited');
    assert.ok(!('passwordHash' in invited) && !('token' in invited));
    const dispatcherPath = '/users/' + invited.userId;

    const technician = {
      email: email('tech'),
      fullName: '% Technician',
      role: 'client_technician',
      cityCodes: [city.code, 'durres'],
      skills: ['electrical', 'plumbing'],
      allSkills: true,
    };
    assert.equal((await request('POST', invite, platformToken, technician)).status, 403);
    assert.equal((await request('POST', invite, managedToken, technician)).status, 403);
    assert.equal(
      (await request('POST', invite, selfToken, { ...technician, orgId: managedId })).status,
      400,
    );
    const tech = await request('POST', invite, selfToken, technician);
    assert.equal(tech.status, 201);
    const techRecord = (await tech.json()) as UserRecord;
    assert.equal(techRecord.orgId, selfId);
    assert.deepEqual(techRecord.cityCodes, technician.cityCodes);
    assert.deepEqual(techRecord.skills, technician.skills);
    assert.equal(techRecord.allSkills, true);
    const techPath = '/users/' + techRecord.userId;
    const member = await request('POST', invite, managedToken, {
      email: email('member'),
      fullName: 'Client User',
      role: 'client_user',
    });
    assert.equal(member.status, 201);
    assert.equal(((await member.json()) as UserRecord).orgId, managedId);

    assert.equal((await request('GET', '/users')).status, 401);
    assert.equal((await request('GET', '/users?orgId=' + managedId, selfToken)).status, 403);
    const list = await request('GET', '/users?page=1&pageSize=1', selfToken);
    assert.equal(list.status, 200);
    const page = (await list.json()) as { data: UserRecord[]; meta: unknown };
    assert.deepEqual(page.meta, { page: 1, pageSize: 1, total: 2, totalPages: 2 });
    assert.equal(page.data[0].orgId, selfId);
    const filtered = await request(
      'GET',
      '/users?orgId=' + selfId + '&role=client_technician&status=invited&search=%25+TECH',
      platformToken,
    );
    assert.equal(filtered.status, 200);
    assert.deepEqual(
      ((await filtered.json()) as { data: UserRecord[] }).data.map(({ userId }) => userId),
      [techRecord.userId],
    );

    assert.equal((await request('PATCH', techPath, managedToken, { skills: [] })).status, 404);
    assert.equal(
      (await request('PATCH', techPath + '/status', managedToken, { status: 'deactivated' }))
        .status,
      404,
    );
    assert.equal(
      (await request('POST', techPath + '/resend-invitation', managedToken)).status,
      404,
    );
    assert.equal((await request('PATCH', techPath, selfToken, { unitIds: null })).status, 400);
    const changes = { skills: ['electrical'], unitIds: ['unit-2'] };
    const edited = await request('PATCH', techPath, selfToken, changes);
    assert.equal(edited.status, 200);
    const updated = await findEvent('UserUpdated', technician.email);
    assert.deepEqual(updated.data.skills, changes.skills);
    assert.deepEqual(updated.data.unitIds, changes.unitIds);

    const permission = techPath + '/permissions/manage-maintenance';
    assert.equal((await request('PATCH', permission, managedToken, { granted: true })).status, 404);
    assert.equal((await request('PATCH', permission, selfToken, { granted: true })).status, 403);
    const techInvitation = await findEvent('UserInvited', technician.email);
    assert.equal(
      (
        await request('POST', '/auth/activate', undefined, {
          token: techInvitation.data.token,
          password,
        })
      ).status,
      204,
    );
    const [activeTech] = await client.select().from(users).where(eq(users.id, techRecord.userId));
    const techToken = await signer.sign(activeTech, 'self');
    assert.equal((await request('PATCH', permission, selfToken, { granted: true })).status, 200);
    assert.equal(
      (await request('PATCH', techPath + '/permissions/record-cash', techToken, { granted: true }))
        .status,
      403,
    );
    assert.equal((await request('GET', '/users?orgId=' + managedId, techToken)).status, 403);
    const inviteMember = {
      email: email('delegate-member'),
      fullName: 'Invited by technician',
      role: 'client_user',
    };
    assert.equal((await request('POST', invite, techToken, inviteMember)).status, 201);
    assert.equal((await request('GET', '/users/me', techToken)).status, 200);
    const teamSnapshot = async (granted: boolean) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const latest = events.findLast(
          (event) => event.type === 'ClientTeamSnapshot' && event.data.orgId === selfId,
        );
        const member = (
          latest?.data.members as { userId: string; permissions: string[] }[] | undefined
        )?.find(({ userId }) => userId === techRecord.userId);
        if (latest && member && member.permissions.includes('manage_maintenance') === granted)
          return latest;
        await setTimeout(25);
      }
      assert.fail('The current team snapshot was not published');
    };
    const granted = await teamSnapshot(true);
    assert.equal(granted.version, 1);
    assert.deepEqual(
      (granted.data.siteCities as { cityCode: string }[]).map(({ cityCode }) => cityCode),
      [city.code],
    );
    assert.equal((await request('PATCH', permission, selfToken, { granted: false })).status, 200);
    assert.equal((await request('POST', invite, techToken, inviteMember)).status, 403);
    assert.equal((await request('GET', '/users', techToken)).status, 403);
    const revoked = await teamSnapshot(false);
    assert.ok(Number(revoked.data.membershipRevision) > Number(granted.data.membershipRevision));
    const replay = new IdentityReplay(app.get(Database));
    for await (const event of replay.events()) {
      if (event.type === 'ClientTeamSnapshot' && event.data.orgId === selfId) {
        assert.deepEqual(JSON.parse(JSON.stringify(event.data)), revoked.data);
      }
    }
    const seatRequests = await Promise.all(
      Array.from({ length: 3 }, (_, index) =>
        request('POST', invite, selfToken, { ...technician, email: email('extra-' + index) }),
      ),
    );
    assert.deepEqual(seatRequests.map(({ status }) => status).sort(), [201, 201, 409]);
    assert.equal(
      ((await seatRequests.find(({ status }) => status === 409)?.json()) as { code: string }).code,
      'CLIENT_TECHNICIAN_LIMIT_REACHED',
    );

    const initial = await findEvent('UserInvited', dispatcherEmail);
    assert.equal(initial.version, 1);
    assert.deepEqual(Object.keys(initial.data).sort(), ['email', 'language', 'token']);
    assert.equal(initial.data.language, 'sq');
    assert.equal(typeof initial.data.token, 'string');
    assert.equal(
      (await request('PATCH', dispatcherPath + '/status', platformToken, { status: 'active' }))
        .status,
      409,
    );
    assert.equal(
      (await request('POST', dispatcherPath + '/resend-invitation', platformToken)).status,
      204,
    );
    const renewed = await findEvent('UserInvited', dispatcherEmail, initial.eventId);
    assert.notEqual(initial.data.token, renewed.data.token);
    assert.equal(
      (await request('POST', '/auth/activate', undefined, { token: initial.data.token, password }))
        .status,
      400,
    );
    assert.equal(
      (await request('POST', '/auth/activate', undefined, { token: renewed.data.token, password }))
        .status,
      204,
    );
    assert.equal(
      (await request('POST', dispatcherPath + '/resend-invitation', platformToken)).status,
      409,
    );

    const login = await request('POST', '/auth/login', undefined, {
      email: dispatcherEmail,
      password,
      client: 'mobile',
    });
    assert.equal(login.status, 200);
    const session = (await login.json()) as TokenResponse;
    assert.equal(
      (await request('GET', '/users?orgId=' + managedId, session.accessToken)).status,
      200,
    );
    assert.equal((await request('POST', invite, session.accessToken, technician)).status, 403);
    const deactivated = await request('PATCH', dispatcherPath + '/status', platformToken, {
      status: 'deactivated',
    });
    assert.equal(deactivated.status, 200);
    assert.equal((await findEvent('UserDeactivated', dispatcherEmail)).data.active, false);
    assert.equal((await request('GET', '/users', session.accessToken)).status, 403);
    const refresh = await request('POST', '/auth/refresh', undefined, {
      refreshToken: session.refreshToken,
      client: 'mobile',
    });
    assert.equal(refresh.status, 401);
    const [stored] = await client
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.userId, invited.userId));
    assert.ok(stored.revokedAt);
  },
);
