/**
 * Login命令执行逻辑
 * 处理用户登录流程，支持OAuth和API Key两种方式
 * 参考CC源码 cc_code/backend/commands/login/login.tsx 实现
 */

import type { CommandContext, CommandResult } from '@modules/commands';
import {
  AuthorizationCodeFlow,
  GITHUB_AUTHORIZE_URL,
  GITHUB_TOKEN_URL,
  OAuthClient,
  createOAuthProviderStore,
  type OAuthAuthResult,
  type OAuthConfig,
  type OAuthProviderStore,
} from '@openliri/infra/oauth';
import { executePostLogin } from '@openliri/infra/system/auth/post-login';
import { getRuntimeConfig, configManager } from '@openliri/infra/config';
import {
  DEFAULT_OAUTH_REDIRECT_URI,
  GOOGLE_ACCOUNTS_BASE_URL,
  GOOGLE_API_BASE_URL,
  GOOGLE_OAUTH2_BASE_URL,
} from '@openliri/kernel';
import { GITHUB_API_BASE } from '@openliri/infra/constants';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('commands:login:login');

/**
 * 登录结果
 */
export interface LoginResult {
  success: boolean;
  message: string;
  token?: string;
  user?: {
    id: string;
    name: string;
    email?: string;
  };
}

/**
 * 登录参数
 */
interface LoginParams {
  token?: string;
  force?: boolean;
  provider?: string;
  useOAuth?: boolean;
}

/**
 * 执行登录
 */
export async function executeLogin(
  args: string,
  context: CommandContext
): Promise<CommandResult> {
  try {
    const params = parseLoginArgs(args);

    const existingToken = getRuntimeConfig<string>('auth.apiKey');

    if (existingToken && !params.force) {
      return {
        type: 'text',
        success: true,
        message: '已经登录。使用 --force 强制重新登录。',
        data: { alreadyLoggedIn: true },
      };
    }

    if (params.useOAuth) {
      return await executeOAuthLogin(params, context);
    }

    return await executeApiKeyLogin(params);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      type: 'error',
      success: false,
      message: `登录失败: ${errorMessage}`,
    };
  }
}

function writeToContext(context: CommandContext, text: string): void {
  const output = (context as { output?: { write?: (chunk: string) => void } })
    .output;
  if (output && typeof output.write === 'function') {
    output.write(text);
  } else {
    console.log(text);
  }
}

async function promptForCallbackUrl(context: CommandContext): Promise<string> {
  const repl = (
    context as {
      replReadline?: {
        question?: (prompt: string, cb: (answer: string) => void) => void;
      };
    }
  ).replReadline;
  if (repl && typeof repl.question === 'function') {
    return new Promise<string>((resolve) => {
      repl.question!('回调 URL: ', (answer) => resolve(answer.trim()));
    });
  }
  const readline = await import('node:readline');
  return new Promise<string>((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question('回调 URL: ', (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/**
 * 执行OAuth登录（Authorization Code + PKCE，单次授权码交换）
 */
async function executeOAuthLogin(
  params: LoginParams,
  context: CommandContext
): Promise<CommandResult> {
  const provider = (params.provider || 'github').trim().toLowerCase();
  const oauthConfig = resolveOAuthLoginConfig(provider);
  if (!oauthConfig) {
    return {
      type: 'error',
      success: false,
      message:
        `未配置或不支持 OAuth Provider: ${provider}\n` +
        '请设置 OAUTH_GITHUB_CLIENT_ID / OAUTH_GOOGLE_CLIENT_ID 等环境变量，或使用 --provider github|google',
    };
  }

  try {
    const redirectUri = oauthConfig.redirectUri || DEFAULT_OAUTH_REDIRECT_URI;
    const flow = new AuthorizationCodeFlow(oauthConfig);
    const { authorizeUrl, state, codeVerifier } = flow.getAuthorizationUrl({
      redirectUri,
      scopes: oauthConfig.scopes,
    });

    writeToContext(
      context,
      `请打开以下链接进行OAuth授权:\n  ${authorizeUrl}\n\n登录后请粘贴完整回调 URL: `
    );

    const callbackUrl = await promptForCallbackUrl(context);
    const tokens = await exchangeOAuthLoginCode({
      oauthConfig,
      flow,
      callbackUrl,
      expectedState: state,
      codeVerifier,
    });

    await executePostLogin(tokens, {
      onAuthChanged() {
        if (tokens.accessToken) {
          configManager.setEnv('LIRI_API_KEY', tokens.accessToken);
        }
      },
    });

    let name = provider;
    let email: string | undefined;
    let userId = 'oauth_user';
    try {
      const info = await new OAuthClient(oauthConfig).getUserInfo(
        tokens.accessToken
      );
      name = info.name || info.email || provider;
      email = info.email;
      userId = info.sub || 'oauth_user';
    } catch (error) {
      logger.warn('OAuth login: failed to fetch user profile', {
        provider,
        error: String(error),
      });
    }

    return {
      type: 'text',
      success: true,
      message: `OAuth登录成功: ${name}`,
      data: {
        success: true,
        message: 'OAuth登录成功',
        token: tokens.accessToken,
        user: { id: userId, name, email },
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      type: 'error',
      success: false,
      message: `OAuth 登录失败: ${message}`,
    };
  }
}

/**
 * 执行API Key登录
 */
async function executeApiKeyLogin(params: LoginParams): Promise<CommandResult> {
  const loginResult = await performLogin(params);

  if (loginResult.success) {
    if (loginResult.token) {
      configManager.setEnv('LIRI_API_KEY', loginResult.token);
    }

    return {
      type: 'text',
      success: true,
      message: `登录成功: ${loginResult.user?.name || 'Unknown'}`,
      data: loginResult,
    };
  }

  return {
    type: 'error',
    success: false,
    message: loginResult.message,
  };
}

/**
 * 解析登录参数
 */
function parseLoginArgs(args: string): LoginParams {
  const params: LoginParams = {};

  if (!args) return params;

  const parts = args.trim().split(/\s+/);

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];

    if (part === '--force' || part === '-f') {
      params.force = true;
    } else if (part === '--token' || part === '-t') {
      params.token = parts[++i];
    } else if (part === '--provider' || part === '-p') {
      params.provider = parts[++i];
    } else if (part === '--oauth' || part === '-o') {
      params.useOAuth = true;
    } else if (!params.token && !part.startsWith('-')) {
      params.token = part;
    }
  }

  return params;
}

/**
 * 执行登录验证
 * API Key 登录需要用户提供有效的 API Key，否则返回失败
 */
async function performLogin(params: LoginParams): Promise<LoginResult> {
  if (params.token) {
    return {
      success: true,
      message: '使用提供的API Key登录成功',
      token: params.token,
      user: {
        id: 'api_user_' + Date.now(),
        name: 'API User',
      },
    };
  }

  return {
    success: false,
    message:
      '请提供API Key或使用OAuth登录。\n\n用法:\n  /login <API_KEY>\n  /login --oauth',
  };
}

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
      ? GITHUB_AUTHORIZE_URL
      : `${GOOGLE_ACCOUNTS_BASE_URL}/o/oauth2/v2/auth`,
    tokenUrl: isGithub ? GITHUB_TOKEN_URL : `${GOOGLE_OAUTH2_BASE_URL}/token`,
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
