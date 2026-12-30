/**
 * MCP OAuth认证管理器
 * 集成OAuth Discovery和Token持久化功能
 */

import { createHash, randomBytes } from 'crypto';
import { MCPOAuthConfig, MCPOAuthToken, MCPOAuthState } from './types.js';
import { feature } from '@openliri/infra/featureflags';
import {
  OAuthDiscovery,
  createOAuthStorage,
  deriveOAuthRevocationUrl,
} from '@openliri/infra/oauth';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
const logger = getLogger('services:mcp:auth:MCPAuth');

/** 解析并校验 MCP OAuth token 响应（必须含非空 access_token） */
export const MCP_OAUTH_REQUEST_TIMEOUT_MS = 15000;

export interface MCPAuthManagerOptions {
  requestTimeoutMs?: number;
}

function parseMcpTokenResponse(
  data: unknown,
  fallbackRefreshToken?: string
): MCPOAuthToken {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new AppError(
      'OAuth token response is not a JSON object',
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      '1000'
    );
  }
  const record = data as Record<string, unknown>;
  const accessToken = record['access_token'];
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
    throw new AppError(
      'OAuth token response missing access_token',
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      '1000'
    );
  }
  const rawExpiresIn = record['expires_in'];
  const numericExpires =
    typeof rawExpiresIn === 'number'
      ? rawExpiresIn
      : typeof rawExpiresIn === 'string'
        ? Number(rawExpiresIn)
        : NaN;
  const expiresIn =
    Number.isFinite(numericExpires) && numericExpires > 0
      ? numericExpires
      : 3600;
  const refresh = record['refresh_token'];
  const refreshToken =
    typeof refresh === 'string' && refresh ? refresh : fallbackRefreshToken;
  const scope =
    typeof record['scope'] === 'string' ? record['scope'] : undefined;
  const tokenType =
    typeof record['token_type'] === 'string' ? record['token_type'] : undefined;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    expiresAt: Date.now() + expiresIn * 1000,
    ...(tokenType ? { tokenType } : {}),
    ...(scope !== undefined
      ? { scopes: scope.split(' ').filter(Boolean) }
      : {}),
  };
}

function cloneMcpToken(token: MCPOAuthToken): MCPOAuthToken {
  return {
    ...token,
    ...(token.scopes ? { scopes: [...token.scopes] } : {}),
  };
}

export class MCPAuthManager {
  private tokens: Map<string, MCPOAuthToken> = new Map();
  private states: Map<string, MCPOAuthState> = new Map();
  private discovery: OAuthDiscovery;
  private storage: ReturnType<typeof createOAuthStorage>;
  /** 启动期持久化 token 异步加载完成信号 */
  private readonly ready: Promise<void>;

  /** 401 去重：同一 serverKey 多次 401 只触发一次 OAuth 刷新（对标 hermes handle_401） */
  private pending401s = new Map<string, Promise<boolean>>();
  private readonly requestTimeoutMs: number;

  constructor(options: MCPAuthManagerOptions = {}) {
    this.discovery = new OAuthDiscovery();
    this.storage = createOAuthStorage();
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? MCP_OAUTH_REQUEST_TIMEOUT_MS;
    this.ready = this.loadPersistedTokens();
  }

  private async loadPersistedTokens(): Promise<void> {
    try {
      const keys = await this.storage.listKeys();
      for (const serverKey of keys) {
        const tokenData = await this.storage.loadToken(serverKey);
        if (!tokenData) continue;
        if (tokenData.expiresAt > Date.now()) {
          this.tokens.set(serverKey, {
            accessToken: tokenData.accessToken,
            refreshToken: tokenData.refreshToken,
            expiresAt: tokenData.expiresAt,
            ...(tokenData.tokenType
              ? { tokenType: tokenData.tokenType }
              : {}),
            scopes: tokenData.scopes ?? [],
          });
          logger.debug(`Loaded persisted token for server: ${serverKey}`);
          continue;
        }
        logger.info(`清理过期持久化 MCP OAuth token: ${serverKey}`);
        await this.storage.deleteToken(serverKey).catch((err) => {
          logger.warn(
            `Failed to delete expired persisted token for ${serverKey}:`,
            err
          );
        });
      }
    } catch (error) {
      logger.warn('Failed to load persisted OAuth tokens', {
        error: String(error),
      });
    }
  }

