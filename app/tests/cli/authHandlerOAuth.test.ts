/**
 * auth login 授权码单次交换回归（issue #167）
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthorizationCodeFlow, oauthService } from '@openliri/infra/oauth';
import { createOAuthProviderStore } from '@openliri/infra/oauth/OAuthProviderStore';
import { AuthHandler } from '../../src/cli/handlers/authHandler.js';

const envKeys = [
  'OAUTH_ENCRYPTION_KEY',
  'OAUTH_GITHUB_CLIENT_ID',
  'OAUTH_GITHUB_CLIENT_SECRET',
  'OAUTH_GITHUB_REDIRECT_URI',
];
const envSnapshot = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of envKeys) {
    envSnapshot.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env['OAUTH_GITHUB_CLIENT_ID'] = 'gh-cid';
  process.env['OAUTH_GITHUB_CLIENT_SECRET'] = 'gh-secret';
  process.env['OAUTH_GITHUB_REDIRECT_URI'] = 'http://localhost/cb';
});

afterEach(() => {
  for (const key of envKeys) {
    const value = envSnapshot.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('AuthHandler OAuth 登录（issue #167）', () => {
  it('auth login 只调用一次授权码交换（不再先 flow.exchangeCode 再 authorize）', async () => {
    const originalGetAuthorizationUrl =
      AuthorizationCodeFlow.prototype.getAuthorizationUrl;
    let capturedState = '';
    let flowExchangeCalls = 0;

    const getUrlSpy = spyOn(
      AuthorizationCodeFlow.prototype,
      'getAuthorizationUrl'
    ).mockImplementation(function (
      this: AuthorizationCodeFlow,
      options?: Parameters<AuthorizationCodeFlow['getAuthorizationUrl']>[0]
    ) {
      const result = originalGetAuthorizationUrl.call(this, options);
      capturedState = result.state;
      return result;
    });
    const flowExchangeSpy = spyOn(
      AuthorizationCodeFlow.prototype,
      'exchangeCode'
    ).mockImplementation(async () => {
      flowExchangeCalls += 1;
      return {
        accessToken: 'should-not-be-used',
        refreshToken: 'unused',
        expiresAt: Date.now() + 60_000,
        tokenType: 'Bearer',
        scopes: [],
      };
    });
    const authorizeSpy = spyOn(oauthService, 'authorize').mockImplementation(
      async () => ({
        accessToken: 'at-from-authorize',
        refreshToken: 'rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        tokenType: 'Bearer',
        scopes: ['read:user'],
      })
    );

    try {
      const handler = new AuthHandler();
      (
        handler as unknown as { promptForInput: (m: string) => Promise<string> }
      ).promptForInput = async () =>
        `http://localhost/cb?code=code-1&state=${encodeURIComponent(capturedState)}`;

      await handler.handleLogin(['github']);

      expect(flowExchangeCalls).toBe(0);
      expect(flowExchangeSpy).not.toHaveBeenCalled();
      expect(authorizeSpy).toHaveBeenCalledTimes(1);
    } finally {
      getUrlSpy.mockRestore();
      flowExchangeSpy.mockRestore();
      authorizeSpy.mockRestore();
    }
  });

  it('AuthHandler 从 configured providerStore 注册 provider（issue #189）', () => {
    delete process.env['OAUTH_GITHUB_CLIENT_ID'];
    delete process.env['OAUTH_GITHUB_CLIENT_SECRET'];
    delete process.env['OAUTH_GITHUB_REDIRECT_URI'];
    process.env['OAUTH_ENCRYPTION_KEY'] =
      'test-key-1234567890abcdef1234567890abcdef';
    const dir = mkdtempSync(join(tmpdir(), 'liri-authhandler-cfg-'));
    const store = createOAuthProviderStore(join(dir, 'providers.json'));
    store.updateProvider('github', {
      clientId: 'cfg-cid',
      clientSecret: 'cfg-secret',
      redirectUri: 'http://localhost/cb2',
      scopes: ['read:user'],
    });
    const registerSpy = spyOn(oauthService, 'registerProvider');
    try {
      new AuthHandler({ providerStore: store } as never);
      const call = registerSpy.mock.calls.find(
        (entry) => entry[0] === 'github'
      );
      expect(call).toBeDefined();
      const provider = call![1] as unknown as {
        config: {
          clientId: string;
          clientSecret?: string;
          redirectUri: string;
        };
      };
      expect(provider.config.clientId).toBe('cfg-cid');
      expect(provider.config.clientSecret).toBe('cfg-secret');
      expect(provider.config.redirectUri).toBe('http://localhost/cb2');
    } finally {
      registerSpy.mockRestore();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // 忽略清理失败
      }
    }
  });
});
