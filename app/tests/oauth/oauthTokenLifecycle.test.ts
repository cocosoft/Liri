/**
 * OAuth 令牌生命周期回归（issue #154）
 *
 * 锁四件事：
 * ① OAuthService.getToken 对过期令牌调用 provider.refreshToken 并回写缓存；
 * ② 有效令牌不触发刷新；无 refreshToken 且过期返回 null；
 * ③ OAuthService.revokeToken 把缓存 accessToken 传给 provider.revokeToken；
 * ④ BaseOAuthProvider.revokeToken 发送真实 token，空令牌不发请求。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OAuthService, TokenManager } from '@openliri/infra/oauth';
import { BaseOAuthProvider } from '@openliri/infra/oauth/providers/BaseOAuthProvider';

function installFakeStorage(manager: TokenManager): void {
  const fakeStorage = {
    saveToken: async () => {},
    loadToken: async () => null,
    deleteToken: async () => {},
    deleteAllTokens: async () => {},
    listKeys: async () => [],
  };
  (manager as unknown as { storage: typeof fakeStorage }).storage = fakeStorage;
}

beforeEach(() => {
  const manager = TokenManager.getInstance();
  manager.reset();
  installFakeStorage(manager);
});

afterEach(() => {
  TokenManager.getInstance().reset();
});

function makeProvider(
  overrides: {
    refreshToken?: (refreshToken: string) => Promise<unknown>;
    revokeToken?: (accessToken?: string) => Promise<void>;
  } = {}
) {
  return {
    id: 'p',
    name: 'Provider',
    config: {
      authorizeUrl: 'https://example.test/auth',
      tokenUrl: 'https://example.test/token',
      clientId: 'cid',
      redirectUri: 'http://localhost/cb',
      scopes: ['read'],
    },
    authorize: async () => {
      throw new Error('unused');
    },
    refreshToken: async (refreshToken: string) => {
      if (overrides.refreshToken) return overrides.refreshToken(refreshToken);
      throw new Error('unexpected refresh');
    },
    revokeToken: async (accessToken?: string) => {
      if (overrides.revokeToken) return overrides.revokeToken(accessToken);
    },
    getUserInfo: async () => ({ id: 'user' }),
  };
}

describe('OAuthService.getToken 自动刷新（issue #154）', () => {
  it('过期令牌触发 refreshToken 并回写缓存', async () => {
    const service = new OAuthService();
    const refreshCalls: string[] = [];
    service.registerProvider(
      'p',
      makeProvider({
        refreshToken: async (refreshToken) => {
          refreshCalls.push(refreshToken);
          return {
            accessToken: 'new-access',
            refreshToken: 'new-refresh',
            expiresAt: Date.now() + 60 * 60 * 1000,
            tokenType: 'Bearer',
            scopes: ['read'],
          };
        },
      }) as never
    );
    const manager = TokenManager.getInstance();
    await manager.cacheToken('p', {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresAt: Date.now() - 1000,
      scopes: ['read'],
    });

    const token = await service.getToken('p');

    expect(refreshCalls).toEqual(['old-refresh']);
    expect(token?.accessToken).toBe('new-access');
    expect(manager.getCachedToken('p')?.accessToken).toBe('new-access');
  });

  it('有效令牌不触发刷新', async () => {
    const service = new OAuthService();
    let refreshCalls = 0;
    service.registerProvider(
      'p',
      makeProvider({
        refreshToken: async () => {
          refreshCalls += 1;
          throw new Error('should not refresh');
        },
      }) as never
    );
    const manager = TokenManager.getInstance();
    await manager.cacheToken('p', {
      accessToken: 'valid-access',
      refreshToken: 'valid-refresh',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['read'],
    });

    const token = await service.getToken('p');

    expect(refreshCalls).toBe(0);
    expect(token?.accessToken).toBe('valid-access');
  });

  it('无 refreshToken 且过期返回 null', async () => {
    const service = new OAuthService();
    service.registerProvider(
      'p',
      makeProvider({
        refreshToken: async () => {
          throw new Error('should not refresh');
        },
      }) as never
    );
    const manager = TokenManager.getInstance();
    await manager.cacheToken('p', {
      accessToken: 'expired-access',
      refreshToken: '',
      expiresAt: Date.now() - 1000,
      scopes: [],
    });

    expect(await service.getToken('p')).toBeNull();
  });

  it('请求 scope 超出缓存范围返回 null 且不触发刷新（issue #203）', async () => {
    const service = new OAuthService();
    let refreshCalls = 0;
    service.registerProvider(
      'p-scope',
      makeProvider({
        refreshToken: async () => {
          refreshCalls += 1;
          throw new Error('should not refresh');
        },
      }) as never
    );
    const manager = TokenManager.getInstance();
    await manager.cacheToken('p-scope', {
      accessToken: 'read-only',
      refreshToken: 'rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['read'],
    });

    expect((await service.getToken('p-scope'))?.accessToken).toBe('read-only');
    expect((await service.getToken('p-scope', ['read']))?.accessToken).toBe(
      'read-only'
    );
    expect(await service.getToken('p-scope', ['read', 'write'])).toBeNull();
    expect(refreshCalls).toBe(0);
  });

  it('刷新后的 scopes 不满足请求时返回 null（issue #203）', async () => {
    const service = new OAuthService();
    let refreshCalls = 0;
    service.registerProvider(
      'p-scope-refresh',
      makeProvider({
        refreshToken: async () => {
          refreshCalls += 1;
          return {
            accessToken: 'write-token',
            refreshToken: 'rt2',
            expiresAt: Date.now() + 60 * 60 * 1000,
            tokenType: 'Bearer',
            scopes: ['write'],
          };
        },
      }) as never
    );
    const manager = TokenManager.getInstance();
    await manager.cacheToken('p-scope-refresh', {
      accessToken: 'old-read',
      refreshToken: 'rt',
      expiresAt: Date.now() - 1000,
      scopes: ['read'],
    });

    expect(await service.getToken('p-scope-refresh', ['read'])).toBeNull();
    expect(refreshCalls).toBe(1);
    expect(manager.getCachedToken('p-scope-refresh')?.accessToken).toBe(
      'write-token'
    );
    expect(
      (await service.getToken('p-scope-refresh', ['write']))?.accessToken
    ).toBe('write-token');
  });
});

describe('OAuth 撤销令牌透传（issue #154）', () => {
  it('OAuthService.revokeToken 将缓存 accessToken 传给 provider.revokeToken', async () => {
    const service = new OAuthService();
    const revoked: Array<string | undefined> = [];
    service.registerProvider(
      'p',
      makeProvider({
        revokeToken: async (accessToken) => {
          revoked.push(accessToken);
        },
      }) as never
    );
    const manager = TokenManager.getInstance();
    await manager.cacheToken('p', {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: [],
    });

    await service.revokeToken('p');

    expect(revoked).toEqual(['access-1']);
    expect(manager.getCachedToken('p')).toBeUndefined();
  });

  it('BaseOAuthProvider.revokeToken 发送真实 token；空 token 不发请求', async () => {
    class TestProvider extends BaseOAuthProvider {
      readonly id = 'test';
      readonly name = 'Test';
      constructor(authorizeUrl: string, tokenUrl: string, profileUrl: string) {
        super(
          authorizeUrl,
          tokenUrl,
          profileUrl,
          'cid',
          'secret',
          'http://localhost/cb',
          ['read']
        );
      }
      protected parseUserInfo(raw: Record<string, unknown>) {
        return { id: String(raw['id'] ?? '') };
      }
    }

    const captured: Array<{ url: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured.push({
          url: req.url ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const provider = new TestProvider(
        `${baseUrl}/authorize`,
        `${baseUrl}/token`,
        `${baseUrl}/profile`
      );

      await provider.revokeToken('tok-123');
      expect(captured).toHaveLength(1);
      expect(captured[0]!.url).toBe('/revoke');
      const params = new URLSearchParams(captured[0]!.body);
      expect(params.get('token')).toBe('tok-123');
      expect(params.get('token_type_hint')).toBe('access_token');

      await provider.revokeToken();
      await provider.revokeToken('   ');
      expect(captured).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
