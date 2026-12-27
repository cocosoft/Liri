/**
 * TokenManager 刷新重试隔离与磁盘清理回归（issue #1034）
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

type TokenManagerInternals = {
  storage: OAuthStorage;
  config: {
    refreshBufferMs: number;
    maxRetries: number;
    retryBaseDelayMs: number;
    maxRetryDelayMs: number;
  };
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-token-refresh-failure-'));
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

describe('TokenManager 刷新重试隔离与磁盘清理（issue #1034）', () => {
  it('跨 key 重试计数独立，达上限时清理内存与持久化 token', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    const originalConfig = { ...internals.config };
    internals.storage = storage;
    internals.config.maxRetries = 2;
    internals.config.retryBaseDelayMs = 1;
    internals.config.maxRetryDelayMs = 2;
    try {
      manager.clearAllTokens();
      await manager.cacheToken('a', {
        accessToken: 'old-a',
        refreshToken: 'rt-a',
        expiresAt: Date.now() + 1000,
        scopes: ['read'],
      });
      let attemptsA = 0;
      await expect(
        manager.getToken('a', async () => {
          attemptsA += 1;
          throw new Error('fail-a');
        })
      ).rejects.toThrow('Token refresh failed');
      expect(attemptsA).toBe(2);
      expect(manager.getCachedToken('a')).toBeUndefined();
      expect(await storage.loadToken('a')).toBeNull();

      await manager.cacheToken('b', {
        accessToken: 'old-b',
        refreshToken: 'rt-b',
        expiresAt: Date.now() + 1000,
        scopes: ['read'],
      });
      let attemptsB = 0;
      await expect(
        manager.getToken('b', async () => {
          attemptsB += 1;
          throw new Error('fail-b');
        })
      ).rejects.toThrow('Token refresh failed');
      expect(attemptsB).toBe(2);
      expect(manager.getCachedToken('b')).toBeUndefined();
      expect(await storage.loadToken('b')).toBeNull();
    } finally {
      internals.storage = originalStorage;
      Object.assign(internals.config, originalConfig);
      manager.clearAllTokens();
    }
  });

  it('刷新成功路径仍缓存并返回新 accessToken', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      const token = await manager.getToken('c', async () => ({
        accessToken: 'new-c',
        refreshToken: 'rt-c',
        expiresAt: Date.now() + 60 * 60 * 1000,
      }));
      expect(token).toBe('new-c');
      expect(manager.getCachedToken('c')?.accessToken).toBe('new-c');
    } finally {
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
