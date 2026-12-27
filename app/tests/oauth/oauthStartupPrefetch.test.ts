/**
 * OAuthStartup 预加载写入 TokenManager 回归（issue #1105）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAuthStartupManager } from '@openliri/infra/oauth/services/OAuthStartup';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';
import {
  createOAuthStorage,
  type OAuthStorage,
} from '@openliri/infra/oauth/services/OAuthStorage';

type TokenManagerInternals = { storage: OAuthStorage };
type StartupInternals = { storage: OAuthStorage };

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-startup-'));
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

describe('OAuthStartup 预加载写入 TokenManager（issue #1105）', () => {
  it('prefetch 加载未过期 token 到 TokenManager 缓存并计数', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      await storage.saveToken('active', {
        accessToken: 'active-at',
        refreshToken: 'active-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: ['read'],
      });
      await storage.saveToken('expired', {
        accessToken: 'expired-at',
        refreshToken: 'expired-rt',
        expiresAt: Date.now() - 1000,
        scopes: ['read'],
      });

      const startup = new OAuthStartupManager({
        enablePrefetch: true,
        enableApiPreconnect: false,
      });
      (startup as unknown as StartupInternals).storage = storage;
      const result = await startup.prefetch();
      expect(result.tokensLoaded).toBe(1);
      expect(manager.getCachedToken('active')?.accessToken).toBe(
        'active-at'
      );
      expect(manager.getCachedToken('expired')).toBeUndefined();
    } finally {
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });

  it('禁用 prefetch 或空目录返回 0', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      const disabled = new OAuthStartupManager({
        enablePrefetch: false,
        enableApiPreconnect: false,
      });
      (disabled as unknown as StartupInternals).storage = storage;
      expect((await disabled.prefetch()).tokensLoaded).toBe(0);

      const empty = new OAuthStartupManager({
        enablePrefetch: true,
        enableApiPreconnect: false,
      });
      (empty as unknown as StartupInternals).storage = storage;
      expect((await empty.prefetch()).tokensLoaded).toBe(0);
    } finally {
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
