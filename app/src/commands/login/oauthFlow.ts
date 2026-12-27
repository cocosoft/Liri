/**
 * CLI /login --oauth 的 OAuth 配置解析与授权码交换 helper（issue #167）
 */
import {
  AuthorizationCodeFlow,
  createOAuthProviderStore,
  type OAuthAuthResult,
  type OAuthConfig,
  type OAuthProviderStore,
} from '@openliri/infra/oauth';
import {
  DEFAULT_OAUTH_REDIRECT_URI,
  GOOGLE_ACCOUNTS_BASE_URL,
  GOOGLE_API_BASE_URL,
  GOOGLE_OAUTH2_BASE_URL,
} from '@openliri/kernel';
import { GITHUB_API_BASE } from '@openliri/infra/constants';

/**
 * 按 provider 解析 OAuth 配置：env 优先，否则读取 OAuthProviderStore 的 configured provider。
 * 未知 provider 或缺少 clientId 返回 null，由调用方给出明确错误。
 */
export function resolveOAuthLoginConfig(
  provider: string,
  providerStore: OAuthProviderStore = createOAuthProviderStore()
): OAuthConfig | null {
  const normalized = provider.trim().toLowerCase();
  if (normalized !== 'github' && normalized !== 'google') return null;
  const runtime = providerStore.resolveProvider(normalized);
  if (!runtime || !runtime.clientId) return null;

  const isGithub = normalized === 'github';
  const defaultScopes = isGithub
    ? ['read:user', 'user:email']
    : ['openid', 'email', 'profile'];
  return {
    authorizeUrl: isGithub
      ? 'https://github.com/login/oauth/authorize'
      : `${GOOGLE_ACCOUNTS_BASE_URL}/o/oauth2/v2/auth`,
    tokenUrl: isGithub
      ? 'https://github.com/login/oauth/access_token'
      : `${GOOGLE_OAUTH2_BASE_URL}/token`,
    profileUrl: isGithub
      ? `${GITHUB_API_BASE}/user`
      : `${GOOGLE_API_BASE_URL}/oauth2/v3/userinfo`,
    clientId: runtime.clientId,
    ...(runtime.clientSecret ? { clientSecret: runtime.clientSecret } : {}),
    redirectUri: runtime.redirectUri || DEFAULT_OAUTH_REDIRECT_URI,
    scopes: runtime.scopes?.length ? runtime.scopes : defaultScopes,
  };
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
