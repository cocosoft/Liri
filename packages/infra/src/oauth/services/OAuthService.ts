/**
 * OAuth统一服务
 * 作为OAuth模块的统一入口，协调所有OAuth操作
 *
 * 设计原则：
 * - 单一职责：仅负责OAuth操作的协调和路由
 * - 依赖注入：通过构造函数注入依赖
 * - 线程安全：支持多线程访问
 *
 * Token 管理已统一到 TokenManager（单轨），本服务通过 TokenManager.getInstance() 调用。
 */
import { TokenManager } from './TokenManager';
import { OAuthDiscovery } from './OAuthDiscovery';
import type {
  OAuthProvider,
  OAuthToken,
  OAuthTokenData,
  AuthorizeOptions,
} from '../types';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('oauth:services:OAuthService');

/** 请求 scopes 是否全部被令牌已授予 scopes 覆盖（空请求视为不限制） */
function hasRequiredScopes(
  granted: string[] | undefined,
  requested?: string[]
): boolean {
  const wanted = (requested ?? []).filter(
    (scope) => typeof scope === 'string' && scope.trim().length > 0
  );
  if (wanted.length === 0) return true;
  const available = new Set(granted ?? []);
  return wanted.every((scope) => available.has(scope));
}

function cloneTokenWithScopes<T extends { scopes?: string[] }>(token: T): T {
  return {
    ...token,
    ...(token.scopes ? { scopes: [...token.scopes] } : {}),
  };
}

export class OAuthService {
  private tokenManager: TokenManager;
  private discovery: OAuthDiscovery;
  private providers: Map<string, OAuthProvider>;

  constructor() {
    this.tokenManager = TokenManager.getInstance();
    this.discovery = new OAuthDiscovery();
    this.providers = new Map();
    logger.info('OAuthService initialized');
  }

  /**
   * 注册OAuth提供者
   * 自动设置刷新和撤销回调
   */
  registerProvider(providerId: string, provider: OAuthProvider): void {
    this.providers.set(providerId, provider);

    this.tokenManager.setProviderRefreshCallback(
      providerId,
      async (refreshToken: string) => {
        const existingToken = this.tokenManager.getCachedToken(providerId);
        const newToken = await provider.refreshToken(refreshToken);
        const scopes =
          newToken.scopes && newToken.scopes.length > 0
            ? [...newToken.scopes]
            : [...(existingToken?.scopes ?? [])];
        return {
          accessToken: newToken.accessToken,
          refreshToken:
            newToken.refreshToken ||
            existingToken?.refreshToken ||
            refreshToken,
          expiresAt: newToken.expiresAt,
          tokenType: newToken.tokenType,
          scopes,
        };
      }
    );

    this.tokenManager.setRevokeCallback(providerId, async (accessToken) => {
      await provider.revokeToken(accessToken);
    });

    logger.debug(`OAuth provider registered: ${providerId}`);
  }

  /**
   * 获取Token（自动刷新）
   * @param providerId 提供者标识
   * @param scopes 所需权限范围
   * @returns Token对象或null
   */
  async getToken(
    providerId: string,
    scopes?: string[]
  ): Promise<OAuthTokenData | null> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      logger.error(`OAuth provider not found: ${providerId}`);
      throw new AppError(
        `OAuth provider ${providerId} not registered`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    let cached = this.tokenManager.getCachedToken(providerId);
    if (!cached) {
      cached = await this.tokenManager.loadTokenFromStorage(providerId);
    }
    if (!cached) return null;
    let token = cached;

    if (this.tokenManager.isExpiringSoon(cached)) {
      if (!cached.refreshToken) {
        if (cached.expiresAt <= Date.now()) return null;
      } else {
        try {
          const refreshed = await provider.refreshToken(cached.refreshToken);
          const next = {
            accessToken: refreshed.accessToken,
            refreshToken: refreshed.refreshToken || cached.refreshToken,
            expiresAt: refreshed.expiresAt,
            tokenType: refreshed.tokenType ?? cached.tokenType,
            scopes:
              refreshed.scopes && refreshed.scopes.length > 0
                ? refreshed.scopes
                : cached.scopes,
          };
          await this.tokenManager.cacheToken(providerId, next);
          token = next;
        } catch (error) {
          if (cached.expiresAt > Date.now()) {
            logger.warn(
              `OAuth token refresh failed for ${providerId}, using still-valid cached token`,
              { error: String(error) }
            );
            token = cached;
          } else {
            throw error;
          }
        }
      }
    }

    if (!hasRequiredScopes(token.scopes, scopes)) return null;
    return cloneTokenWithScopes(token);
  }

