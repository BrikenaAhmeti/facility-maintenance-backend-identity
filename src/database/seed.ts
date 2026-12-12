import { argon2, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { promisify } from 'node:util';
import { Database } from './database';
import { organizations, users } from './identity-schema';

const privateClientId = 'd3db4a5b-16ee-4a8f-a7d6-b15c4e061c60';
const buildingClientId = '3077fb27-1bbb-4e11-a873-e4423931b76d';
const businessClientId = 'be7cc861-7f1c-4c82-b943-92da1e73f7bb';

const seedOrganizations = [
  { id: privateClientId, name: 'Hoxha Household', type: 'private', maintenanceMode: 'managed' },
  {
    id: buildingClientId,
    name: 'Dardania Building Association',
    type: 'building',
    maintenanceMode: 'managed',
    buildingName: 'Dardania Residence',
    unitCount: 12,
  },
  {
    id: businessClientId,
    name: 'Lumi Offices',
    type: 'business',
    maintenanceMode: 'self',
    businessNumber: '810000101',
  },
] satisfies (typeof organizations.$inferInsert)[];

const seedUsers = [
  { email: 'admin@facility.test', fullName: 'Arta Kelmendi', role: 'platform_admin' },
  { email: 'dispatcher@facility.test', fullName: 'Blerim Gashi', role: 'dispatcher' },
  {
    email: 'electrician@facility.test',
    fullName: 'Driton Krasniqi',
    role: 'our_technician',
    skills: ['electrical'],
  },
  {
    email: 'plumber@facility.test',
    fullName: 'Ilir Berisha',
    role: 'our_technician',
    skills: ['plumbing', 'heating'],
  },
  {
    organizationId: privateClientId,
    email: 'admin@private.facility.test',
    fullName: 'Elira Hoxha',
    role: 'client_admin',
  },
  {
    organizationId: privateClientId,
    email: 'user@private.facility.test',
    fullName: 'Arben Hoxha',
    role: 'client_user',
  },
  {
    organizationId: buildingClientId,
    email: 'admin@building.facility.test',
    fullName: 'Mira Shala',
    role: 'client_admin',
  },
  {
    organizationId: buildingClientId,
    email: 'user@building.facility.test',
    fullName: 'Luan Rexhepi',
    role: 'client_user',
  },
  {
    organizationId: businessClientId,
    email: 'admin@business.facility.test',
    fullName: 'Ema Dervishi',
    role: 'client_admin',
  },
  {
    organizationId: businessClientId,
    email: 'user@business.facility.test',
    fullName: 'Nora Morina',
    role: 'client_user',
  },
  {
    organizationId: businessClientId,
    email: 'technician@business.facility.test',
    fullName: 'Besnik Haliti',
    role: 'client_technician',
  },
] satisfies Omit<typeof users.$inferInsert, 'passwordHash'>[];

const derivePasswordHash = promisify(argon2);

async function hashPassword(password: string) {
  const nonce = randomBytes(16);
  const memory = 19_456;
  const passes = 2;
  const parallelism = 1;
  const hash = await derivePasswordHash('argon2id', {
    message: Buffer.from(password),
    nonce,
    memory,
    passes,
    parallelism,
    tagLength: 32,
  });
  const salt = nonce.toString('base64').replace(/=+$/, '');
  const digest = hash.toString('base64').replace(/=+$/, '');
  return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${salt}$${digest}`;
}

async function seed() {
  if (existsSync('.env')) loadEnvFile();
  const password = process.env.SEED_PASSWORD;
  if (!password?.trim()) throw new Error('SEED_PASSWORD is required');

  const accounts: (typeof users.$inferInsert)[] = await Promise.all(
    seedUsers.map(async (account) => ({
      ...account,
      passwordHash: await hashPassword(password),
      status: 'active',
    })),
  );

  const database = new Database();
  try {
    await database.client.transaction(async (transaction) => {
      await transaction.insert(organizations).values(seedOrganizations).onConflictDoNothing();
      await transaction.insert(users).values(accounts).onConflictDoNothing();
    });
  } finally {
    await database.onModuleDestroy();
  }
}

if (require.main === module) void seed();
