/**
 * 受信设备管理
 * 负责受信设备Token的生成、存储和清理
 */

import { randomBytes } from 'crypto';
import { getRuntimeConfig } from '@openliri/infra/config';

const TRUSTED_DEVICE_TOKEN_KEY = 'LIRI_TRUSTED_DEVICE_TOKEN';

const tokenStorage = new Map<string, string>();

function getStoredToken(): string | undefined {
  return tokenStorage.get(TRUSTED_DEVICE_TOKEN_KEY);
}

function storeToken(token: string): void {
  tokenStorage.set(TRUSTED_DEVICE_TOKEN_KEY, token);
}

function clearStoredToken(): void {
  tokenStorage.delete(TRUSTED_DEVICE_TOKEN_KEY);
}

export function getTrustedDeviceToken(): string | undefined {
  return getRuntimeConfig<string>('auth.trustedDeviceToken') || getStoredToken();
}

export function clearTrustedDeviceToken(): void {
  clearStoredToken();
}

export function setTrustedDeviceToken(token: string): void {
  storeToken(token);
}

function generateDeviceToken(): string {
  return 'td_' + randomBytes(24).toString('hex');
}

export async function enrollTrustedDevice(): Promise<void> {
  if (getTrustedDeviceToken()) {
    return;
  }

  const token = generateDeviceToken();
  storeToken(token);
}
