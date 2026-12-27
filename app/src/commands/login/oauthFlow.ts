/**
 * CLI /login --oauth 的 OAuth 配置解析与授权码交换 helper（issue #167）
 */
import {
  AuthorizationCodeFlow,
  type OAuthAuthResult,
  type OAuthConfig,
} from '@openliri/infra/oauth';
import { configManager } from '@openliri/infra/config';
import {
  DEFAULT_OAUTH_REDIRECT_URI,
  GOOGLE_ACCOUNTS_BASE_URL,
  GOOGLE_API_BASE_URL,
  GOOGLE_OAUTH2_BASE_URL,
} from '@openliri/kernel';
import { GITHUB_API_BASE } from '@openliri/infra/constants';

/**
 * 按 provider 解析 OAuth 配置（env：OAUTH_{GITHUB,GOOGLE}_CLIENT_ID/SECRET/REDIRECT_URI）。
 * 未知 provider 或缺少 clientId 返回 null，由调用方给出明确错误。
 */
export function resolveOAuthLoginConfig(provider: string): OAuthConfig | null {
  const normalized = provider.trim().toLowerCase();
  if (normalized === 'github') {
    const clientId = configManager.env('OAUTH_GITHUB_CLIENT_ID');
    if (!clientId) return null;
    const clientSecret = configManager.env('OAUTH_GITHUB_CLIENT_SECRET');
    return {
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      profileUrl: `${GITHUB_API_BASE}/user`,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      redirectUri:
        configManager.env('OAUTH_GITHUB_REDIRECT_URI') ||
        DEFAULT_OAUTH_REDIRECT_URI,
      scopes: ['read:user', 'user:email'],
    };
  }
  if (normalized === 'google') {
    const clientId = configManager.env('OAUTH_GOOGLE_CLIENT_ID');
    if (!clientId) return null;
    const clientSecret = configManager.env('OAUTH_GOOGLE_CLIENT_SECRET');
    return {
      authorizeUrl: `${GOOGLE_ACCOUNTS_BASE_URL}/o/oauth2/v2/auth`,
      tokenUrl: `${GOOGLE_OAUTH2_BASE_URL}/token`,
      profileUrl: `${GOOGLE_API_BASE_URL}/oauth2/v3/userinfo`,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      redirectUri:
        configManager.env('OAUTH_GOOGLE_REDIRECT_URI') ||
        DEFAULT_OAUTH_REDIRECT_URI,
      scopes: ['openid', 'email', 'profile'],
    };
  }
  return null;
}

export interface ExchangeOAuthLoginParams {
  oauthConfig: OAuthConfig;
  flow?: AuthorizationCodeFlow;
  callbackUrl: string;
  expectedState: string;
  codeVerifier: string;
}

/**
 * 解析回调 URL、校验 state 并执行**单次**授权码交换。
 */
export async function exchangeOAuthLoginCode(
  params: ExchangeOAuthLoginParams
): Promise<OAuthAuthResult> {
  const flow = params.flow ?? new AuthorizationCodeFlow(params.oauthConfig);
  const parsed = flow.parseCallback(params.callbackUrl);
  flow.verifyState(params.expectedState, parsed.state);
  return flow.exchangeCode(
    parsed.code,
    params.codeVerifier,
    params.oauthConfig.redirectUri
  );
}
