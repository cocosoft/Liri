/**
 * OAuthService 磁盘令牌懒加载恢复回归（issue #1129）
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
let refreshCalls = 0;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-service-restore-'));
  refreshCalls = 0;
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
    refreshToken: async () => {
      refreshCalls += 1;
      throw new Error('should-not-refresh');
    },
    revokeToken: async () => {},
    getUserInfo: async () => ({ id: '1', username: 'u', email: '' }),
  } as unknown as OAuthProvider;
}

describe('OAuthService 磁盘令牌懒加载恢复（issue #1129）', () => {
  it('清空内存缓存后 getToken 从磁盘恢复有效令牌且不触发刷新', async () => {
    const service = new OAuthService();
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as Internals;
    const originalStorage = internals.storage;
    const storage = createOAuthStorage(join(root, 'tokens'));
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      await storage.saveToken('p', {
        accessToken: 'disk-at',
        refreshToken: 'disk-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: ['read', 'write'],
      });
      service.registerProvider('p', makeProvider('p'));

      const token = await service.getToken('p', ['read']);
      expect(token).not.toBeNull();
      expect(token?.accessToken).toBe('disk-at');
      expect(token?.scopes).toEqual(['read', 'write']);
      expect(refreshCalls).toBe(0);

      await storage.saveToken('expired-p', {
        accessToken: 'expired-at',
        refreshToken: '',
        expiresAt: Date.now() - 1000,
        scopes: ['read'],
      });
      manager.clearAllTokens();
      service.registerProvider('expired-p', makeProvider('expired-p'));
      expect(await service.getToken('expired-p', ['read'])).toBeNull();
      expect(refreshCalls).toBe(0);
    } finally {
      internals.refreshCallbacks.delete('p');
      internals.revokeCallbacks.delete('p');
      internals.refreshCallbacks.delete('expired-p');
      internals.revokeCallbacks.delete('expired-p');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