  /**
   * 执行OAuth授权流程
   * @param providerId 提供者标识
   * @param options 授权选项
   * @returns Token对象
   */
  async authorize(
    providerId: string,
    options: AuthorizeOptions
  ): Promise<OAuthToken> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      logger.error(`OAuth provider not found: ${providerId}`);
      throw new AppError(
        `OAuth provider ${providerId} not registered`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const token = await provider.authorize(options);
    const tokenScopes = token.scopes ? [...token.scopes] : undefined;
    await this.tokenManager.cacheToken(providerId, {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt: token.expiresAt,
      tokenType: token.tokenType,
      scopes: tokenScopes ? [...tokenScopes] : undefined,
    });
    return cloneTokenWithScopes(token);
  }

  /**
   * 刷新Token
   * @param providerId 提供者标识
   * @returns 新的Token对象
   */
  async refreshToken(providerId: string): Promise<OAuthToken> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      logger.error(`OAuth provider not found: ${providerId}`);
      throw new AppError(
        `OAuth provider ${providerId} not registered`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    let existingToken = this.tokenManager.getCachedToken(providerId);
    if (!existingToken) {
      existingToken = await this.tokenManager.loadTokenFromStorage(providerId);
    }
    if (!existingToken) {
      throw new AppError(
        'No token found to refresh',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const newToken = await provider.refreshToken(existingToken.refreshToken);
    const nextRefreshToken =
      newToken.refreshToken || existingToken.refreshToken;
    const nextScopes =
      newToken.scopes && newToken.scopes.length > 0
        ? newToken.scopes
        : (existingToken.scopes ?? []);
    const mergedToken = {
      ...newToken,
      refreshToken: nextRefreshToken,
      scopes: [...nextScopes],
    };
    await this.tokenManager.cacheToken(providerId, {
      accessToken: mergedToken.accessToken,
      refreshToken: mergedToken.refreshToken,
      expiresAt: mergedToken.expiresAt,
      tokenType: mergedToken.tokenType,
      scopes: [...mergedToken.scopes],
    });
    return cloneTokenWithScopes(mergedToken);
  }

  /**
   * 撤销Token
   * @param providerId 提供者标识
   */
  async revokeToken(providerId: string): Promise<void> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      logger.warn(
        `OAuth provider not registered: ${providerId}, performing local token cleanup only`
      );
    }

    await this.tokenManager.revokeToken(providerId);
    logger.info(`Token revoked for provider: ${providerId}`);
  }

  /**
   * 撤销所有已授权 Token
   */
  async revokeAll(): Promise<void> {
    const activeKeys = this.tokenManager.listServerKeys();
    await this.tokenManager.revokeAll();
    logger.info(
      `Revoked all tokens (active cached: ${activeKeys.length}, persisted cleanup included)`
    );
  }

  /**
   * 加载持久化 OAuth 令牌到 TokenManager 缓存（返回加载数量）
   */
  async loadPersistedTokens(): Promise<number> {
    return this.tokenManager.loadTokensFromStorage();
  }

  /**
   * 列出所有已注册的提供者
   * @returns 提供者ID列表
   */
  listProviders(): string[] {
    return Array.from(this.providers.keys());
  }

  /**
   * 获取已授权（有 Token）的提供者列表
   */
  listAuthorizedProviders(): string[] {
    const providerIds = Array.from(this.providers.keys());
    return providerIds.filter((id) => {
      const status = this.tokenManager.getTokenStatus(id);
      return status.exists && !status.expired;
    });
  }

  /**
   * 获取 Token 状态
   */
  getTokenStatus(providerId: string): {
    exists: boolean;
    expired: boolean;
    expiresIn?: number;
    expiresAt?: number;
    refreshInProgress: boolean;
  } {
    return this.tokenManager.getTokenStatus(providerId);
  }

  /**
   * 获取Discovery服务实例
   * @returns OAuthDiscovery实例
   */
  getDiscovery(): OAuthDiscovery {
    return this.discovery;
  }
}

// 全局单例实例
export const oauthService = new OAuthService();
