/**
 * 增强版OAuth客户端
 * 集成OAuthDiscovery实现自动元数据发现
 * 参考CC源码的多环境配置模式
 */

import { createHash } from 'node:crypto';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('EnhancedOAuthClient');
import { OAuthDiscovery } from '../services/OAuthDiscovery.js';
import type { OAuthServerMetadata } from '../types/OAuthDiscoveryTypes';
import { TokenManager, type CachedToken } from '../services/TokenManager.js';
import {
  OAUTH_CLIENT_USER_AGENT,
  parseOAuthSuccessBody,
} from '../services/OAuthClient.js';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

function buildTokenForm(
  entries: Record<string, string | undefined>
): URLSearchParams {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    form.set(key, value);
  }
  return form;
}

function parseTokenData(
  data: Record<string, unknown>,
  fallbackRefreshToken = ''
): CachedToken {
  const accessToken =
    typeof data['access_token'] === 'string' ? data['access_token'] : '';
  if (!accessToken) {
    throw new AppError(
      'Token response missing access_token',
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'OAUTH_NO_ACCESS_TOKEN'
    );
  }
  const expiresIn =
    typeof data['expires_in'] === 'number' &&
    Number.isFinite(data['expires_in']) &&
    data['expires_in'] > 0
      ? data['expires_in']
      : 3600;
  const refreshToken =
    typeof data['refresh_token'] === 'string' && data['refresh_token']
      ? data['refresh_token']
      : fallbackRefreshToken;
  const scope = typeof data['scope'] === 'string' ? data['scope'] : '';
  return {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    scopes: scope.split(' ').filter(Boolean),
  };
}

/**
 * 增强版OAuth客户端配置
 */
export interface EnhancedOAuthConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes?: string[];
  metadata?: OAuthServerMetadata;
}

/**
 * 增强版OAuth客户端
 * 支持OAuth Discovery和Token管理
 */
export class EnhancedOAuthClient {
  private config: EnhancedOAuthConfig;
  private discovery: OAuthDiscovery;
  private tokenManager: TokenManager;
  private metadata: OAuthServerMetadata | null = null;
  private readonly cacheKey: string;

  constructor(config: EnhancedOAuthConfig) {
    this.config = {
      ...config,
      ...(config.scopes ? { scopes: [...config.scopes] } : {}),
      ...(config.metadata
        ? { metadata: structuredClone(config.metadata) }
        : {}),
    };
    this.discovery = new OAuthDiscovery();
    this.tokenManager = TokenManager.getInstance();
    this.cacheKey = `enhanced_${createHash('sha256')
      .update(JSON.stringify([config.issuer, config.clientId]))
      .digest('hex')
      .slice(0, 32)}`;
  }

  /**
   * 初始化OAuth客户端
   * 自动发现OAuth元数据
   */
  async initialize(): Promise<void> {
    if (this.config.metadata) {
      // 使用提供的元数据
      this.metadata = structuredClone(this.config.metadata);
      logger.info('Using provided OAuth metadata');
    } else {
      // 自动发现元数据
      this.metadata = await this.discovery.discoverMetadata(this.config.issuer);
      logger.info('OAuth metadata discovered automatically');
    }
  }

