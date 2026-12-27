/**
 * 认证处理器
 * 处理CLI中的认证相关命令，集成 OAuth 系统
 */

import chalk from 'chalk';
import * as readline from 'readline';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { ErrorCodes } from '@openliri/infra/error';
import {
  oauthService,
  createOAuthProviderStore,
  createGitHubOAuthProvider,
  createGoogleOAuthProvider,
  AuthorizationCodeFlow,
  type OAuthProviderRuntimeInfo,
  type OAuthProviderStore,
} from '@openliri/infra/oauth';
import type { OAuthConfig } from '@openliri/infra/oauth/types';
import {
  GOOGLE_ACCOUNTS_BASE_URL,
  GOOGLE_API_BASE_URL,
  GOOGLE_OAUTH2_BASE_URL,
} from '@openliri/kernel';
import { GITHUB_API_BASE } from '@openliri/infra/constants';
import { DEFAULT_OAUTH_REDIRECT_URI } from '@openliri/kernel';

const logger = getLogger('authHandler');

export interface AuthHandlerOptions {
  verbose?: boolean;
  /** 测试/多实例注入；缺省使用默认 providers.json 存储 */
  providerStore?: OAuthProviderStore;
}

export class AuthHandler {
  private options: AuthHandlerOptions;
  private readonly providerStore: OAuthProviderStore;

  constructor(options?: AuthHandlerOptions) {
    this.options = { verbose: false, ...options };
    this.providerStore = options?.providerStore ?? createOAuthProviderStore();
    this.registerBuiltinProviders();
  }

