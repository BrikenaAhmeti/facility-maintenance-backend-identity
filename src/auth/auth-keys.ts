import { Injectable } from '@nestjs/common';
import { createHmac, createPrivateKey, createPublicKey, hkdfSync } from 'node:crypto';
import { SharedConfig } from '../shared/shared-config';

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
export class AuthKeys {
  readonly signingKey;
  private readonly resetKey: Buffer;

  constructor(config: SharedConfig) {
    this.signingKey = readSigningKey(config);
    this.resetKey = Buffer.from(
      hkdfSync(
        'sha256',
        this.signingKey.export({ type: 'pkcs8', format: 'der' }),
        '',
        'identity password reset',
        32,
      ),
    );
  }

  resetCode(resetId: string) {
    const digest = createHmac('sha256', this.resetKey).update(`code:${resetId}`).digest();
    return (digest.readBigUInt64BE() % 1_000_000n).toString().padStart(6, '0');
  }

  hashResetCode(resetId: string, code: string) {
    return createHmac('sha256', this.resetKey).update(`hash:${resetId}:${code}`).digest('hex');
  }
}
