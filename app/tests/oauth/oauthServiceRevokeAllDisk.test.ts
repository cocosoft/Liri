/**
 * OAuthService.revokeAll 磁盘清理回归（issue #1016）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAuthService } from '@openliri/infra/oauth/services/OAuthService';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';
import {
  createOAuthStorage,
  type OAuthStorage,
} from '@openliri/infra/oauth/services/OAuthStorage';

type TokenManagerInternals = {
  storage: OAuthStorage;
  revokeCallbacks: Map<string, (accessToken?: string) => Promise<void>>;
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-service-revoke-all-'));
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

describe('OAuthService.revokeAll 磁盘清理（issue #1016）', () => {
  it('内存缓存为空时仍清理磁盘-only 令牌，并保留内存撤销回调', async () => {
    const service = new OAuthService();
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    const storage = createOAuthStorage(join(root, 'tokens'));
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      await storage.saveToken('disk-only', {
        accessToken: 'disk-at',
        refreshToken: 'disk-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
      });

      await service.revokeAll();
      expect(await storage.loadToken('disk-only')).toBeNull();

      let revokedCount = 0;
      internals.revokeCallbacks.set('mem-key', async () => {
        revokedCount += 1;
      });
      await manager.cacheToken('mem-key', {
        accessToken: 'mem-at',
        refreshToken: 'mem-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
      });
      await service.revokeAll();
      expect(revokedCount).toBe(1);
      expect(manager.getCachedToken('mem-key')).toBeUndefined();
    } finally {
      internals.revokeCallbacks.delete('mem-key');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
