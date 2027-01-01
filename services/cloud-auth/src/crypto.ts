import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function base64UrlEncode(input: string | Buffer | Uint8Array): string {
  const buffer =
    typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function base64UrlDecode(input: string): Buffer {
  if (!input || !BASE64URL_RE.test(input)) {
    throw new Error('invalid base64url');
  }
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function sha256Base64Url(input: string | Buffer | Uint8Array): string {
  return base64UrlEncode(createHash('sha256').update(input).digest());
}

export function randomToken(bytes = 32): string {
  return base64UrlEncode(randomBytes(bytes));
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`;
}

export function generateUserCode(): string {
  let raw = '';
  for (let index = 0; index < 8; index += 1) {
    raw += USER_CODE_ALPHABET[randomInt(0, USER_CODE_ALPHABET.length)];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function pkceChallengeS256(verifier: string): string {
  return sha256Base64Url(verifier);
}

export function isValidPkceVerifier(verifier: string): boolean {
  return PKCE_VERIFIER_RE.test(verifier);
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!isValidPkceVerifier(verifier) || !challenge) return false;
  try {
    const actual = Buffer.from(pkceChallengeS256(verifier), 'utf8');
    const expected = Buffer.from(challenge, 'utf8');
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt$${base64UrlEncode(salt)}$${base64UrlEncode(derived)}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  try {
    const [scheme, saltEncoded, hashEncoded] = stored.split('$');
    if (scheme !== 'scrypt' || !saltEncoded || !hashEncoded) return false;
    const salt = base64UrlDecode(saltEncoded);
    const expected = base64UrlDecode(hashEncoded);
    const actual = scryptSync(password, salt, expected.length);
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function hashToken(token: string): string {
  return sha256Hex(token);
}
