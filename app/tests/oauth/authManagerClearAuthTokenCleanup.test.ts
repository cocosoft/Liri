/**
 * DefaultAuthManager.clearAuth 令牌清理回归（issue #1086）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultAuthManager } from '@openliri/infra/system/auth/AuthManager';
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
  root = mkdtempSync(join(tmpdir(), 'liri-auth-manager-clear-'));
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

describe('DefaultAuthManager.clearAuth 令牌清理（issue #1086）', () => {
  it('clearAuth 清除 TokenManager 内存与持久化 default 令牌', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      const auth = new DefaultAuthManager();
      auth.setOAuthTokens({
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        tokenType: 'Bearer',
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(manager.getCachedToken('default')).toBeDefined();
      expect(await storage.loadToken('default')).not.toBeNull();
      expect(auth.isAuthenticated()).toBe(true);

      auth.clearAuth();
      expect(manager.getCachedToken('default')).toBeUndefined();
      expect(auth.isAuthenticated()).toBe(false);
      expect(await auth.getOAuthTokens()).toBeNull();

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(await storage.loadToken('default')).toBeNull();
    } finally {
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
