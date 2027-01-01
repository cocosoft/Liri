import { base64UrlDecode, base64UrlEncode } from './crypto';
import { HttpError } from './errors';

export function encodeCursor(value: Record<string, unknown>): string {
  return base64UrlEncode(JSON.stringify(value));
}

export function decodeCursor(raw: string): Record<string, unknown> {
  if (!raw || raw.length > 1024) {
    throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
  }
  try {
    const parsed = JSON.parse(base64UrlDecode(raw).toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid_cursor');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
  }
}

export function parseLimit(
  url: URL,
  defaultLimit = 20,
  maxLimit = 100
): number {
  const raw = url.searchParams.get('limit');
  if (raw === null) return defaultLimit;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > maxLimit) {
    throw new HttpError(
      400,
      'VALIDATION_FAILED',
      `limit must be an integer between 1 and ${maxLimit}`
    );
  }
  return value;
}
