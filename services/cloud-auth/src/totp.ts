import {
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(encoded: string): Buffer {
  const cleaned = encoded.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error('invalid_base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(bytes = 20): string {
  return base32Encode(randomBytes(bytes));
}

export function generateTotp(
  secretBase32: string,
  nowMs: number,
  periodSeconds = 30,
  digits = 6
): string {
  const secret = base32Decode(secretBase32);
  const counter = Math.floor(nowMs / 1000 / periodSeconds);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret).update(buffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  const modulo = 10 ** digits;
  return String(binary % modulo).padStart(digits, '0');
}

export function verifyTotpStep(
  code: string,
  secretBase32: string,
  nowMs: number,
  options: {
    periodSeconds?: number;
    digits?: number;
    window?: number;
  } = {}
): number | null {
  const digits = options.digits ?? 6;
  if (!new RegExp(`^\\d{${digits}}$`).test(code)) return null;
  const periodSeconds = options.periodSeconds ?? 30;
  const window = Math.max(0, options.window ?? 1);
  const currentStep = Math.floor(nowMs / 1000 / periodSeconds);
  const expectedBuffer = Buffer.from(code, 'utf8');
  const offsets = [0];
  for (let distance = 1; distance <= window; distance += 1) {
    offsets.push(-distance, distance);
  }
  for (const offset of offsets) {
    const step = currentStep + offset;
    const candidate = generateTotp(
      secretBase32,
      step * periodSeconds * 1000,
      periodSeconds,
      digits
    );
    const candidateBuffer = Buffer.from(candidate, 'utf8');
    if (
      candidateBuffer.length === expectedBuffer.length &&
      timingSafeEqual(candidateBuffer, expectedBuffer)
    ) {
      return step;
    }
  }
  return null;
}

export function verifyTotp(
  code: string,
  secretBase32: string,
  nowMs: number,
  options: {
    periodSeconds?: number;
    digits?: number;
    window?: number;
  } = {}
): boolean {
  return verifyTotpStep(code, secretBase32, nowMs, options) !== null;
}
