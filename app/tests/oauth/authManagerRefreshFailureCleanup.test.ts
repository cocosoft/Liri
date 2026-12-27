/**
 * DefaultAuthManager 刷新达到最大重试后清理 TokenManager default 令牌（issue #1640）
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultAuthManager } from '@openliri/infra/system/auth/AuthManager';
import { oauthService } from '@openliri/infra/oauth';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';
import {
  createOAuthStorage,
  type OAuthStorage,
} from '@openliri/infra/oauth/services/OAuthStorage';

type TokenManagerInternals = { storage: OAuthStorage };
type AuthManagerInternals = { refreshRetryCount: number };

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-auth-manager-refresh-fail-'));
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

describe('DefaultAuthManager 刷新失败清理（issue #1640）', () => {
  it('达到最大重试后清理 TokenManager default 缓存与持久化令牌', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    const refreshSpy = spyOn(oauthService, 'refreshToken').mockRejectedValue(
      new Error('refresh failed')
    );
    const auth = new DefaultAuthManager();
    try {
      manager.clearAllTokens();
      auth.setOAuthTokens({
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: Date.now() + 1000,
        tokenType: 'Bearer',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(manager.getCachedToken('default')).toBeDefined();
      expect(await storage.loadToken('default')).not.toBeNull();

      (auth as unknown as AuthManagerInternals).refreshRetryCount = 2;
      await expect(auth.refreshIfNeeded()).rejects.toThrow(
        'Token refresh failed after maximum retries'
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(manager.getCachedToken('default')).toBeUndefined();
      expect(await storage.loadToken('default')).toBeNull();
      expect(await auth.getOAuthTokens()).toBeNull();
      expect(auth.isAuthenticated()).toBe(false);
    } finally {
      refreshSpy.mockRestore();
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
