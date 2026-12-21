import { and, eq, isNull } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Pool } from 'pg';
import type { AuditRecorded } from '../src/audit/audit-record';
import { AuthKeys } from '../src/auth/auth-keys';
import { hashPassword } from '../src/auth/password-hash';
import { Database } from '../src/database/database';
import {
  emailVerifications,
  organizations,
  refreshTokens,
  users,
} from '../src/database/identity-schema';
import { createApp } from '../src/main';
import type { EventEnvelope } from '../src/shared/event';
import { EventPublisher } from '../src/shared/event-publisher';

type Tokens = { accessToken: string; refreshToken: string };

test(
  'audits identity access, expires verification and enforces both Redis rate limits',
  {
    skip: process.env.E2E_USE_SERVICES !== 'true',
    timeout: 30_000,
  },
  async (context) => {
    assert.ok(process.env.DATABASE_URL);
    const url = new URL(process.env.DATABASE_URL);
    const postgres = new Pool({ connectionString: url.href });
    const suffix = randomBytes(4).toString('hex');
    const name = 'identity_security_' + suffix;
    const correlation = 'security-' + suffix;
    let closeApp = () => Promise.resolve();
    context.after(async () => {
      try {
        await closeApp();
        await postgres.query(`DROP DATABASE IF EXISTS ${name}`);
      } finally {
        await postgres.end();
      }
    });

    await postgres.query(`CREATE DATABASE ${name}`);
    url.pathname = '/' + name;
    const origin = 'https://web.example.test';
    const secondOrigin = 'https://staff.example.test';
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.DATABASE_URL = url.href;
    process.env.CORS_ORIGIN = `${origin}, ${secondOrigin}`;
    process.env.TRUST_PROXY = 'loopback';
    process.env.API_RATE_LIMIT_PER_MINUTE = '8';
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.JWT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });

    const app = await createApp({ logger: false });
    closeApp = () => app.close();
    const db = app.get(Database).client;
    const keys = app.get(AuthKeys);
    const publisher = app.get(EventPublisher);
    const publish = publisher.publish.bind(publisher);
    const audits: EventEnvelope<AuditRecorded>[] = [];
    publisher.publish = async (input) => {
      const event = await publish(input);
      if (event.type === 'AuditRecorded') audits.push(event as EventEnvelope<AuditRecorded>);
      return event;
    };
    await migrate(db, { migrationsFolder: 'migrations' });

    const organizationId = randomUUID();
    const userId = randomUUID();
    const email = `member-${suffix}@example.test`;
    const password = randomBytes(24).toString('base64url');
    await db.insert(organizations).values({
      id: organizationId,
      name: 'Tenant for membership checks',
      type: 'business',
      maintenanceMode: 'self',
    });
    await db.insert(users).values({
      id: userId,
      organizationId,
      email,
      passwordHash: await hashPassword(password),
      fullName: 'Client administrator',
      status: 'active',
      role: 'client_admin',
    });
    await app.listen(0, '127.0.0.1');
    const base = `${await app.getUrl()}/api/v1`;
    let sequence = 0;
    const ip = (number: number) =>
      `2001:db8:${suffix.slice(0, 4)}:${suffix.slice(4)}::${number.toString(16)}`;

    function request(
      path: string,
      options: {
        body?: object;
        token?: string;
        origin?: string;
        cookie?: string;
        ip?: string;
        trace?: string;
      } = {},
    ) {
      sequence += 1;
      const headers = new Headers({
        'x-forwarded-for': options.ip ?? ip(sequence),
        'x-correlation-id': options.trace ?? correlation,
      });
      if (options.body) headers.set('content-type', 'application/json');
      if (options.token) headers.set('authorization', `Bearer ${options.token}`);
      if (options.origin) headers.set('origin', options.origin);
      if (options.cookie) headers.set('cookie', options.cookie);
      return fetch(base + path, {
        method: options.body ? 'POST' : 'GET',
        headers,
        body: options.body && JSON.stringify(options.body),
      });
    }

    async function error(response: Response, status: number, code: string) {
      assert.equal(response.status, status);
      assert.equal(((await response.json()) as { code: string }).code, code);
    }

    const mobile = { email, password, client: 'mobile' };
    await error(
      await request('/auth/login', { body: { ...mobile, client: 'web' } }),
      403,
      'AUTH_INVALID_ORIGIN',
    );
    const accepted = await request('/auth/login', {
      origin: secondOrigin,
      body: { ...mobile, client: 'web' },
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.headers.get('access-control-allow-origin'), secondOrigin);
    const setCookie = accepted.headers.get('set-cookie');
    assert.ok(setCookie);
    assert.match(setCookie, /^__Secure-refresh-token=[\w-]+;/);
    assert.match(setCookie, /; Path=\/api\/v1\/auth;.*HttpOnly; Secure; SameSite=None/);
    assert.doesNotMatch(setCookie, /; Domain=/i);
    assert.equal(((await accepted.json()) as Partial<Tokens>).refreshToken, undefined);
    await error(
      await request('/auth/refresh', {
        cookie: setCookie.split(';')[0],
        body: { client: 'web' },
      }),
      403,
      'AUTH_INVALID_ORIGIN',
    );
    const rejected = await request('/cities', { origin: 'https://outside.example.test' });
    assert.equal(rejected.headers.get('access-control-allow-origin'), null);
    await error(rejected, 403, 'AUTH_INVALID_ORIGIN');

    const session = (await (await request('/auth/login', { body: mobile })).json()) as Tokens;
    assert.ok(session.refreshToken);
    const refresh = () =>
      request('/auth/refresh', { body: { refreshToken: session.refreshToken } });
    const rotated = await refresh();
    assert.equal(rotated.status, 200);
    const replacement = (await rotated.json()) as Tokens;
    await error(await refresh(), 401, 'AUTH_INVALID_REFRESH_TOKEN');
    await error(
      await request('/auth/refresh', { body: { refreshToken: replacement.refreshToken } }),
      401,
      'AUTH_INVALID_REFRESH_TOKEN',
    );
    assert.deepEqual(
      await db
        .select()
        .from(refreshTokens)
        .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt))),
      [],
    );

    const current = (await (await request('/auth/login', { body: mobile })).json()) as Tokens;
    const profile = () => request('/users/me', { token: current.accessToken });
    assert.equal((await profile()).status, 200);
    await db.update(users).set({ role: 'client_user' }).where(eq(users.id, userId));
    await error(await profile(), 401, 'AUTH_MEMBERSHIP_CHANGED');
    await db
      .update(users)
      .set({ role: 'client_admin', status: 'deactivated' })
      .where(eq(users.id, userId));
    await error(await profile(), 403, 'AUTH_USER_INACTIVE');
    await error(
      await request('/auth/refresh', { body: { refreshToken: current.refreshToken } }),
      403,
      'AUTH_USER_INACTIVE',
    );
    await db.update(users).set({ status: 'active' }).where(eq(users.id, userId));
    await db
      .update(organizations)
      .set({ status: 'suspended' })
      .where(eq(organizations.id, organizationId));
    await error(
      await request('/invoices', { token: current.accessToken }),
      403,
      'AUTH_ORGANIZATION_SUSPENDED',
    );
    await error(
      await request('/auth/refresh', { body: { refreshToken: current.refreshToken } }),
      403,
      'AUTH_ORGANIZATION_SUSPENDED',
    );

    const contact = `applicant-${suffix}@example.test`;
    const submitted = await request('/registration-requests', {
      body: { email: contact, fullName: 'Applicant', organizationType: 'private' },
    });
    assert.equal(submitted.status, 201);
    const { id } = (await submitted.json()) as { id: string };
    const [verification] = await db
      .update(emailVerifications)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(emailVerifications.registrationRequestId, id))
      .returning();
    const expired = await request(`/registration-requests/${id}/verify`, {
      body: { code: keys.verificationCode(verification.id) },
      trace: `${correlation}-expiry`,
    });
    await error(expired, 400, 'VERIFICATION_CODE_EXPIRED');
    const [stored] = await db
      .select()
      .from(emailVerifications)
      .where(eq(emailVerifications.id, verification.id));
    assert.equal(stored.usedAt, null);
    assert.equal(stored.attempts, 0);

    const ordinary = await Promise.all(
      Array.from({ length: 9 }, (_, index) =>
        request(index % 2 ? '/cities' : '/segments', { ip: ip(0x1000) }),
      ),
    );
    assert.deepEqual(
      ordinary.map(({ status }) => status).sort(),
      [200, 200, 200, 200, 200, 200, 200, 200, 429],
    );
    const limited = ordinary.find(({ status }) => status === 429)!;
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    await error(limited, 429, 'HTTP_RATE_LIMITED');
    const logins = await Promise.all(
      Array.from({ length: 6 }, () => request('/auth/login', { ip: ip(0x2000), body: {} })),
    );
    const loginLimit = logins.find(({ status }) => status === 429)!;
    await error(loginLimit, 429, 'AUTH_RATE_LIMITED');

    for (
      let attempt = 0;
      attempt < 40 && !audits.some(({ data }) => data.correlationId === `${correlation}-expiry`);
      attempt += 1
    ) {
      await setTimeout(100);
    }
    const traced = audits.filter(({ data }) => data.correlationId.startsWith(correlation));
    assert.ok(
      traced.some(
        ({ version, producer, data }) =>
          version === 1 &&
          producer === 'identity' &&
          data.action === 'registration.verify' &&
          data.outcome === 'failed',
      ),
    );
    assert.ok(
      traced.some(
        ({ data }) =>
          data.action === 'auth.refresh_reuse' &&
          data.outcome === 'denied' &&
          data.actor === userId &&
          data.clientId === organizationId,
      ),
    );
    assert.ok(
      traced.some(
        ({ data }) =>
          data.action === 'user.read_profile' &&
          data.outcome === 'succeeded' &&
          data.target.id === userId,
      ),
    );
    assert.ok(
      traced.some(
        ({ data }) =>
          data.action === 'billing.list_invoices' &&
          data.outcome === 'denied' &&
          data.clientId === organizationId,
      ),
    );
    for (const event of traced) {
      assert.match(event.eventId, /^[a-f0-9-]{36}$/);
      assert.ok(Number.isFinite(Date.parse(event.occurredAt)));
      assert.deepEqual(Object.keys(event.data).sort(), [
        'action',
        'actor',
        'changedFields',
        'clientId',
        'correlationId',
        'outcome',
        'target',
      ]);
      const wire = JSON.stringify(event);
      for (const privateValue of [
        email,
        contact,
        password,
        session.refreshToken,
        current.accessToken,
        stored.tokenHash,
      ]) {
        assert.equal(wire.includes(privateValue), false);
      }
    }
  },
);