  async getAccessToken(
    serverKey: string,
    config: MCPOAuthConfig
  ): Promise<string> {
    if (!feature('MCP_OAUTH')) {
      throw new AppError(
        'MCP OAuth feature is not enabled',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    await this.ready;
    const cached = this.tokens.get(serverKey);
    if (cached && cached.expiresAt > Date.now() + 60000) {
      return cached.accessToken;
    }

    if (cached?.refreshToken) {
      // #2427：并发 getAccessToken 共享同一 in-flight 刷新
      return this.refreshShared(serverKey, cached, config);
    }

    return this.obtainNewToken(serverKey, config);
  }

  async initiateAuth(
    config: MCPOAuthConfig,
    serverKey?: string
  ): Promise<{ authUrl: string; state: string }> {
    const state = randomBytes(16).toString('hex');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    const now = Date.now();
    for (const [existingState, existing] of this.states) {
      if (now - existing.timestamp > 300000) {
        this.states.delete(existingState);
      }
    }

    const oauthState: MCPOAuthState = {
      state,
      codeVerifier,
      codeChallenge,
      timestamp: now,
      ...(serverKey ? { serverKey } : {}),
    };

    // #2103：states Map 有界，超过上限淘汰最早条目防止内存无限增长
    const MAX_OAUTH_STATES = 1000;
    while (this.states.size >= MAX_OAUTH_STATES) {
      const oldestState = this.states.keys().next().value;
      if (oldestState === undefined) break;
      this.states.delete(oldestState);
    }
    this.states.set(state, oauthState);

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    if (config.scopes && config.scopes.length > 0) {
      params.set('scope', config.scopes.join(' '));
    }

    const authUrl = `${config.authUrl}?${params.toString()}`;

    return { authUrl, state };
  }

  async handleCallback(
    serverKey: string,
    code: string,
    state: string,
    config: MCPOAuthConfig
  ): Promise<MCPOAuthToken> {
    await this.ready;
    const oauthState = this.states.get(state);
    if (!oauthState) {
      throw new AppError(
        'Invalid OAuth state',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    if (Date.now() - oauthState.timestamp > 300000) {
      this.states.delete(state);
      throw new AppError(
        'OAuth state expired',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    if (oauthState.serverKey && oauthState.serverKey !== serverKey) {
      this.states.delete(state);
      throw new AppError(
        'OAuth state does not match server',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    this.states.delete(state);

    const token = await this.exchangeCodeForToken(
      serverKey,
      code,
      oauthState,
      config
    );
    return token;
  }

  private async exchangeCodeForToken(
    serverKey: string,
    code: string,
    state: MCPOAuthState,
    config: MCPOAuthConfig
  ): Promise<MCPOAuthToken> {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.redirectUri,
      client_id: config.clientId,
      code_verifier: state.codeVerifier,
    });

    if (config.clientSecret) {
      params.set('client_secret', config.clientSecret);
    }

    const response = await fetch(config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!response.ok) {
      throw new AppError(
        `OAuth token exchange failed: ${response.status}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const data = await response.json();
    const token = parseMcpTokenResponse(data);

    await this.storage.saveToken(serverKey, {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken || '',
      expiresAt: token.expiresAt,
      tokenType: token.tokenType || 'Bearer',
      scopes: token.scopes ? [...token.scopes] : undefined,
    });
    this.tokens.set(serverKey, cloneMcpToken(token));

    return cloneMcpToken(token);
  }

  private async obtainNewToken(
    serverKey: string,
    config: MCPOAuthConfig
  ): Promise<string> {
    if (!config.clientSecret) {
      throw new AppError(
        'Client credentials flow requires clientSecret',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const params = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: config.clientId,
      client_secret: config.clientSecret,
    });

    if (config.scopes && config.scopes.length > 0) {
      params.set('scope', config.scopes.join(' '));
    }

    const response = await fetch(config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!response.ok) {
      throw new AppError(
        `OAuth token request failed: ${response.status}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const data = await response.json();
    const token = parseMcpTokenResponse(data);

    await this.storage.saveToken(serverKey, {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken || '',
      expiresAt: token.expiresAt,
      tokenType: token.tokenType || 'Bearer',
      scopes: token.scopes,
    });
    this.tokens.set(serverKey, token);

    return token.accessToken;
  }

  /** #2427：按 serverKey 去重并发刷新，并携带期望旧令牌用于失败清理 CAS */
  private refreshInFlight = new Map<string, Promise<string>>();

  private refreshShared(
    serverKey: string,
    cached: MCPOAuthToken | undefined,
    config: MCPOAuthConfig
  ): Promise<string> {
    const existing = this.refreshInFlight.get(serverKey);
    if (existing) return existing;
    const expectedAccessToken = cached?.accessToken;
    const expectedRefreshToken = cached?.refreshToken;
    const promise = this.refreshToken(
      serverKey,
      cached?.refreshToken ?? '',
      config,
      expectedRefreshToken,
      expectedAccessToken
    ).finally(() => {
      if (this.refreshInFlight.get(serverKey) === promise) {
        this.refreshInFlight.delete(serverKey);
      }
    });
    this.refreshInFlight.set(serverKey, promise);
    return promise;
  }

  private async refreshToken(
    serverKey: string,
    refreshToken: string,
    config: MCPOAuthConfig,
    expectedRefreshToken?: string,
    expectedAccessToken?: string
  ): Promise<string> {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: config.clientId,
    });

    if (config.clientSecret) {
      params.set('client_secret', config.clientSecret);
    }

    const response = await fetch(config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!response.ok) {
      // #2427：仅清理仍属于本次刷新的旧令牌，避免删除并发成功的新令牌
      const current = this.tokens.get(serverKey);
      const stillOwnsOld =
        !current ||
        (!expectedAccessToken && !expectedRefreshToken) ||
        (expectedAccessToken !== undefined &&
          current.accessToken === expectedAccessToken) ||
        (expectedRefreshToken !== undefined &&
          current.refreshToken === expectedRefreshToken);
      if (stillOwnsOld) {
        this.tokens.delete(serverKey);
        await this.storage.deleteToken(serverKey).catch((err) => {
          logger.warn(
            `Failed to delete persisted token for ${serverKey}:`,
            err
          );
        });
      } else {
        logger.warn(
          `Refresh failed for ${serverKey} but token was updated concurrently; skip clearing`
        );
      }
      throw new AppError(
        `OAuth token refresh failed: ${response.status}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const data = await response.json();
    const parsed = parseMcpTokenResponse(data, refreshToken);
    const previous = this.tokens.get(serverKey);
    const token: MCPOAuthToken =
      (!parsed.scopes || parsed.scopes.length === 0) &&
      previous?.scopes &&
      previous.scopes.length > 0
        ? { ...parsed, scopes: previous.scopes }
        : parsed;

    await this.storage.saveToken(serverKey, {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken || '',
      expiresAt: token.expiresAt,
      tokenType: token.tokenType || 'Bearer',
      scopes: token.scopes,
    });
    this.tokens.set(serverKey, token);

    return token.accessToken;
  }

  async revokeToken(serverKey: string, config: MCPOAuthConfig): Promise<void> {
    await this.ready;
    const token = this.tokens.get(serverKey);
    if (!token) {
      await this.storage.deleteToken(serverKey).catch((err) => {
        logger.warn(`Failed to delete persisted token for ${serverKey}:`, err);
      });
      return;
    }

    const revocationUrl = deriveOAuthRevocationUrl(config.tokenUrl);
    if (revocationUrl) {
      if (token.refreshToken) {
        await this.revokeSingleToken(
          revocationUrl,
          token.refreshToken,
          'refresh_token',
          config
        );
      }

      await this.revokeSingleToken(
        revocationUrl,
        token.accessToken,
        'access_token',
        config
      );
    } else {
      logger.warn(
        'Skip MCP OAuth remote revocation: revocation endpoint not derivable',
        { serverKey }
      );
    }

    this.tokens.delete(serverKey);
    await this.storage.deleteToken(serverKey);
  }

  private async revokeSingleToken(
    endpoint: string,
    token: string,
    tokenTypeHint: string,
    config: MCPOAuthConfig
  ): Promise<void> {
    try {
      const params = new URLSearchParams({
        token,
        token_type_hint: tokenTypeHint,
        client_id: config.clientId,
      });

      if (config.clientSecret) {
        params.set('client_secret', config.clientSecret);
      }

      await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (err) {
      // Revocation is best-effort
    }
  }

  invalidateToken(serverKey: string): void {
    this.tokens.delete(serverKey);
    this.storage.deleteToken(serverKey).catch((err) => {
      logger.warn(`Failed to delete persisted token for ${serverKey}:`, err);
    });
  }

  /**
   * 401 HTTP 错误去重处理
   * 对标 hermes: mcp_oauth_manager.py handle_401
   *
   * 同一 serverKey 的多次 401 只触发一次 OAuth 刷新流程，
   * 后续请求等待第一次处理的结果，避免并发刷新竞态。
   *
   * @param serverKey 服务器标识
   * @param failedAccessToken 触发 401 的 access token（用于验证是否需要刷新）
   * @param config OAuth 配置
   * @returns 是否成功处理（刷新成功或已由其他请求处理）
   */
  async handle401(
    serverKey: string,
    failedAccessToken: string,
    config: MCPOAuthConfig
  ): Promise<boolean> {
    // 如果已有相同 serverKey 的 401 在处理中，共享结果
    const existing = this.pending401s.get(serverKey);
    if (existing) {
      logger.debug(`401 dedup: sharing pending refresh for ${serverKey}`);
      return existing;
    }

    const promise = this.doHandle401(serverKey, failedAccessToken, config);
    this.pending401s.set(serverKey, promise);

    try {
      return await promise;
    } finally {
      this.pending401s.delete(serverKey);
    }
  }

  private async doHandle401(
    serverKey: string,
    failedAccessToken: string,
    config: MCPOAuthConfig
  ): Promise<boolean> {
    const token = this.tokens.get(serverKey);
    if (!token) return false;

    // 如果失败 token 与当前缓存已不同，说明已被其他请求刷新过
    if (token.accessToken !== failedAccessToken) {
      return true;
    }

    if (!token.refreshToken) {
      // 无 refresh token，只能重新授权
      return false;
    }

    try {
      await this.refreshShared(serverKey, token, config);
      logger.info(`401 handled: token refreshed for ${serverKey}`);
      return true;
    } catch (err) {
      logger.warn(
        `401 handle failed for ${serverKey}: ${err instanceof Error ? err.message : String(err)}`
      );
      const currentAfterFailure = this.tokens.get(serverKey);
      const stillOwnsFailedToken =
        !currentAfterFailure ||
        currentAfterFailure.accessToken === failedAccessToken;
      if (!stillOwnsFailedToken) {
        return false;
      }
      this.tokens.delete(serverKey);
      // #2004：401 刷新异常（超时/解析失败等）也清理持久化令牌，避免跨重启复活
      try {
        await this.storage.deleteToken(serverKey);
      } catch (cleanupErr) {
        logger.warn(
          `Failed to delete persisted token after 401 refresh failure for ${serverKey}: ${
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
          }`
        );
      }
      return false;
    }
  }

  hasToken(serverKey: string): boolean {
    const token = this.tokens.get(serverKey);
    return token !== undefined && token.expiresAt > Date.now();
  }

  clearAllTokens(): void {
    const keys = Array.from(this.tokens.keys());
    this.tokens.clear();
    this.refreshInFlight.clear();
    // #2020：仅清理 MCP 自身管理的 serverKey，禁止 deleteAllTokens 误删共享 OAuth 存储
    for (const key of keys) {
      this.storage.deleteToken(key).catch((err: Error) => {
        logger.warn(`Failed to clear persisted MCP token ${key}:`, err);
      });
    }
  }

  async discoverOAuthMetadata(authServerUrl: string) {
    try {
      const result = await this.discovery.discoverMetadata(authServerUrl);
      logger.info(`MCP OAuth discovery successful for ${authServerUrl}`);
      return result;
    } catch (error) {
      handleError(error, {
        module: 'services:mcp:auth',
        action: 'MCP OAuth发现失败',
      });
      throw error;
    }
  }
}

export const mcpAuthManager = new MCPAuthManager();
