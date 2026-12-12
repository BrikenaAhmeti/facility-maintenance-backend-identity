import { Injectable } from '@nestjs/common';
import { SignJWT } from 'jose';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import type { maintenanceMode, users } from '../database/identity-schema';
import { SharedConfig } from '../shared/shared-config';

type Account = Pick<
  typeof users.$inferSelect,
  'id' | 'organizationId' | 'role' | 'unitIds' | 'language'
>;

function readSigningKey(config: SharedConfig) {
  const pem = process.env.JWT_PRIVATE_KEY?.trim().replace(/\\n/g, '\n');
  if (!pem) throw new Error('JWT_PRIVATE_KEY is required');

  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error('JWT_PRIVATE_KEY must be a PEM-encoded RSA private key');
  }
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error('JWT_PRIVATE_KEY must be an RSA private key of at least 2048 bits');
  }
  if (!createPublicKey(key).equals(config.jwtPublicKey)) {
    throw new Error('JWT_PRIVATE_KEY and JWT_PUBLIC_KEY must be a matching pair');
  }
  return key;
}

@Injectable()
export class AccessTokenSigner {
  private readonly key;

  constructor(config: SharedConfig) {
    this.key = readSigningKey(config);
  }

  sign(account: Account, mode: (typeof maintenanceMode.enumValues)[number] | null) {
    const issuedAt = Math.floor(Date.now() / 1_000);
    return new SignJWT({
      orgId: account.organizationId,
      role: account.role,
      roles: [account.role],
      mode,
      unitIds: account.unitIds,
      language: account.language,
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setSubject(account.id)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + 15 * 60)
      .sign(this.key);
  }
}
