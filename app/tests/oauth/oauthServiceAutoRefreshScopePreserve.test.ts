/**
 * OAuthService 自动刷新回调 scopes 保留回归（issue #1195）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OAuthProvider } from '@openliri/infra/oauth';
import { OAuthService } from '@openliri/infra/oauth/services/OAuthService';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';
import {
  createOAuthStorage,
  type OAuthStorage,
} from '@openliri/infra/oauth/services/OAuthStorage';

type Internals = {
  storage: OAuthStorage;
  refreshCallbacks: Map<
    string,
    (refreshToken: string) => Promise<{ scopes?: string[] }>
  >;
  revokeCallbacks: Map<string, unknown>;
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-auto-scopes-'));
});

afterEach(() => {
  if (originalKey === undefined) delete process.env['OAUTH_ENCRYPTION_KEY'];
  else process.env['OAUTH_ENCRYPTION_KEY'] = originalKey;
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

function makeProvider(
  refreshScopes: string[] | undefined
): OAuthProvider {
  return {
    id: 'p',
    name: 'Provider P',
    config: {} as never,
    authorize: async () => ({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['read'],
    }),
    refreshToken: async () => ({
      accessToken: 'new-at',
      refreshToken: 'new-rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      ...(refreshScopes === undefined ? {} : { scopes: refreshScopes }),
    }),
    revokeToken: async () => {},
    getUserInfo: async () => ({ id: '1', username: 'u', email: '' }),
  } as unknown as OAuthProvider;
}

describe('OAuthService 自动刷新回调 scopes 保留（issue #1195）', () => {
  it('注册刷新回调在 scopes 空/缺失时保留已有缓存 scopes，非空覆盖', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as Internals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      for (const scopes of [[], undefined]) {
        manager.clearAllTokens();
        const service = new OAuthService();
        service.registerProvider('p', makeProvider(scopes));
        await manager.cacheToken('p', {
          accessToken: 'old-at',
          refreshToken: 'old-rt',
          expiresAt: Date.now() + 60 * 60 * 1000,
          scopes: ['read', 'write'],
        });
        const callback = internals.refreshCallbacks.get('p');
        if (!callback) throw new Error('refresh callback missing');
        const result = await callback('old-rt');
        expect(result.scopes).toEqual(['read', 'write']);
      }

      manager.clearAllTokens();
      const service = new OAuthService();
      service.registerProvider('p', makeProvider(['read', 'admin']));
      await manager.cacheToken('p', {
        accessToken: 'old-at',
        refreshToken: 'old-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: ['read'],
      });
      const callback = internals.refreshCallbacks.get('p');
      if (!callback) throw new Error('refresh callback missing');
      const result = await callback('old-rt');
      expect(result.scopes).toEqual(['read', 'admin']);
    } finally {
      internals.refreshCallbacks.delete('p');
      internals.revokeCallbacks.delete('p');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
