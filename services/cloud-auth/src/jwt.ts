import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signBytes,
  verify as verifyBytes,
  type KeyObject,
} from 'node:crypto';
import { base64UrlDecode, base64UrlEncode, sha256Base64Url } from './crypto';
import { HttpError } from './errors';

export interface JwtClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  iat: number;
  exp: number;
  nbf?: number;
  jti?: string;
  scope?: string;
  tid?: string;
  sid?: string;
  client_id?: string;
  nonce?: string;
  name?: string;
  email?: string;
  [key: string]: unknown;
}

export interface JwtHeader {
  alg: string;
  typ?: string;
  kid?: string;
}

export interface JwtVerifyOptions {
  issuer: string;
  audience: string;
  clockSkewSeconds: number;
}

export interface StoredJwtKey {
  kid: string;
  alg: 'ES256';
  privateJwk: Record<string, unknown>;
  createdAt: number;
}

export interface JwtKeyRingOptions {
  now?: () => number;
  maxKeys?: number;
  keyRetentionMs?: number;
  initialKeys?: StoredJwtKey[];
  onKeysChanged?: (keys: StoredJwtKey[]) => void;
}

export interface PublicSigningKey {
  kid: string;
  alg: 'ES256';
  jwk: Record<string, unknown>;
}

interface SigningKey {
  kid: string;
  alg: 'ES256';
  privateKey: KeyObject;
  publicKey: KeyObject;
  privateJwk: Record<string, unknown>;
  jwk: Record<string, unknown>;
  createdAt: number;
}

function parseJsonPart(value: string): unknown {
  try {
    return JSON.parse(base64UrlDecode(value).toString('utf8'));
  } catch {
    throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid token');
  }
}

export class JwtKeyRing {
  private readonly keys: SigningKey[] = [];
  private readonly now: () => number;
  private readonly maxKeys: number;
  private readonly keyRetentionMs: number;
  private readonly onKeysChanged?: (keys: StoredJwtKey[]) => void;

  constructor(options: JwtKeyRingOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxKeys = Math.max(2, options.maxKeys ?? 4);
    this.keyRetentionMs = options.keyRetentionMs ?? Number.POSITIVE_INFINITY;
    this.onKeysChanged = options.onKeysChanged;
    const initialKeys = options.initialKeys ?? [];
    for (const storedKey of initialKeys) {
      if (this.keys.length >= this.maxKeys) break;
      this.addStoredKey(storedKey);
    }
    if (this.keys.length > 0) {
      const now = this.now();
      const retained = this.keys.filter(
        (key, index) =>
          index === 0 || key.createdAt >= now - this.keyRetentionMs
      );
      this.keys.splice(0, this.keys.length, ...retained);
    } else {
      this.rotate();
    }
  }

  get activeKid(): string {
    const active = this.keys[0];
    if (!active) throw new Error('no_signing_key');
    return active.kid;
  }

  snapshotPrivateKeys(): StoredJwtKey[] {
    return this.keys.map((key) => ({
      kid: key.kid,
      alg: 'ES256',
      privateJwk: { ...key.privateJwk },
      createdAt: key.createdAt,
    }));
  }

  private addStoredKey(stored: StoredJwtKey): void {
    if (
      !stored ||
      stored.alg !== 'ES256' ||
      typeof stored.kid !== 'string' ||
      stored.kid.length === 0 ||
      !stored.privateJwk ||
      typeof stored.privateJwk !== 'object'
    ) {
      throw new Error('invalid_signing_key');
    }
    let privateKey: KeyObject;
    let publicKey: KeyObject;
    try {
      privateKey = createPrivateKey({
        key: stored.privateJwk as never,
        format: 'jwk',
      });
      publicKey = createPublicKey(privateKey);
    } catch {
      throw new Error('invalid_signing_key');
    }
    const exportedPublic = publicKey.export({ format: 'jwk' }) as Record<
      string,
      unknown
    >;
    const jwk: Record<string, unknown> = {
      ...exportedPublic,
      kid: stored.kid,
      alg: 'ES256',
      use: 'sig',
    };
    this.keys.push({
      kid: stored.kid,
      alg: 'ES256',
      privateKey,
      publicKey,
      privateJwk: { ...stored.privateJwk },
      jwk,
      createdAt:
        typeof stored.createdAt === 'number' ? stored.createdAt : this.now(),
    });
  }

