/**
 * MCP OAuth提供者
 * 实现统一的OAuthProvider接口
 */

import {
  OAuthProvider,
  OAuthProviderConfig,
  AuthorizeOptions,
  OAuthToken,
  UserInfo,
} from '@openliri/infra/oauth';
import { OAuthClient } from '@openliri/infra/oauth';
import { OAuthError } from '@openliri/infra/oauth/types/OAuthTypes';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('mcp:auth:oauthProvider');

function normalizeTokenResponse(
  result: Record<string, unknown>,
  fallbackRefreshToken: string,
  fallbackScopes: string[]
): OAuthToken {
  const accessToken = result['access_token'];
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
    throw new OAuthError(
      'Token 响应缺少 access_token',
      'OAUTH_NO_ACCESS_TOKEN'
    );
  }
  const rawExpiresIn = result['expires_in'];
  const expiresIn =
    typeof rawExpiresIn === 'number' &&
    Number.isFinite(rawExpiresIn) &&
    rawExpiresIn > 0
      ? rawExpiresIn
      : 3600;
  const rawRefresh = result['refresh_token'];
  const refreshToken =
    typeof rawRefresh === 'string' && rawRefresh
      ? rawRefresh
      : fallbackRefreshToken;
  const rawTokenType = result['token_type'];
  const tokenType =
    typeof rawTokenType === 'string' && rawTokenType ? rawTokenType : 'Bearer';
  const rawScope = result['scope'];
  const scopes =
    typeof rawScope === 'string' && rawScope.trim().length > 0
      ? rawScope.split(/\s+/).filter(Boolean)
      : fallbackScopes;
  return {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    tokenType,
    scopes,
  };
}

export class MCPOAuthProvider implements OAuthProvider {
  id: string;
  name: string;
  private readonly _config: OAuthProviderConfig;
  private client: OAuthClient;

  /** #2028：公开 config 返回副本，防止调用方篡改内部端点/scopes */
  get config(): OAuthProviderConfig {
    return { ...this._config, scopes: [...this._config.scopes] };
  }

  /**
   * 创建MCP OAuth提供者
   * @param serverId MCP服务器ID
   * @param config OAuth配置
   */
  constructor(serverId: string, config: OAuthProviderConfig) {
    this.id = `mcp:${serverId}`;
    this.name = `MCP Server ${serverId}`;
    this._config = { ...config, scopes: [...config.scopes] };
    this.client = new OAuthClient({
      authorizeUrl: this._config.authorizeUrl,
      tokenUrl: this._config.tokenUrl,
      profileUrl: this._config.profileUrl || '',
      clientId: this._config.clientId,
      clientSecret: this._config.clientSecret,
      scopes: [...this._config.scopes],
      redirectUri: this._config.redirectUri,
    });
  }

  /**
   * 执行授权流程
   */
  async authorize(options: AuthorizeOptions): Promise<OAuthToken> {
    const result = await this.client.exchangeCodeForToken({
      code: options.code,
      codeVerifier: options.codeVerifier,
      redirectUri: options.redirectUri || this._config.redirectUri,
    });

    return normalizeTokenResponse(result, '', this._config.scopes);
  }

  /**
   * 刷新Token
   */
  async refreshToken(refreshToken: string): Promise<OAuthToken> {
    const result = await this.client.refreshToken({ refreshToken });

    return normalizeTokenResponse(result, refreshToken, this._config.scopes);
  }

  /**
   * 撤销Token
   */
  async revokeToken(accessToken?: string): Promise<void> {
    const token = accessToken?.trim();
    if (!token) {
      logger.warn('Skip MCP OAuth token revocation: missing access token');
      return;
    }
    try {
      await this.client.revokeToken({
        token,
        tokenTypeHint: 'access_token',
      });
    } catch (err) {
      logger.warn('MCP OAuth token revocation failed (non-critical)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 获取用户信息
   */
  async getUserInfo(accessToken: string): Promise<UserInfo> {
    if (!this._config.profileUrl) {
      return {
        id: '',
        name: '',
        email: '',
      };
    }
    const result = await this.client.getUserInfo(accessToken);
    // #2444：先展开原始响应，再用规范化字段覆盖 id/name/email
    return {
      ...result,
      id:
        (typeof result.sub === 'string' && result.sub) ||
        (typeof result.id === 'string' && result.id) ||
        '',
      name: typeof result.name === 'string' ? result.name : '',
      email: typeof result.email === 'string' ? result.email : '',
    };
  }
}

/**
 * 创建MCP OAuth提供者工厂函数
 */
export function createMCPOAuthProvider(
  serverId: string,
  config: OAuthProviderConfig
): MCPOAuthProvider {
  return new MCPOAuthProvider(serverId, config);
}
