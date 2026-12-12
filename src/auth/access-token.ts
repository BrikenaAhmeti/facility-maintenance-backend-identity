import { Injectable } from '@nestjs/common';
import { SignJWT } from 'jose';
import type { maintenanceMode, users } from '../database/identity-schema';
import { AuthKeys } from './auth-keys';

type Account = Pick<
  typeof users.$inferSelect,
  'id' | 'organizationId' | 'role' | 'unitIds' | 'language'
>;

@Injectable()
export class AccessTokenSigner {
  constructor(private readonly keys: AuthKeys) {}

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
      .sign(this.keys.signingKey);
  }
}