  rotate(): PublicSigningKey {
    const { privateKey, publicKey } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    });
    const exportedPublic = publicKey.export({ format: 'jwk' }) as Record<
      string,
      unknown
    >;
    const exportedPrivate = privateKey.export({ format: 'jwk' }) as Record<
      string,
      unknown
    >;
    const thumbprintInput = JSON.stringify({
      crv: exportedPublic.crv,
      kty: exportedPublic.kty,
      x: exportedPublic.x,
      y: exportedPublic.y,
    });
    const kid = sha256Base64Url(thumbprintInput).slice(0, 16);
    const jwk: Record<string, unknown> = {
      ...exportedPublic,
      kid,
      alg: 'ES256',
      use: 'sig',
    };
    const now = this.now();
    const signingKey: SigningKey = {
      kid,
      alg: 'ES256',
      privateKey,
      publicKey,
      privateJwk: exportedPrivate,
      jwk,
      createdAt: now,
    };
    const nextKeys = [signingKey, ...this.keys]
      .filter(
        (key, index) =>
          index === 0 || key.createdAt >= now - this.keyRetentionMs
      )
      .slice(0, this.maxKeys);
    this.onKeysChanged?.(
      nextKeys.map((key) => ({
        kid: key.kid,
        alg: 'ES256' as const,
        privateJwk: { ...key.privateJwk },
        createdAt: key.createdAt,
      }))
    );
    this.keys.splice(0, this.keys.length, ...nextKeys);
    return { kid, alg: 'ES256', jwk: { ...jwk } };
  }

  sign(claims: JwtClaims): string {
    const active = this.keys[0];
    if (!active) throw new Error('no_signing_key');
    const header: JwtHeader = { alg: 'ES256', typ: 'JWT', kid: active.kid };
    const encodedHeader = base64UrlEncode(JSON.stringify(header));
    const encodedPayload = base64UrlEncode(JSON.stringify(claims));
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = signBytes('sha256', Buffer.from(signingInput), {
      key: active.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    return `${signingInput}.${base64UrlEncode(signature)}`;
  }

  verify(token: string, options: JwtVerifyOptions): JwtClaims {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid token');
    }
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    const header = parseJsonPart(encodedHeader) as Partial<JwtHeader> | null;
    if (!header || typeof header !== 'object' || header.alg !== 'ES256') {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Unsupported token algorithm');
    }
    if (typeof header.kid !== 'string' || header.kid.length === 0) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Missing token key id');
    }
    const signingKey = this.keys.find((key) => key.kid === header.kid);
    if (!signingKey) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Unknown token key id');
    }
    let signature: Buffer;
    try {
      signature = base64UrlDecode(encodedSignature);
    } catch {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid token signature');
    }
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const validSignature = verifyBytes(
      'sha256',
      Buffer.from(signingInput),
      { key: signingKey.publicKey, dsaEncoding: 'ieee-p1363' },
      signature
    );
    if (!validSignature) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid token signature');
    }

    const payload = parseJsonPart(encodedPayload) as Partial<JwtClaims> | null;
    if (!payload || typeof payload !== 'object') {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid token payload');
    }
    if (payload.iss !== options.issuer) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Token issuer mismatch');
    }
    const audienceOk =
      typeof payload.aud === 'string'
        ? payload.aud === options.audience
        : Array.isArray(payload.aud) && payload.aud.includes(options.audience);
    if (!audienceOk) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Token audience mismatch');
    }
    if (typeof payload.exp !== 'number' || typeof payload.iat !== 'number') {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Token missing time claims');
    }
    const nowSeconds = Math.floor(this.now() / 1000);
    const skew = Math.max(0, options.clockSkewSeconds);
    if (nowSeconds - skew >= payload.exp) {
      throw new HttpError(401, 'TOKEN_EXPIRED', 'Token expired');
    }
    if (typeof payload.nbf === 'number' && nowSeconds + skew < payload.nbf) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Token not active yet');
    }
    return payload as JwtClaims;
  }

  jwks(): { keys: Array<Record<string, unknown>> } {
    return { keys: this.keys.map((key) => ({ ...key.jwk })) };
  }
}
