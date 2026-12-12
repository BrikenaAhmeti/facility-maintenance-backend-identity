import { and, eq, isNull, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { jwtVerify } from 'jose';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { hashPassword } from '../src/auth/password-hash';
import { Database } from '../src/database/database';
import {
  identityEvents,
  invitations,
  organizations,
  passwordResets,
  refreshTokens,
  users,
} from '../src/database/identity-schema';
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
        await database.client
          .delete(identityEvents)
          .where(sql`${identityEvents.event}->'data'->>'userId' = ${invitedId}`);
        await redis.del(redisKey('email', invitedEmail));
      });

      const publisher = app.get(EventPublisher);
      const publish = publisher.publish.bind(publisher);
      account.mock.method(publisher, 'publish', async (event: NewEvent) => {
        if (!isRecord(event.data) || event.data.userId !== invitedId) return publish(event);

        attempts.push(event);
        if (attempts.length === 1) throw new Error('Broker unavailable');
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
      assert.deepEqual(await (await profile('GET')).json(), activated.data);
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
      assert.deepEqual((await event('UserUpdated')).data, updated);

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
