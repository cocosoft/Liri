/**
 * TokenManager.revokeAll 清理未加载持久化令牌回归（issue #920）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createOAuthStorage,
  type OAuthStorage,
} from '@openliri/infra/oauth/services/OAuthStorage';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';

type TokenManagerInternals = {
  storage: OAuthStorage;
  revokeCallbacks: Map<string, (accessToken?: string) => Promise<void>>;
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-token-revoke-all-'));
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

describe('TokenManager.revokeAll 持久化清理（issue #920）', () => {
  it('清理磁盘-only 令牌并保留内存令牌远端撤销回调', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      let revokedToken: string | undefined;
      let revokedCount = 0;
      internals.revokeCallbacks.set('mem-key', async (accessToken) => {
        revokedCount += 1;
        revokedToken = accessToken;
      });

      const expiresAt = Date.now() + 60 * 60 * 1000;
      await storage.saveToken('disk-only', {
        accessToken: 'disk-at',
        refreshToken: 'disk-rt',
        expiresAt,
      });
      await manager.cacheToken('mem-key', {
        accessToken: 'mem-at',
        refreshToken: 'mem-rt',
        expiresAt,
      });

      await manager.revokeAll();

      expect(await storage.loadToken('disk-only')).toBeNull();
      expect(await storage.loadToken('mem-key')).toBeNull();
      expect(manager.getCachedToken('mem-key')).toBeUndefined();
      expect(revokedCount).toBe(1);
      expect(revokedToken).toBe('mem-at');
    } finally {
      internals.revokeCallbacks.delete('mem-key');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
