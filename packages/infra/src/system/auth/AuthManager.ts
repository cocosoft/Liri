//
/**
 * 认证管理器
 * 负责管理各种认证方式（API Key、OAuth、AWS、GCP等）
 */

import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getRuntimeConfig } from '@openliri/infra/config';
import {
  oauthService,
  TokenManager,
  type CachedToken,
} from '@openliri/infra/oauth';
import type { OAuthTokenData } from '@openliri/infra/oauth';
import type {
  OAuthTokens as OAuthTokensType,
  OAuthServiceOptions,
} from './oauth-types.js';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('system:auth:AuthManager');

export type OAuthTokens = OAuthTokenData;

export interface CloudCredentials {
  accessKey: string;
  secretKey: string;
  sessionToken?: string;
  expiration?: number;
}

export type CloudProvider = 'aws' | 'gcp' | 'azure';

export interface AuthConfig {
  type: 'api_key' | 'oauth' | 'aws' | 'gcp' | 'azure';
  apiKey?: string | null;
  oauth?: OAuthTokens | null;
  cloudCredentials?: Map<CloudProvider, CloudCredentials>;
}

export interface AuthManager {
  getApiKey(): Promise<string>;
  refreshIfNeeded(): Promise<void>;
  setOAuthTokens(tokens: OAuthTokens): void;
  getOAuthTokens(): Promise<OAuthTokens | null>;
  getCloudCredentials(
    provider: CloudProvider
  ): Promise<CloudCredentials | null>;
  isAuthenticated(): boolean;
  clearAuth(): void;
}

function cloneOAuthTokens(tokens: OAuthTokens): OAuthTokens {
  return {
    ...tokens,
    ...(tokens.scopes ? { scopes: [...tokens.scopes] } : {}),
  };
}

function cloneCloudCredentials(
  credentials: CloudCredentials
): CloudCredentials {
  return { ...credentials };
}

export class DefaultAuthManager implements AuthManager {
  private apiKey: string | null = null;
  private oauthTokens: OAuthTokens | null = null;
  private cloudCredentials: Map<CloudProvider, CloudCredentials> = new Map();
  private authConfig: AuthConfig;
  private refreshTimer: NodeJS.Timeout | null = null;
  private isRefreshing: boolean = false;
  private refreshRetryCount: number = 0;
  private readonly MAX_REFRESH_RETRIES = 3;
  private tokenManager: TokenManager;

  constructor(config?: Partial<AuthConfig>) {
    this.authConfig = {
      type: config?.type || 'api_key',
      apiKey: config?.apiKey || null,
      oauth: config?.oauth || null,
    };

    this.tokenManager = TokenManager.getInstance();

    if (config?.oauth) {
      this.oauthTokens = config.oauth;
      this.scheduleTokenRefresh();
    }

    if (config?.cloudCredentials) {
      this.cloudCredentials = config.cloudCredentials;
    }
  }

  async startOAuthFlow(
    authURLHandler: (urls: {
      automaticUrl: string;
      manualUrl: string;
    }) => Promise<void>,
    _options: OAuthServiceOptions = {}
  ): Promise<OAuthTokensType> {
    // 使用统一的OAuth服务
    const tokens = await oauthService.authorize('default', {
      code: '', // 实际使用时需要提供授权码
      codeVerifier: '',
    });

    this.oauthTokens = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      tokenType: 'Bearer',
    };
    this.authConfig.type = 'oauth';
    this.authConfig.oauth = this.oauthTokens;

    this.scheduleTokenRefresh();

