/**
 * OAuthService.refreshToken 持久化令牌恢复回归（issue #1196）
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
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-refresh-restore-'));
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

function makeProvider(id: string): OAuthProvider {
  return {
    id,
    name: `Provider ${id}`,
    config: {} as never,
    authorize: async () => ({
      accessToken: 'auth',
      refreshToken: 'auth-rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['read'],
    }),
    refreshToken: async () => ({
      accessToken: 'new-at',
      refreshToken: 'new-rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: [],
    }),
    revokeToken: async () => {},
    getUserInfo: async () => ({ id: '1', username: 'u', email: '' }),
  } as unknown as OAuthProvider;
}

describe('OAuthService.refreshToken 磁盘恢复（issue #1196）', () => {
  it('重启/缓存清空后 refreshToken 恢复持久化令牌并刷新', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as Internals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      await storage.saveToken('p', {
        accessToken: 'disk-at',
        refreshToken: 'disk-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: ['read', 'write'],
      });
      const service = new OAuthService();
      service.registerProvider('p', makeProvider('p'));
      const refreshed = await service.refreshToken('p');
      expect(refreshed.accessToken).toBe('new-at');
      expect(refreshed.refreshToken).toBe('new-rt');
      expect(refreshed.scopes).toEqual(['read', 'write']);
      expect(manager.getCachedToken('p')?.accessToken).toBe('new-at');
      expect((await storage.loadToken('p'))?.accessToken).toBe('new-at');

      service.registerProvider('missing', makeProvider('missing'));
      await expect(service.refreshToken('missing')).rejects.toThrow(
        'No token found to refresh'
      );
    } finally {
      internals.refreshCallbacks.delete('p');
      internals.revokeCallbacks.delete('p');
      internals.refreshCallbacks.delete('missing');
      internals.revokeCallbacks.delete('missing');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