  /** 解析 provider 配置；单 provider 解密/读盘失败仅告警跳过，不影响其他 provider */
  private tryResolveProvider(id: string): OAuthProviderRuntimeInfo | null {
    try {
      return this.providerStore.resolveProvider(id);
    } catch (error) {
      logger.warn('解析 OAuth Provider 配置失败', {
        provider: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * 注册内置 OAuth Provider（env 优先，其次 configured providers.json）
   */
  private registerBuiltinProviders(): void {
    const github = this.tryResolveProvider('github');
    if (github?.clientId) {
      const redirectUri = github.redirectUri || DEFAULT_OAUTH_REDIRECT_URI;
      const provider = createGitHubOAuthProvider(
        github.clientId,
        github.clientSecret || '',
        redirectUri,
        github.scopes
      );
      oauthService.registerProvider('github', provider);
      logger.debug('GitHub OAuth provider registered');
    }

    const google = this.tryResolveProvider('google');
    if (google?.clientId) {
      const redirectUri = google.redirectUri || DEFAULT_OAUTH_REDIRECT_URI;
      const provider = createGoogleOAuthProvider(
        google.clientId,
        google.clientSecret || '',
        redirectUri,
        google.scopes
      );
      oauthService.registerProvider('google', provider);
      logger.debug('Google OAuth provider registered');
    }
  }

  /**
   * 处理登录命令
   * auth login <provider>
   */
  async handleLogin(args: string[]): Promise<void> {
    const provider = args[0] || (await this.promptForProvider());

    if (this.options.verbose) {
      logger.info('Starting OAuth login', { provider });
    }

    try {
      const providers = oauthService.listProviders();
      if (providers.length === 0) {
        console.log(chalk.yellow('⚠ 未配置任何 OAuth Provider'));
        console.log(chalk.gray('  请设置 OAUTH_GITHUB_CLIENT_ID 等环境变量'));
        return;
      }

      if (!providers.includes(provider)) {
        console.log(chalk.red('✕'), `未知的 Provider: ${provider}`);
        console.log(chalk.gray(`  可用 Provider: ${providers.join(', ')}`));
        return;
      }

      const resolved = this.tryResolveProvider(provider);
      if (!resolved?.clientId || !['github', 'google'].includes(provider)) {
        throw new Error(`未配置或不支持 OAuth Provider: ${provider}`);
      }
      const oauthConfig: OAuthConfig = {
        authorizeUrl:
          provider === 'github'
            ? 'https://github.com/login/oauth/authorize'
            : `${GOOGLE_ACCOUNTS_BASE_URL}/o/oauth2/v2/auth`,
        tokenUrl:
          provider === 'github'
            ? 'https://github.com/login/oauth/access_token'
            : `${GOOGLE_OAUTH2_BASE_URL}/token`,
        profileUrl:
          provider === 'github'
            ? `${GITHUB_API_BASE}/user`
            : `${GOOGLE_API_BASE_URL}/oauth2/v3/userinfo`,
        clientId: resolved.clientId,
        ...(resolved.clientSecret ? { clientSecret: resolved.clientSecret } : {}),
        redirectUri: resolved.redirectUri || DEFAULT_OAUTH_REDIRECT_URI,
        scopes:
          resolved.scopes?.length
            ? resolved.scopes
            : provider === 'github'
              ? ['read:user', 'user:email']
              : ['openid', 'email', 'profile'],
      };

      const flow = new AuthorizationCodeFlow(oauthConfig);
      const { authorizeUrl, state, codeVerifier } = flow.getAuthorizationUrl({
        redirectUri: oauthConfig.redirectUri,
        scopes: oauthConfig.scopes,
      });

      console.log(`\n${chalk.cyan('?')} 请访问以下 URL 进行授权:`);
      console.log(`  ${chalk.blue(authorizeUrl)}\n`);
      console.log(`${chalk.gray('授权完成后，将完整的回调 URL 粘贴到此处:')}`);

      const callbackUrl = await this.promptForInput('回调 URL');

      const parsed = flow.parseCallback(callbackUrl);
      flow.verifyState(state, parsed.state);

      // 一次性授权码只交换一次：由已注册 provider 完成换 token + 缓存持久化
      const result = await oauthService.authorize(provider, {
        code: parsed.code,
        codeVerifier,
        redirectUri: oauthConfig.redirectUri,
      });

      console.log(chalk.green('✓'), `${provider} 登录成功`);
      if (this.options.verbose) {
        console.log(
          chalk.gray(
            `  Token 过期时间: ${new Date(result.expiresAt).toLocaleString()}`
          )
        );
      }

      logger.info('OAuth login successful', { provider });
    } catch (error) {
      logger.error('OAuth login failed', { error, provider });
      const message = error instanceof Error ? error.message : '未知错误';
      console.log(chalk.red('✕'), `登录失败: ${message}`);
      throw AppError.fromCode(ErrorCodes.EXECUTION_FAILED, {
        category: ErrorCategory.EXECUTION,
        cause: error instanceof Error ? error : undefined,
        context: { provider },
      });
    }
  }

  private async ensurePersistedTokensLoaded(): Promise<void> {
    try {
      await oauthService.loadPersistedTokens();
    } catch (error) {
      logger.warn('加载持久化 OAuth 令牌失败，继续使用内存状态', { error });
    }
  }

  /**
   * 处理登出命令
   */
  async handleLogout(args: string[]): Promise<void> {
    const provider = args[0];

    if (this.options.verbose) {
      logger.info('Logging out', { provider });
    }

    try {
      if (provider) {
        await oauthService.revokeToken(provider);
        console.log(chalk.green('✓'), `${provider} 登出成功`);
      } else {
        const statuses = oauthService.listProviders();
        if (statuses.length === 0) {
          console.log(
            chalk.yellow('⚠ 没有已注册的 Provider，清理本地持久化 OAuth 令牌')
          );
        }
        await oauthService.revokeAll();
        console.log(chalk.green('✓'), '所有账号已登出');
      }

      logger.info('Logout successful', { provider });
    } catch (error) {
      logger.error('Logout failed', { error });
      console.log(chalk.red('✕'), '登出失败');
      throw AppError.fromCode(ErrorCodes.EXECUTION_FAILED, {
        category: ErrorCategory.EXECUTION,
        cause: error instanceof Error ? error : undefined,
      });
    }
  }

  /**
   * 处理状态检查命令
   */
  async handleStatus(): Promise<void> {
    await this.ensurePersistedTokensLoaded();
    const providers = oauthService.listProviders();

    if (providers.length === 0) {
      console.log(chalk.yellow('⚠ 未配置任何 OAuth Provider'));
      return;
    }

    console.log(chalk.bold('\nOAuth Provider 状态:\n'));

    for (const provider of providers) {
      const status = oauthService.getTokenStatus(provider);

      if (status.exists && !status.expired) {
        const expiresIn = status.expiresIn
          ? Math.floor(status.expiresIn / 1000 / 60)
          : 0;
        console.log(`  ${chalk.green('✓')} ${provider} - 已授权`);
        console.log(
          chalk.gray(
            `    过期时间: ${status.expiresAt ? new Date(status.expiresAt).toLocaleString() : '未知'}`
          )
        );
        console.log(chalk.gray(`    剩余: ${expiresIn} 分钟`));
        if (status.refreshInProgress) {
          console.log(chalk.gray(`    状态: 正在刷新 Token...`));
        }
      } else if (status.exists && status.expired) {
        console.log(`  ${chalk.yellow('⚠')} ${provider} - Token 已过期`);
        console.log(chalk.gray(`    使用 "auth login ${provider}" 重新授权`));
      } else {
        console.log(`  ${chalk.red('✕')} ${provider} - 未授权`);
        console.log(chalk.gray(`    使用 "auth login ${provider}" 授权`));
      }
      console.log('');
    }
  }

  /**
   * 处理 Provider 列表命令
   */
  async handleList(): Promise<void> {
    await this.ensurePersistedTokensLoaded();
    const providers = oauthService.listProviders();

    if (providers.length === 0) {
      console.log(chalk.yellow('⚠ 未配置任何 OAuth Provider'));
      console.log(chalk.gray('  请设置以下环境变量:'));
      console.log(chalk.gray('    OAUTH_GITHUB_CLIENT_ID'));
      console.log(chalk.gray('    OAUTH_GITHUB_CLIENT_SECRET'));
      console.log(chalk.gray('    OAUTH_GOOGLE_CLIENT_ID'));
      console.log(chalk.gray('    OAUTH_GOOGLE_CLIENT_SECRET'));
      return;
    }

    console.log(chalk.bold('\n已配置的 OAuth Provider:\n'));
    for (const provider of providers) {
      const status = oauthService.getTokenStatus(provider);
      const statusIcon =
        status.exists && !status.expired
          ? chalk.green('✓ 已授权')
          : status.exists
            ? chalk.yellow('⚠ 已过期')
            : chalk.red('✕ 未授权');
      console.log(`  ${statusIcon} ${provider}`);
    }
    console.log('');
  }

  /**
   * 处理刷新 Token 命令
   */
  async handleRefresh(): Promise<void> {
    await this.ensurePersistedTokensLoaded();
    const providers = oauthService.listProviders();

    if (providers.length === 0) {
      console.log(chalk.yellow('⚠ 未配置任何 OAuth Provider'));
      return;
    }

    console.log(chalk.bold('\n正在刷新 OAuth Token...\n'));
    let successCount = 0;
    let failCount = 0;

    for (const provider of providers) {
      const status = oauthService.getTokenStatus(provider);
      if (!status.exists) {
        console.log(`  ${chalk.yellow('⚠')} ${provider} - 未授权，跳过`);
        continue;
      }

      try {
        await oauthService.refreshToken(provider);
        console.log(`  ${chalk.green('✓')} ${provider} - Token 刷新成功`);
        successCount++;
      } catch (error) {
        console.log(`  ${chalk.red('✕')} ${provider} - Token 刷新失败`);
        logger.error('Token refresh failed', { provider, error });
        failCount++;
      }
    }

    console.log('');
    console.log(
      chalk.bold(`刷新完成: ${successCount} 成功, ${failCount} 失败`)
    );
  }

  /**
   * 提示选择 Provider
   */
  private async promptForProvider(): Promise<string> {
    const providers = oauthService.listProviders();
    if (providers.length === 0) {
      return '';
    }
    if (providers.length === 1) {
      return providers[0];
    }

    return new Promise((resolve) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      console.log('可用的 Provider:');
      providers.forEach((p, i) => console.log(`  ${i + 1}. ${p}`));
      rl.question('请选择 Provider: ', (answer: string) => {
        rl.close();
        const idx = parseInt(answer, 10) - 1;
        if (idx >= 0 && idx < providers.length) {
          resolve(providers[idx]);
        } else if (providers.includes(answer)) {
          resolve(answer);
        } else {
          resolve(providers[0]);
        }
      });
    });
  }

  /**
   * 提示输入
   */
  private async promptForInput(message: string): Promise<string> {
    return new Promise((resolve) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      rl.question(`${message}: `, (answer: string) => {
        rl.close();
        resolve(answer);
      });
    });
  }
}

/**
 * 创建认证处理器
 */
export function createAuthHandler(options?: AuthHandlerOptions): AuthHandler {
  return new AuthHandler(options);
}