    return tokens;
  }

  async getApiKey(): Promise<string> {
    if (this.apiKey) {
      return this.apiKey;
    }

    this.apiKey = this.loadApiKeyFromEnv();
    return this.apiKey;
  }

  private loadApiKeyFromEnv(): string {
    return (
      getRuntimeConfig<string>('auth.aiApiKey') ||
      getRuntimeConfig<string>('ai.deepseek.apiKey') ||
      getRuntimeConfig<string>('ai.openai.apiKey') ||
      ''
    );
  }

  async refreshIfNeeded(): Promise<void> {
    if (!this.oauthTokens) {
      return;
    }

    const now = Date.now();
    const bufferMs = 5 * 60 * 1000;

    if (this.oauthTokens.expiresAt - now < bufferMs) {
      await this.refreshOAuthTokens();
    }
  }

  private async refreshOAuthTokens(): Promise<void> {
    if (this.isRefreshing) {
      logger.debug('Token refresh already in progress, skipping');
      return;
    }

    if (!this.oauthTokens?.refreshToken) {
      throw new AppError(
        'No refresh token available',
        ErrorCategory.PERMISSION,
        ErrorSeverity.HIGH
      );
    }

    this.isRefreshing = true;
    this.refreshRetryCount++;

    try {
      // #2001：与 setOAuthTokens/clearAuth 的 TokenManager key 对齐为 default
      const newTokens = await oauthService.refreshToken('default');

      this.oauthTokens = {
        accessToken: newTokens.accessToken,
        refreshToken: newTokens.refreshToken,
        expiresAt: newTokens.expiresAt,
        tokenType: 'Bearer',
      };

      this.authConfig.oauth = this.oauthTokens;
      this.refreshRetryCount = 0;

      logger.info('OAuth tokens refreshed successfully');

      this.scheduleTokenRefresh();
    } catch (error) {
      logger.error(
        `OAuth token refresh failed (attempt ${this.refreshRetryCount}/${this.MAX_REFRESH_RETRIES}):`,
        error
      );

      if (this.refreshRetryCount >= this.MAX_REFRESH_RETRIES) {
        logger.error('Max refresh retries reached, clearing tokens');
        this.oauthTokens = null;
        this.authConfig.oauth = null;
        this.clearRefreshTimer();
        this.tokenManager.clearToken('default');
        void this.tokenManager.revokeToken('default').catch((err) => {
          logger.warn(
            `Failed to delete persisted OAuth token after refresh retries: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        });
        throw new AppError(
          'Token refresh failed after maximum retries',
          ErrorCategory.PERMISSION,
          ErrorSeverity.CRITICAL
        );
      }

      const delay = Math.min(1000 * Math.pow(2, this.refreshRetryCount), 30000);
      logger.info(`Retrying token refresh in ${delay}ms`);

      setTimeout(() => {
        this.refreshOAuthTokens().catch((err) => {
          logger.error('Retry token refresh failed:', err);
        });
      }, delay);
    } finally {
      this.isRefreshing = false;
    }
  }

  private scheduleTokenRefresh(): void {
    this.clearRefreshTimer();

    if (!this.oauthTokens) {
      return;
    }

    const now = Date.now();
    const expiresIn = this.oauthTokens.expiresAt - now;
    const refreshBefore = 5 * 60 * 1000;

    if (expiresIn > refreshBefore) {
      const refreshIn = expiresIn - refreshBefore;
      logger.debug(`Scheduling token refresh in ${refreshIn}ms`);

      this.refreshTimer = setTimeout(() => {
        this.refreshOAuthTokens().catch((err) => {
          logger.error('Scheduled token refresh failed:', err);
        });
      }, refreshIn);

      this.refreshTimer.unref();
    }
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  async getOAuthTokens(): Promise<OAuthTokens | null> {
    return this.oauthTokens ? cloneOAuthTokens(this.oauthTokens) : null;
  }

  async getCloudCredentials(
    provider: CloudProvider
  ): Promise<CloudCredentials | null> {
    const cached = this.cloudCredentials.get(provider);
    if (cached) {
      return cloneCloudCredentials(cached);
    }

    const credentials = await this.loadCloudCredentialsFromEnv(provider);
    if (credentials) {
      const stored = cloneCloudCredentials(credentials);
      this.cloudCredentials.set(provider, stored);
      return cloneCloudCredentials(stored);
    }

    return null;
  }

  private async loadCloudCredentialsFromEnv(
    provider: CloudProvider
  ): Promise<CloudCredentials | null> {
    switch (provider) {
      case 'aws':
        return {
          accessKey: getRuntimeConfig<string>('ai.bedrock.accessKeyId') || '',
          secretKey: getRuntimeConfig<string>('ai.bedrock.secretAccessKey') || '',
          sessionToken: getRuntimeConfig<string>('ai.bedrock.sessionToken'),
        };
      case 'gcp':
        return {
          accessKey: getRuntimeConfig<string>('auth.gcp.accessKey') || '',
          secretKey: getRuntimeConfig<string>('auth.gcp.secretKey') || '',
        };
      case 'azure':
        return {
          accessKey: getRuntimeConfig<string>('auth.azure.accessKey') || '',
          secretKey: getRuntimeConfig<string>('auth.azure.secretKey') || '',
        };
      default:
        return null;
    }
  }

  isAuthenticated(): boolean {
    if (this.apiKey) {
      return true;
    }

    if (this.oauthTokens && this.oauthTokens.expiresAt > Date.now()) {
      return true;
    }

    return false;
  }

  clearAuth(): void {
    this.clearRefreshTimer();
    this.apiKey = null;
    this.oauthTokens = null;
    this.cloudCredentials.clear();
    this.refreshRetryCount = 0;
    this.tokenManager.clearToken('default');
    void this.tokenManager.revokeToken('default').catch((err) => {
      logger.warn(
        `Failed to delete persisted OAuth token during clearAuth: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    });
  }

  setApiKey(apiKey: string): void {
    this.apiKey = apiKey;
    this.authConfig.type = 'api_key';
    this.authConfig.apiKey = apiKey;
  }

  setOAuthTokens(tokens: OAuthTokens): void {
    const stored = cloneOAuthTokens(tokens);
    this.oauthTokens = stored;
    this.authConfig.type = 'oauth';
    this.authConfig.oauth = stored;

    // 使用TokenManager缓存Token
    const cachedToken: CachedToken = {
      accessToken: stored.accessToken,
      refreshToken: stored.refreshToken,
      expiresAt: stored.expiresAt,
      scopes: stored.scopes ? [...stored.scopes] : [],
    };
    this.tokenManager.cacheToken('default', cachedToken).catch((err) => {
      logger.error('Failed to cache OAuth tokens:', err);
    });

    this.scheduleTokenRefresh();
  }

  setCloudCredentials(
    provider: CloudProvider,
    credentials: CloudCredentials
  ): void {
    this.cloudCredentials.set(provider, cloneCloudCredentials(credentials));
    this.authConfig.cloudCredentials = this.cloudCredentials;
  }

  getAuthConfig(): AuthConfig {
    const oauth = this.authConfig.oauth
      ? cloneOAuthTokens(this.authConfig.oauth)
      : this.authConfig.oauth;
    const cloudCredentials = this.authConfig.cloudCredentials
      ? new Map<CloudProvider, CloudCredentials>(
          Array.from(this.authConfig.cloudCredentials.entries()).map(
            ([provider, credentials]) =>
              [provider, cloneCloudCredentials(credentials)] as [
                CloudProvider,
                CloudCredentials,
              ]
          )
        )
      : this.authConfig.cloudCredentials;
    return {
      ...this.authConfig,
      ...(oauth !== undefined ? { oauth } : {}),
      ...(cloudCredentials !== undefined ? { cloudCredentials } : {}),
    };
  }

  getRefreshStatus(): {
    isRefreshing: boolean;
    retryCount: number;
    maxRetries: number;
    hasTimer: boolean;
  } {
    return {
      isRefreshing: this.isRefreshing,
      retryCount: this.refreshRetryCount,
      maxRetries: this.MAX_REFRESH_RETRIES,
      hasTimer: this.refreshTimer !== null,
    };
  }
}

let globalAuthManager: AuthManager | null = null;

export function getAuthManager(): AuthManager {
  if (!globalAuthManager) {
    globalAuthManager = new DefaultAuthManager();
  }
  return globalAuthManager;
}

export function setAuthManager(manager: AuthManager): void {
  globalAuthManager = manager;
}

export function createAuthManager(config?: Partial<AuthConfig>): AuthManager {
  return new DefaultAuthManager(config);
}
