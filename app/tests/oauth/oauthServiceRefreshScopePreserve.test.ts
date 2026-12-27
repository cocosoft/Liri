/**
 * OAuthService 刷新 scopes 保留回归（issue #1033）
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
  refreshCallbacks: Map<string, unknown>;
  revokeCallbacks: Map<string, unknown>;
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-service-scopes-'));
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
      accessToken: 'auth-at',
      refreshToken: 'auth-rt',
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

describe('OAuthService 刷新 scopes 保留（issue #1033）', () => {
  it('刷新响应 scopes 为空数组或缺失时保留缓存 scopes', async () => {
    for (const scopes of [[], undefined]) {
      const service = new OAuthService();
      const manager = TokenManager.getInstance();
      const internals = manager as unknown as Internals;
      const originalStorage = internals.storage;
      const storage = createOAuthStorage(join(root, 'tokens'));
      internals.storage = storage;
      try {
        manager.clearAllTokens();
        service.registerProvider('p', makeProvider(scopes));
        await manager.cacheToken('p', {
          accessToken: 'old-at',
          refreshToken: 'old-rt',
          expiresAt: Date.now() + 30_000,
          scopes: ['read', 'write'],
        });

        const refreshed = await service.getToken('p', ['read']);
        expect(refreshed).not.toBeNull();
        expect(refreshed?.scopes).toEqual(['read', 'write']);
        expect(manager.getCachedToken('p')?.scopes).toEqual([
          'read',
          'write',
        ]);

        const manual = await service.refreshToken('p');
        expect(manual.scopes).toEqual(['read', 'write']);
        expect(manager.getCachedToken('p')?.scopes).toEqual([
          'read',
          'write',
        ]);
      } finally {
        internals.refreshCallbacks.delete('p');
        internals.revokeCallbacks.delete('p');
        internals.storage = originalStorage;
        manager.clearAllTokens();
      }
    }
  });

  it('刷新响应返回非空 scopes 时正常覆盖', async () => {
    const service = new OAuthService();
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as Internals;
    const originalStorage = internals.storage;
    const storage = createOAuthStorage(join(root, 'tokens'));
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      service.registerProvider(
        'p',
        makeProvider(['read', 'write', 'admin'])
      );
      await manager.cacheToken('p', {
        accessToken: 'old-at',
        refreshToken: 'old-rt',
        expiresAt: Date.now() + 30_000,
        scopes: ['read', 'write'],
      });

      const refreshed = await service.refreshToken('p');
      expect(refreshed.scopes).toEqual(['read', 'write', 'admin']);
      expect(manager.getCachedToken('p')?.scopes).toEqual([
        'read',
        'write',
        'admin',
      ]);
    } finally {
      internals.refreshCallbacks.delete('p');
      internals.revokeCallbacks.delete('p');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
