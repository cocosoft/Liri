/**
 * TokenManager.getToken 持久化令牌恢复回归（issue #1233）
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
  root = mkdtempSync(join(tmpdir(), 'liri-token-get-restore-'));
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

describe('TokenManager.getToken 磁盘恢复（issue #1233）', () => {
  it('有效磁盘令牌直接返回不刷新；过期磁盘令牌刷新时使用持久化 refreshToken', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      await storage.saveToken('p', {
        accessToken: 'disk-at',
        refreshToken: 'disk-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: ['read'],
      });
      manager.clearAllTokens();
      let refreshCalled = 0;
      const token = await manager.getToken('p', async () => {
        refreshCalled += 1;
        return {
          accessToken: 'refreshed-at',
          refreshToken: 'refreshed-rt',
          expiresAt: Date.now() + 60 * 60 * 1000,
          scopes: ['read'],
        };
      });
      expect(token).toBe('disk-at');
      expect(refreshCalled).toBe(0);

      await storage.saveToken('p-exp', {
        accessToken: 'expired-at',
        refreshToken: 'disk-rt-exp',
        expiresAt: Date.now() - 1000,
        scopes: ['read'],
      });
      manager.clearAllTokens();
      let capturedRefreshToken = '';
      const refreshed = await manager.getToken('p-exp', async (rt) => {
        capturedRefreshToken = rt;
        return {
          accessToken: 'new-at',
          refreshToken: 'new-rt',
          expiresAt: Date.now() + 60 * 60 * 1000,
          scopes: ['read'],
        };
      });
      expect(capturedRefreshToken).toBe('disk-rt-exp');
      expect(refreshed).toBe('new-at');

      manager.clearAllTokens();
      let initialToken = '';
      const initial = await manager.getToken('brand-new', async (rt) => {
        initialToken = rt;
        return {
          accessToken: 'initial-at',
          refreshToken: 'initial-rt',
          expiresAt: Date.now() + 60 * 60 * 1000,
          scopes: ['read'],
        };
      });
      expect(initialToken).toBe('');
      expect(initial).toBe('initial-at');
    } finally {
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
