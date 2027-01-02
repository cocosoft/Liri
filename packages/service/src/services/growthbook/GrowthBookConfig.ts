import { getRuntimeConfig } from '@openliri/infra/config';

export interface GrowthBookUserAttributes {
  id: string;
  sessionId: string;
  deviceId: string;
  platform: 'win32' | 'darwin' | 'linux';
  appVersion?: string;
  userType?: string;
  organizationId?: string;
  accountId?: string;
  email?: string;
  subscriptionType?: string;
  rateLimitTier?: string;
  firstTokenTime?: number;
  apiBaseUrlHost?: string;
}

export interface GrowthBookConfig {
  apiHost: string;
  clientKey: string;
  enabled: boolean;
  remoteEval: boolean;
  timeout: number;
  refreshInterval: number;
  enableDebugLogging: boolean;
}

export const DEFAULT_GROWTHBOOK_CONFIG: GrowthBookConfig = {
  apiHost:
    getRuntimeConfig<string>('growthbook.apiHost') || 'https://cdn.growthbook.io',
  clientKey: getRuntimeConfig<string>('growthbook.clientKey') || '',
  enabled: getRuntimeConfig<string>('growthbook.enabled') !== 'false',
  remoteEval: true,
  timeout: 5000,
  refreshInterval: 60_000,
  enableDebugLogging: getRuntimeConfig<string>('growthbook.debug') === 'true',
};

export function getApiBaseUrlHost(): string | undefined {
  const baseUrl = getRuntimeConfig<string>('api.baseUrl');
  if (!baseUrl) return undefined;
  try {
    const host = new URL(baseUrl).host;
    return host || undefined;
  } catch {
    return undefined;
  }
}
