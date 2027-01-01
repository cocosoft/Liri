import { createHash, randomBytes } from 'node:crypto';

export function base64UrlEncode(bytes: Buffer): string {
  return bytes
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function randomToken(bytes = 32): string {
  return base64UrlEncode(randomBytes(bytes));
}

export function createCodeVerifier(): string {
  return randomToken(32);
}

export function createCodeChallenge(verifier: string): string {
  return base64UrlEncode(
    createHash('sha256').update(verifier).digest()
  );
}
