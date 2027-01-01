import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { base64UrlDecode, base64UrlEncode } from './crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

export function encryptSecret(plaintext: string, key: Buffer): string {
  if (key.length !== 32) throw new Error('invalid_encryption_key');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${base64UrlEncode(iv)}.${base64UrlEncode(tag)}.${base64UrlEncode(ciphertext)}`;
}

export function decryptSecret(encoded: string, key: Buffer): string {
  if (key.length !== 32) throw new Error('invalid_encryption_key');
  const parts = encoded.split('.');
  if (parts.length !== 3) throw new Error('invalid_encrypted_secret');
  const [ivPart, tagPart, ciphertextPart] = parts;
  const iv = base64UrlDecode(ivPart);
  const tag = base64UrlDecode(tagPart);
  const ciphertext = base64UrlDecode(ciphertextPart);
  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new Error('invalid_encrypted_secret');
  }
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
}
