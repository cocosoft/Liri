/**
 * TokenManager 撤销加载持久化令牌远端撤销回归（issue #1147）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';
import {
  createOAuthStorage,
  type OAuthStorage,
} from '@openliri/infra/oauth/services/OAuthStorage';

type Internals = {
  storage: OAuthStorage;
  revokeCallbacks: Map<string, (accessToken?: string) => Promise<void>>;
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-token-revoke-remote-'));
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

describe('TokenManager 撤销加载持久化令牌（issue #1147）', () => {
  it('缓存为空时 revokeToken/revokeAll 用持久化 accessToken 触发远端撤销', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as Internals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      let captured: string | undefined;
      internals.revokeCallbacks.set('disk-key', async (accessToken) => {
        captured = accessToken;
      });
      await storage.saveToken('disk-key', {
        accessToken: 'disk-at',
        refreshToken: 'disk-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: ['read'],
      });
      await manager.revokeToken('disk-key');
      expect(captured).toBe('disk-at');
      expect(await storage.loadToken('disk-key')).toBeNull();

      internals.revokeCallbacks.set('disk-two', async (accessToken) => {
        captured = accessToken;
      });
      await storage.saveToken('disk-two', {
        accessToken: 'disk-two-at',
        refreshToken: 'disk-two-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: ['read'],
      });
      manager.clearAllTokens();
      captured = undefined;
      await manager.revokeAll();
      expect(captured).toBe('disk-two-at');
      expect(await storage.loadToken('disk-two')).toBeNull();
      expect(manager.getCachedToken('disk-two')).toBeUndefined();
    } finally {
      internals.revokeCallbacks.delete('disk-key');
      internals.revokeCallbacks.delete('disk-two');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
