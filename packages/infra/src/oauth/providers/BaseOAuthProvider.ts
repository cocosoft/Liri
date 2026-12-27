// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OAuth Provider 公共基类
 *
 * 消除 GitHubOAuthProvider 和 GoogleOAuthProvider 之间 ~95% 的代码重复。
 * HTTP 调用统一委托给 OAuthClient，不再每个 Provider 自己实现 httpPost/httpGet。
 */

import type {
  OAuthProvider,
  AuthorizeOptions,
  OAuthToken,
  UserInfo,
} from '../types/OAuthProvider';
import type { OAuthProviderConfig } from '../types/OAuthProvider';
import { OAuthClient } from '../services/OAuthClient';
import { AuthorizationCodeFlow } from '../flows/AuthorizationCodeFlow';
import { OAuthError } from '../types/OAuthTypes';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('oauth:providers:base');

export abstract class BaseOAuthProvider implements OAuthProvider {
  abstract id: string;
  abstract name: string;

  private readonly providerConfig: OAuthProviderConfig;
  protected flow: AuthorizationCodeFlow;
  protected client: OAuthClient;

  get config(): OAuthProviderConfig {
    return {
      ...this.providerConfig,
      scopes: [...this.providerConfig.scopes],
    };
  }

  constructor(
    authorizeUrl: string,
    tokenUrl: string,
    profileUrl: string,
    clientId: string,
    clientSecret: string,
    redirectUri: string,
    scopes: string[]
  ) {
    const copiedScopes = [...scopes];
    this.providerConfig = {
      authorizeUrl,
      tokenUrl,
      profileUrl,
      clientId,
      clientSecret,
      redirectUri,
      scopes: copiedScopes,
    };

    this.client = new OAuthClient({
      authorizeUrl,
      tokenUrl,
      profileUrl,
      clientId,
      clientSecret,
      scopes: [...copiedScopes],
      redirectUri,
    });
    this.flow = new AuthorizationCodeFlow({
      authorizeUrl,
      tokenUrl,
      profileUrl,
      clientId,
      clientSecret,
      scopes: [...copiedScopes],
      redirectUri,
    });
  }

  /** 子类覆写：解析各平台特有的 UserInfo 格式 */
  protected abstract parseUserInfo(raw: Record<string, unknown>): UserInfo;

  async authorize(options: AuthorizeOptions): Promise<OAuthToken> {
    return this.flow.exchangeCode(
      options.code,
      options.codeVerifier,
      options.redirectUri || this.providerConfig.redirectUri
    );
  }

  getAuthorizationUrl(options?: {
    state?: string;
    redirectUri?: string;
    scopes?: string[];
  }): string {
    return this.flow.getAuthorizationUrl(options).authorizeUrl;
  }

  async refreshToken(refreshToken: string): Promise<OAuthToken> {
    if (!refreshToken) {
      logger.error('refreshToken called with empty token');
      throw new OAuthError('缺少 refresh_token', 'OAUTH_NO_REFRESH_TOKEN');
    }

    const raw = await this.client.refreshToken(
      {
        clientId: this.providerConfig.clientId,
        clientSecret: this.providerConfig.clientSecret || '',
        authorizeUrl: this.providerConfig.authorizeUrl,
        tokenUrl: this.providerConfig.tokenUrl,
        profileUrl: this.providerConfig.profileUrl || '',
        scopes: this.providerConfig.scopes,
      },
      refreshToken
    );

    const accessToken = raw.access_token;
    if (
      typeof accessToken !== 'string' ||
      accessToken.trim().length === 0
    ) {
      logger.error('Token refresh response missing access_token');
      throw new OAuthError(
        'Token 刷新响应缺少 access_token',
        'OAUTH_NO_ACCESS_TOKEN'
      );
    }
    const expiresIn =
      typeof raw.expires_in === 'number' &&
      Number.isFinite(raw.expires_in) &&
      raw.expires_in > 0
        ? raw.expires_in
        : 3600;
    const refresh = raw.refresh_token;
    const tokenType = raw.token_type;
    const scope = raw.scope;
    return {
      accessToken,
      refreshToken:
        typeof refresh === 'string' && refresh.length > 0
          ? refresh
          : refreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
      tokenType:
        typeof tokenType === 'string' && tokenType ? tokenType : 'Bearer',
      scopes:
        typeof scope === 'string'
          ? scope.split(/\s+/).filter(Boolean)
          : [],
    };
  }

  async revokeToken(accessToken?: string): Promise<void> {
    const token = accessToken?.trim();
    if (!token) {
      logger.warn('Skip remote token revocation: missing access token');
      return;
    }
    try {
      await this.client.revokeToken({
        token,
        tokenTypeHint: 'access_token',
      });
    } catch (err) {
      logger.warn('Token revocation failed (non-critical)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async getUserInfo(accessToken: string): Promise<UserInfo> {
    const raw = await this.client.getUserInfo(
      this.providerConfig.profileUrl || '',
      accessToken
    );
    return this.parseUserInfo(raw as unknown as Record<string, unknown>);
  }
}
