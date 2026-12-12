import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derivePasswordHash = promisify(argon2);
const parameters = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 };
const prefix = `$argon2id$v=19$m=${parameters.memory},t=${parameters.passes},p=${parameters.parallelism}$`;
const dummySalt = Buffer.alloc(16);
const dummyHash = Buffer.alloc(parameters.tagLength);

function derive(password: string, nonce: Buffer) {
  return derivePasswordHash('argon2id', { ...parameters, message: Buffer.from(password), nonce });
}

function base64(value: Buffer) {
  return value.toString('base64').replace(/=+$/, '');
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${prefix}${base64(salt)}$${base64(await derive(password, salt))}`;
}

export async function verifyPassword(password: string, encoded?: string | null) {
  const parts = encoded?.startsWith(prefix) ? encoded.slice(prefix.length).split('$') : [];
  const salt = Buffer.from(parts[0] ?? '', 'base64');
  const hash = Buffer.from(parts[1] ?? '', 'base64');
  const valid =
    parts.length === 2 &&
    salt.length === 16 &&
    hash.length === parameters.tagLength &&
    base64(salt) === parts[0] &&
    base64(hash) === parts[1];
  const derived = await derive(password, valid ? salt : dummySalt);
  return timingSafeEqual(derived, valid ? hash : dummyHash) && valid;
}
