import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as verifyBytes,
  type KeyObject,
} from 'node:crypto';
import { base64UrlDecode, base64UrlEncode } from './crypto';
import { cborMapGet, decodeCbor, type CborValue } from './cbor';

export interface ParsedAttestation {
  fmt: string;
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credentialId: Buffer;
  publicKeyJwk: Record<string, unknown>;
  algorithm: number;
  publicKey: KeyObject;
}

export interface ParsedAuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
}

export interface ParsedClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: boolean;
}

export function sha256Buffer(input: Buffer | string): Buffer {
  return createHash('sha256').update(input).digest();
}

export function decodeBase64UrlField(value: string): Buffer {
  try {
    return base64UrlDecode(value);
  } catch {
    throw new Error('invalid_base64url');
  }
}

export function parseClientData(
  clientDataJson: Buffer,
  expected: {
    type: string;
    challenge?: string;
    origin: string;
  }
): ParsedClientData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(clientDataJson.toString('utf8'));
  } catch {
    throw new Error('invalid_client_data_json');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('invalid_client_data_json');
  }
  const data = parsed as Record<string, unknown>;
  if (
    data.type !== expected.type ||
    (expected.challenge !== undefined &&
      data.challenge !== expected.challenge) ||
    data.origin !== expected.origin
  ) {
    throw new Error('client_data_mismatch');
  }
  return {
    type: typeof data.type === 'string' ? data.type : '',
    challenge: typeof data.challenge === 'string' ? data.challenge : '',
    origin: typeof data.origin === 'string' ? data.origin : '',
    ...(typeof data.crossOrigin === 'boolean'
      ? { crossOrigin: data.crossOrigin }
      : {}),
  };
}

function mapFromCbor(value: CborValue): Map<CborValue, CborValue> {
  if (!(value instanceof Map)) throw new Error('invalid_cose_key');
  return value;
}

function cosePublicKey(
  cose: CborValue
): { publicJwk: Record<string, unknown>; algorithm: number; publicKey: KeyObject } {
  const map = mapFromCbor(cose);
  const kty = cborMapGet(map, 1);
  const alg = cborMapGet(map, 3);
  if (typeof alg !== 'number') throw new Error('unsupported_cose_algorithm');
  if (kty === 2) {
    if (alg !== -7) throw new Error('unsupported_cose_algorithm');
    const crv = cborMapGet(map, -1);
    const x = cborMapGet(map, -2);
    const y = cborMapGet(map, -3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) {
      throw new Error('invalid_cose_key');
    }
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: base64UrlEncode(x),
      y: base64UrlEncode(y),
    };
    const publicKey = createPublicKey({ key: jwk as never, format: 'jwk' });
    return {
      publicJwk: publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
      algorithm: alg,
      publicKey,
    };
  }
  if (kty === 3) {
    if (alg !== -257) throw new Error('unsupported_cose_algorithm');
    const n = cborMapGet(map, -1);
    const e = cborMapGet(map, -2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) {
      throw new Error('invalid_cose_key');
    }
    const jwk = {
      kty: 'RSA',
      n: base64UrlEncode(n),
      e: base64UrlEncode(e),
    };
    const publicKey = createPublicKey({ key: jwk as never, format: 'jwk' });
    return {
      publicJwk: publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
      algorithm: alg,
      publicKey,
    };
  }
  throw new Error('unsupported_cose_key_type');
}

export function parseAttestationObject(
  attestationObject: Buffer
): ParsedAttestation {
  const decoded = decodeCbor(attestationObject);
  const map = mapFromCbor(decoded);
  const fmtValue = cborMapGet(map, 'fmt');
  const authData = cborMapGet(map, 'authData');
  const attStmt = cborMapGet(map, 'attStmt');
  const fmt = typeof fmtValue === 'string' ? fmtValue : '';
  if (!fmt || !Buffer.isBuffer(authData) || authData.length < 55) {
    throw new Error('invalid_attestation_object');
  }
  if (fmt !== 'none') {
    throw new Error('unsupported_attestation_format');
  }
  if (!(attStmt instanceof Map) || attStmt.size > 0) {
    throw new Error('invalid_attestation_statement');
  }
  const rpIdHash = Buffer.from(authData.subarray(0, 32));
  const flags = authData[32];
  const signCount = authData.readUInt32BE(33);
  if ((flags & 0x40) === 0) {
    throw new Error('missing_attested_credential');
  }
  const credentialIdLength = authData.readUInt16BE(53);
  const credentialStart = 55;
  const credentialEnd = credentialStart + credentialIdLength;
  if (credentialEnd > authData.length) {
    throw new Error('invalid_attestation_object');
  }
  const credentialId = Buffer.from(authData.subarray(credentialStart, credentialEnd));
  const coseBytes = authData.subarray(credentialEnd);
  if (coseBytes.length === 0) throw new Error('missing_credential_public_key');
  const key = cosePublicKey(decodeCbor(coseBytes));
  return {
    fmt,
    rpIdHash,
    flags,
    signCount,
    credentialId,
    publicKeyJwk: key.publicJwk,
    algorithm: key.algorithm,
    publicKey: key.publicKey,
  };
}

export function parseAuthenticatorData(
  bytes: Buffer
): ParsedAuthenticatorData {
  if (bytes.length < 37) throw new Error('invalid_authenticator_data');
  return {
    rpIdHash: Buffer.from(bytes.subarray(0, 32)),
    flags: bytes[32],
    signCount: bytes.readUInt32BE(33),
  };
}

export function verifyRpIdHash(
  rpIdHash: Buffer,
  expectedRpId: string
): boolean {
  const expected = sha256Buffer(expectedRpId);
  return (
    rpIdHash.length === expected.length &&
    timingSafeEqual(rpIdHash, expected)
  );
}

export function verifyAssertionSignature(
  publicJwk: Record<string, unknown>,
  authenticatorData: Buffer,
  clientDataJson: Buffer,
  signature: Buffer
): boolean {
  const publicKey = createPublicKey({
    key: publicJwk as never,
    format: 'jwk',
  });
  const signed = Buffer.concat([
    authenticatorData,
    sha256Buffer(clientDataJson),
  ]);
  try {
    return verifyBytes('sha256', signed, publicKey, signature);
  } catch {
    return false;
  }
}
