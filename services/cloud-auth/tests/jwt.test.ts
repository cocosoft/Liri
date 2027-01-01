import { describe, expect, it } from 'bun:test';
import {
  base64UrlEncode,
  hashPassword,
  pkceChallengeS256,
  verifyPassword,
  verifyPkce,
} from '../src/crypto';
import { HttpError } from '../src/errors';
import { JwtKeyRing, type JwtClaims } from '../src/jwt';

function expectHttpError(fn: () => unknown, status: number, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const httpError = error as HttpError;
    expect(httpError.status).toBe(status);
    expect(httpError.code).toBe(code);
    return;
  }
  throw new Error('expected HttpError');
}

function claims(nowSeconds: number): JwtClaims {
  return {
    iss: 'https://auth.test',
    sub: 'user_1',
    aud: 'openliri-cloud-api',
    iat: nowSeconds,
    exp: nowSeconds + 600,
    jti: 'jti_1',
    scope: 'cloud.api',
    tid: 'tenant_1',
    sid: 'session_1',
  };
}

describe('crypto utilities', () => {
  it('computes RFC 7636 S256 challenge and verifies PKCE', () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const challenge =
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
    expect(pkceChallengeS256(verifier)).toBe(challenge);
    expect(verifyPkce(verifier, challenge)).toBe(true);
    expect(verifyPkce(`${verifier}x`, challenge)).toBe(false);
  });

  it('rejects invalid PKCE verifiers and plain/malformed challenges', () => {
    const verifier = 'a'.repeat(43);
    const challenge = pkceChallengeS256(verifier);
    expect(verifyPkce('short', challenge)).toBe(false);
    expect(verifyPkce('a'.repeat(42), challenge)).toBe(false);
    expect(verifyPkce(verifier, verifier)).toBe(false);
    expect(verifyPkce(`${verifier}`, `${challenge}=`)).toBe(false);
  });

  it('hashes passwords with a random salt and verifies only the same password', () => {
    const first = hashPassword('correct horse battery staple');
    const second = hashPassword('correct horse battery staple');
    expect(first).not.toBe(second);
    expect(first).not.toContain('correct horse');
    expect(verifyPassword('correct horse battery staple', first)).toBe(true);
    expect(verifyPassword('wrong password', first)).toBe(false);
  });
});

describe('JwtKeyRing', () => {
  const nowMs = 1_800_000_000_000;
  const nowSeconds = Math.floor(nowMs / 1000);
  const verifyOptions = {
    issuer: 'https://auth.test',
    audience: 'openliri-cloud-api',
    clockSkewSeconds: 60,
  };

  it('signs ES256 JWTs, exposes public JWKS without private key material, and verifies claims', () => {
    const ring = new JwtKeyRing({ now: () => nowMs });
    const token = ring.sign(claims(nowSeconds));
    const [header, payload] = token.split('.');
    const decodedHeader = JSON.parse(
      Buffer.from(header, 'base64url').toString('utf8')
    );
    expect(decodedHeader.alg).toBe('ES256');
    expect(decodedHeader.kid).toBe(ring.activeKid);

    const verified = ring.verify(token, verifyOptions);
    expect(verified.sub).toBe('user_1');
    expect(verified.aud).toBe('openliri-cloud-api');
    expect(verified.tid).toBe('tenant_1');
    expect(payload.length).toBeGreaterThan(0);

    const jwks = ring.jwks();
    expect(jwks.keys.length).toBeGreaterThan(0);
    const key = jwks.keys.find((item) => item.kid === ring.activeKid);
    expect(key).toBeDefined();
    expect(key?.kty).toBe('EC');
    expect(key?.crv).toBe('P-256');
    expect(key?.alg).toBe('ES256');
    expect(key?.use).toBe('sig');
    expect(key?.d).toBeUndefined();
  });

  it('rejects alg=none and unknown kids', () => {
    const ring = new JwtKeyRing({ now: () => nowMs });
    const header = base64UrlEncode(JSON.stringify({ alg: 'none', typ: 'JWT' }));
    const payload = base64UrlEncode(JSON.stringify(claims(nowSeconds)));
    const noneToken = `${header}.${payload}.`;
    expectHttpError(() => ring.verify(noneToken, verifyOptions), 401, 'UNAUTHENTICATED');

    const valid = ring.sign(claims(nowSeconds));
    const [validHeader, validPayload, validSig] = valid.split('.');
    const parsedHeader = JSON.parse(
      Buffer.from(validHeader, 'base64url').toString('utf8')
    );
    parsedHeader.kid = 'missing-kid';
    const unknownKid = `${base64UrlEncode(JSON.stringify(parsedHeader))}.${validPayload}.${validSig}`;
    expectHttpError(() => ring.verify(unknownKid, verifyOptions), 401, 'UNAUTHENTICATED');
  });

  it('rejects wrong issuer/audience, expired tokens and not-yet-valid tokens', () => {
    const ring = new JwtKeyRing({ now: () => nowMs });
    const token = ring.sign(claims(nowSeconds));
    expectHttpError(
      () => ring.verify(token, { ...verifyOptions, issuer: 'https://evil.test' }),
      401,
      'UNAUTHENTICATED'
    );
    expectHttpError(
      () => ring.verify(token, { ...verifyOptions, audience: 'other-api' }),
      401,
      'UNAUTHENTICATED'
    );

    const expired = ring.sign({ ...claims(nowSeconds), exp: nowSeconds - 120 });
    expectHttpError(() => ring.verify(expired, verifyOptions), 401, 'TOKEN_EXPIRED');

    const notYetValid = ring.sign({
      ...claims(nowSeconds),
      nbf: nowSeconds + 120,
    });
    expectHttpError(
      () => ring.verify(notYetValid, verifyOptions),
      401,
      'UNAUTHENTICATED'
    );
  });

  it('keeps old keys during rotation overlap and signs new tokens with the new kid', () => {
    const ring = new JwtKeyRing({ now: () => nowMs, maxKeys: 3 });
    const oldKid = ring.activeKid;
    const oldToken = ring.sign(claims(nowSeconds));
    const rotated = ring.rotate();
    expect(rotated.kid).not.toBe(oldKid);
    expect(ring.activeKid).toBe(rotated.kid);
    const oldPayload = ring.verify(oldToken, verifyOptions);
    expect(oldPayload.sub).toBe('user_1');

    const newToken = ring.sign(claims(nowSeconds));
    const header = JSON.parse(
      Buffer.from(newToken.split('.')[0], 'base64url').toString('utf8')
    );
    expect(header.kid).toBe(rotated.kid);
    expect(ring.jwks().keys.map((key) => key.kid)).toContain(oldKid);
    expect(ring.jwks().keys.map((key) => key.kid)).toContain(rotated.kid);
  });
});
