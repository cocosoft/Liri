//
/**
 * OAuth HTTP 客户端
 * 提供 OAuth 协议通信功能
 */

import { request as httpsRequest } from 'https';
import { request as httpRequest } from 'http';
// 2026-10-01 D-159（`R00-001` 倒挂收口）：原取自 `@modules/infrastructure`（HTTP 服务层桶）的
// **默认 logger** ⇒ 既构成 `oauth`(infra) -> `infrastructure`(service)
// 倒挂，又偏离 §1.8「日志唯一入口」。改为与 oauth 模块其余文件一致的 `getLogger(module)`。
import { getLogger } from '@openliri/infra/monitoring';
import type { OAuthConfig } from '../types/OAuthTypes';
import { OAuthError } from '../types/OAuthTypes';

const logger = getLogger('oauth:services:oauthClient');

/** 默认 User-Agent（GitHub REST API 等端点要求非空 User-Agent） */
export const OAUTH_CLIENT_USER_AGENT = 'Liri-OAuth-Client';

/** 仅对以 /token 结尾的 tokenUrl 推导同源 /revoke；其他路径返回 null */
export function deriveOAuthRevocationUrl(tokenUrl: string): string | null {
  try {
    const url = new URL(tokenUrl);
    if (!url.pathname.endsWith('/token')) return null;
    url.pathname = `${url.pathname.slice(0, -'/token'.length)}/revoke`;
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * 解析 OAuth 2xx 响应体：支持 JSON 与 application/x-www-form-urlencoded
 * （RFC 6749 允许表单响应；兼容未带正确 Content-Type 的裸 key=value）。
 */
export function parseOAuthSuccessBody(
  data: string,
  contentType: string | undefined,
  url: string
): Record<string, unknown> {
  const trimmed = data.trim();
  const lower = (contentType ?? '').toLowerCase();
  const isForm =
    lower.includes('application/x-www-form-urlencoded') ||
    (trimmed.length > 0 &&
      !trimmed.startsWith('{') &&
      !trimmed.startsWith('[') &&
      !trimmed.includes('<') &&
      trimmed.includes('='));
  if (isForm) {
    const parsed: Record<string, unknown> = {};
    for (const [key, value] of new URLSearchParams(trimmed)) {
      parsed[key] = value;
    }
    return parsed;
  }
  try {
    const parsed: unknown = JSON.parse(data);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // @ignore-catch — 交由下方统一抛 INVALID_RESPONSE
  }
  throw new OAuthError(`Invalid JSON response from ${url}`, 'INVALID_RESPONSE');
}

/** Token 端点响应（RFC 6749 + Provider 扩展字段） */
export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  [key: string]: unknown;
}

/** UserInfo 端点响应 */
export interface UserInfoResponse {
  sub: string;
  name?: string;
  email?: string;
  picture?: string;
  [key: string]: unknown;
}

/** Token Revoke 响应 */
export interface RevokeResponse {
  success: boolean;
}

/**
 * 授权码交换参数
 */
export interface ExchangeCodeParams {
  code: string;
  codeVerifier: string;
  redirectUri?: string;
  redirectUrl?: string;
}

/**
 * 刷新Token参数
 */
export interface RefreshTokenParams {
  refreshToken: string;
  scopes?: string[];
}

/**
 * 撤销Token参数
 */
export interface RevokeTokenParams {
  token: string;
  tokenTypeHint?: string;
}

/**
 * OAuth HTTP客户端
 */
export class OAuthClient {
  private defaultTimeout: number;
  private config?: OAuthConfig;

  /**
   * 创建OAuth客户端
   * @param config 可选的默认配置
   * @param timeout 超时时间（毫秒）
   */
  constructor(config?: OAuthConfig, timeout: number = 15000) {
    this.config = config
      ? {
          ...config,
          ...(config.scopes ? { scopes: [...config.scopes] } : {}),
        }
      : undefined;
    this.defaultTimeout = timeout;
  }

  /**
   * 生成授权URL
   * @param params 授权请求参数
   * @returns 完整的授权URL
   */
  getAuthorizationUrl(params: {
    state: string;
    codeChallenge: string;
    redirectUrl?: string;
    scopes?: string[];
  }): string {
    const config = this.config;
    if (!config) {
      throw new OAuthError('OAuthClient not configured', 'NO_CONFIG');
    }
    const url = new URL(config.authorizeUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('state', params.state);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (params.redirectUrl) {
      url.searchParams.set('redirect_uri', params.redirectUrl);
    } else if (config.redirectUri) {
      url.searchParams.set('redirect_uri', config.redirectUri);
    }
    const scopes = params.scopes || config.scopes;
    if (scopes && scopes.length > 0) {
      url.searchParams.set('scope', scopes.join(' '));
    }
    return url.toString();
  }

  /**
   * 交换授权码获取Token（新API - 对象参数方式）
   */
  async exchangeCodeForToken(
    params: ExchangeCodeParams
  ): Promise<TokenResponse> {
    if (!this.config) {
      throw new OAuthError('OAuthClient not configured', 'NO_CONFIG');
    }

    return this.exchangeCodeForTokens(
      this.config,
      params.code,
      params.codeVerifier,
      params.redirectUri ||
        params.redirectUrl ||
        this.config.redirectUri ||
        ''
    );
  }

  /**
   * 交换授权码获取Token（旧API - 兼容模式）
   */
  async exchangeCodeForTokens(
    config: OAuthConfig,
    authorizationCode: string,
    codeVerifier: string,
    redirectUri: string
  ): Promise<TokenResponse> {
    const requestBody: Record<string, string | undefined> = {
      grant_type: 'authorization_code',
      code: authorizationCode,
      redirect_uri: redirectUri,
      client_id: config.clientId,
      code_verifier: codeVerifier,
      client_secret: config.clientSecret,
    };

    logger.debug(
      `Exchanging authorization code for tokens at ${config.tokenUrl}`
    );
    return (await this.httpPostForm(
      config.tokenUrl,
      requestBody
    )) as unknown as TokenResponse;
  }

  /**
   * 刷新Token
   */
  async refreshToken(
    configOrParams: OAuthConfig | RefreshTokenParams,
    refreshToken?: string,
    scopes?: string[]
  ): Promise<TokenResponse> {
    // #2434：新/旧 API 均先校验 refreshToken 非空，避免发送空 refresh_token 请求
    const incomingRefreshToken =
      'refreshToken' in configOrParams
        ? (configOrParams as RefreshTokenParams).refreshToken
        : refreshToken;
    if (
      typeof incomingRefreshToken !== 'string' ||
      incomingRefreshToken.trim().length === 0
    ) {
      throw new OAuthError('Missing refresh token', 'OAUTH_NO_REFRESH_TOKEN');
    }
    // 新API方式
    if ('refreshToken' in configOrParams) {
      if (!this.config) {
        throw new OAuthError('OAuthClient not configured', 'NO_CONFIG');
      }
      const config = this.config;
      const params = configOrParams;
      const requestBody: Record<string, string | undefined> = {
        grant_type: 'refresh_token',
        refresh_token: params.refreshToken,
        client_id: config.clientId,
        scope:
          params.scopes && params.scopes.length > 0
            ? params.scopes.join(' ')
            : undefined,
        client_secret: config.clientSecret,
      };

      logger.debug(`Refreshing token at ${config.tokenUrl}`);
      return (await this.httpPostForm(
        config.tokenUrl,
        requestBody
      )) as unknown as TokenResponse;
    }

    // 旧API方式
    const config = configOrParams;
    const requestBody: Record<string, string | undefined> = {
      grant_type: 'refresh_token',
      refresh_token: refreshToken!,
      client_id: config.clientId,
      scope: scopes && scopes.length > 0 ? scopes.join(' ') : undefined,
      client_secret: config.clientSecret,
    };

    logger.debug(`Refreshing token at ${config.tokenUrl}`);
    return (await this.httpPostForm(
      config.tokenUrl,
      requestBody
    )) as unknown as TokenResponse;
  }

  /**
   * 获取用户信息
   */
  async getUserInfo(
    userinfoUrlOrAccessToken: string,
    accessToken?: string
  ): Promise<UserInfoResponse> {
    if (accessToken) {
      logger.debug(`Fetching user info from ${userinfoUrlOrAccessToken}`);
      return (await this.httpGetJson(userinfoUrlOrAccessToken, {
        Authorization: `Bearer ${accessToken}`,
      })) as unknown as UserInfoResponse;
    }
    if (!this.config?.profileUrl) {
      throw new OAuthError('Profile URL not configured', 'NO_PROFILE_URL');
    }
    logger.debug(`Fetching user info from ${this.config.profileUrl}`);
    return (await this.httpGetJson(this.config.profileUrl, {
      Authorization: `Bearer ${userinfoUrlOrAccessToken}`,
    })) as unknown as UserInfoResponse;
  }

  /**
   * 撤销Token
   */
  async revokeToken(
    revocationUrlOrParams: string | RevokeTokenParams,
    token?: string,
    tokenTypeHint?: string
  ): Promise<void> {
    if (typeof revocationUrlOrParams !== 'string') {
      if (!this.config?.tokenUrl && !this.config?.revocationUrl) {
        throw new OAuthError('Token URL not configured', 'NO_TOKEN_URL');
      }
      const config = this.config!;
      const revocationUrl =
        config.revocationUrl ??
        (config.tokenUrl ? deriveOAuthRevocationUrl(config.tokenUrl) : null);
      if (!revocationUrl) {
        throw new OAuthError(
          'Revocation endpoint not configured',
          'NO_REVOCATION_URL'
        );
      }
      return this.revokeToken(
        revocationUrl,
        revocationUrlOrParams.token,
        revocationUrlOrParams.tokenTypeHint
      );
    }

    const revocationUrl = revocationUrlOrParams;
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new OAuthError('Revoke token is required', 'OAUTH_NO_TOKEN');
    }
    const requestBody: Record<string, string | undefined> = {
      token: token.trim(),
      token_type_hint: tokenTypeHint,
    };

    logger.debug(`Revoking token at ${revocationUrl}`);
    await this.httpPostForm(revocationUrl, requestBody);
  }

  /**
   * HTTP POST 表单请求（RFC 6749 token / revoke 端点）
   */
  public async httpPostForm(
    url: string,
    body: Record<string, string | number | boolean | undefined>,
    headers: Record<string, string> = {}
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      params.append(key, String(value));
    }
    return this.postWithBody(url, params.toString(), {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      ...headers,
    });
  }

  /**
   * HTTP POST JSON请求（公共方法，供 DynamicClientReg 等使用）
   */
  public async httpPostJson(
    url: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {}
  ): Promise<Record<string, unknown>> {
    return this.postWithBody(url, JSON.stringify(body), {
      'Content-Type': 'application/json',
      ...headers,
    });
  }

  private postWithBody(
    url: string,
    payload: string,
    headers: Record<string, string>
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const requester = isHttps ? httpsRequest : httpRequest;

      const options = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'POST',
        headers: {
          'Content-Length': Buffer.byteLength(payload, 'utf8').toString(),
          'User-Agent': OAUTH_CLIENT_USER_AGENT,
          ...headers,
        },
        timeout: this.defaultTimeout,
      };

      const req = requester(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const data = Buffer.concat(chunks).toString();
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            const rawContentType = res.headers['content-type'];
            const contentType = Array.isArray(rawContentType)
              ? rawContentType[0]
              : rawContentType;
            try {
              resolve(parseOAuthSuccessBody(data, contentType, url));
            } catch (error) {
              reject(error);
            }
          } else {
            reject(
              new OAuthError(
                `HTTP ${res.statusCode}: ${data}`,
                'HTTP_ERROR',
                res.statusCode
              )
            );
          }
        });
      });

      req.on('error', (error) => {
        reject(
          new OAuthError(`Request failed: ${error.message}`, 'REQUEST_FAILED')
        );
      });
      req.on('timeout', () => {
        req.destroy();
        reject(
          new OAuthError(
            `Request timeout (${this.defaultTimeout}ms)`,
            'TIMEOUT'
          )
        );
      });

      req.write(payload);
      req.end();
    });
  }

  /**
   * HTTP GET请求
   */
  private async httpGetJson(
    url: string,
    headers: Record<string, string> = {}
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const requester = isHttps ? httpsRequest : httpRequest;

      const options = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: {
          'User-Agent': OAUTH_CLIENT_USER_AGENT,
          Accept: 'application/json',
          ...headers,
        },
        timeout: this.defaultTimeout,
      };

      const req = requester(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const data = Buffer.concat(chunks).toString();
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            const rawContentType = res.headers['content-type'];
            const contentType = Array.isArray(rawContentType)
              ? rawContentType[0]
              : rawContentType;
            try {
              resolve(parseOAuthSuccessBody(data, contentType, url));
            } catch (error) {
              reject(error);
            }
          } else {
            reject(
              new OAuthError(
                `HTTP ${res.statusCode}: ${data}`,
                'HTTP_ERROR',
                res.statusCode
              )
            );
          }
        });
      });

      req.on('error', (error) => {
        reject(
          new OAuthError(`Request failed: ${error.message}`, 'REQUEST_FAILED')
        );
      });
      req.on('timeout', () => {
        req.destroy();
        reject(
          new OAuthError(
            `Request timeout (${this.defaultTimeout}ms)`,
            'TIMEOUT'
          )
        );
      });

      req.end();
    });
  }

  /**
   * HTTP DELETE请求
   */
  private async httpDelete(
    url: string,
    headers: Record<string, string> = {}
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const requester = isHttps ? httpsRequest : httpRequest;

      const options = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'DELETE',
        headers,
        timeout: this.defaultTimeout,
      };

      const req = requester(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const data = Buffer.concat(chunks).toString();
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(
              new OAuthError(
                `HTTP ${res.statusCode}: ${data}`,
                'HTTP_ERROR',
                res.statusCode
              )
            );
          }
        });
      });

      req.on('error', (error) => {
        reject(
          new OAuthError(`Request failed: ${error.message}`, 'REQUEST_FAILED')
        );
      });
      req.on('timeout', () => {
        req.destroy();
        reject(
          new OAuthError(
            `Request timeout (${this.defaultTimeout}ms)`,
            'TIMEOUT'
          )
        );
      });

      req.end();
    });
  }
}
