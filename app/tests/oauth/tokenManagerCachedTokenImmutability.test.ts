/**
 * TokenManager.getCachedToken 不可变拷贝回归（issue #1609）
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

type TokenManagerInternals = { storage: OAuthStorage };

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-token-cached-immutable-'));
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

describe('TokenManager.getCachedToken 引用隔离（issue #1609）', () => {
  it('修改 getCachedToken 返回值不影响内部缓存与 getToken', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      const expiresAt = Date.now() + 60 * 60 * 1000;
      await manager.cacheToken('p', {
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt,
        scopes: ['read', 'write'],
      });
      const cached = manager.getCachedToken('p');
      if (!cached) throw new Error('cached token missing');
      cached.accessToken = 'evil';
      cached.expiresAt = 1;
      cached.scopes?.push('admin');

      const again = manager.getCachedToken('p');
      expect(again?.accessToken).toBe('at');
      expect(again?.expiresAt).toBe(expiresAt);
      expect(again?.scopes).toEqual(['read', 'write']);

      const token = await manager.getToken('p', async () => {
        throw new Error('should-not-refresh');
      });
      expect(token).toBe('at');
      expect(manager.getCachedToken('missing')).toBeUndefined();
    } finally {
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