  /**
   * 获取授权URL
   * 使用Discovery的元数据构建授权URL
   */
  getAuthorizationUrl(params: {
    state: string;
    codeChallenge: string;
    scopes?: string[];
  }): string {
    if (!this.metadata) {
      throw new AppError(
        'OAuth client not initialized. Call initialize() first.',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const url = new URL(this.metadata.authorizationEndpoint);
    url.searchParams.append('response_type', 'code');
    url.searchParams.append('client_id', this.config.clientId);
    url.searchParams.append('redirect_uri', this.config.redirectUri);
    url.searchParams.append('state', params.state);
    url.searchParams.append('code_challenge', params.codeChallenge);
    url.searchParams.append('code_challenge_method', 'S256');

    const scopes = params.scopes || this.config.scopes || [];
    if (scopes.length > 0) {
      url.searchParams.append('scope', scopes.join(' '));
    }

    return url.toString();
  }

  /**
   * 交换授权码获取Token
   * 使用Discovery的元数据获取Token端点
   */
  async exchangeCodeForToken(params: {
    code: string;
    codeVerifier: string;
  }): Promise<CachedToken> {
    if (!this.metadata) {
      throw new AppError(
        'OAuth client not initialized. Call initialize() first.',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const form = buildTokenForm({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: this.config.redirectUri,
      client_id: this.config.clientId,
      code_verifier: params.codeVerifier,
      client_secret: this.config.clientSecret,
    });

    logger.info(
      `Exchanging authorization code for token at ${this.metadata.tokenEndpoint}`
    );

    try {
      const response = await fetch(this.metadata.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'User-Agent': OAUTH_CLIENT_USER_AGENT,
        },
        body: form.toString(),
        signal: AbortSignal.timeout(15000),
      });

      if (!response.ok) {
        throw new AppError(
          `Token exchange failed: ${response.status} ${response.statusText}`,
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          '1000'
        );
      }

      const rawBody = await response.text();
      const contentType = response.headers.get('content-type') ?? undefined;
      const data = parseOAuthSuccessBody(
        rawBody,
        contentType,
        this.metadata.tokenEndpoint
      );
      const token = parseTokenData(data);

      logger.info('Token exchange successful');
      return token;
    } catch (error) {
      const e = error instanceof Error ? error : new Error(String(error));
      logger.error('Token exchange failed:', e);
      throw error;
    }
  }

  /**
   * 刷新Token
   * 使用TokenManager的刷新机制
   */
  async refreshToken(refreshToken: string): Promise<CachedToken> {
    if (!this.metadata) {
      throw new AppError(
        'OAuth client not initialized. Call initialize() first.',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const form = buildTokenForm({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });

    logger.info(`Refreshing token at ${this.metadata.tokenEndpoint}`);

    try {
      const response = await fetch(this.metadata.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'User-Agent': OAUTH_CLIENT_USER_AGENT,
        },
        body: form.toString(),
        signal: AbortSignal.timeout(15000),
      });

      if (!response.ok) {
        throw new AppError(
          `Token refresh failed: ${response.status} ${response.statusText}`,
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          '1000'
        );
      }

      const rawBody = await response.text();
      const contentType = response.headers.get('content-type') ?? undefined;
      const data = parseOAuthSuccessBody(
        rawBody,
        contentType,
        this.metadata.tokenEndpoint
      );
      const token = parseTokenData(data, refreshToken);
      // #2073：刷新响应缺 scope 时保留原缓存 scopes，不得用空数组覆盖授权范围
      if (!token.scopes || token.scopes.length === 0) {
        const cached = this.tokenManager.getCachedToken(this.cacheKey);
        if (cached?.scopes && cached.scopes.length > 0) {
          token.scopes = [...cached.scopes];
        }
      }

      logger.info('Token refresh successful');
      return token;
    } catch (error) {
      const e = error instanceof Error ? error : new Error(String(error));
      logger.error('Token refresh failed:', e);
      throw error;
    }
  }

  /**
   * 获取Token（自动处理缓存和刷新）
   */
  async getToken(): Promise<string> {
    return this.tokenManager.getToken(this.cacheKey, async (refreshToken) => {
      return this.refreshToken(refreshToken);
    });
  }

  /**
   * 缓存Token
   */
  async cacheToken(token: CachedToken): Promise<void> {
    await this.tokenManager.cacheToken(this.cacheKey, token);
  }

  /**
   * 获取OAuth元数据
   */
  getMetadata(): OAuthServerMetadata | null {
    return this.metadata ? structuredClone(this.metadata) : null;
  }

  /**
   * 获取Token管理器状态
   */
  getTokenManagerStatus() {
    return this.tokenManager.getStatus();
  }

  /**
   * 清除缓存
   */
  async clearCache(): Promise<void> {
    await this.tokenManager.revokeToken(this.cacheKey);
    await this.discovery.clearAllCache();
    logger.info('OAuth client cache cleared');
  }
}

/**
 * 创建增强版OAuth客户端实例
 */
export function createEnhancedOAuthClient(
  config: EnhancedOAuthConfig
): EnhancedOAuthClient {
  return new EnhancedOAuthClient(config);
}
