/**
 * OAuthService 刷新保留旧 refreshToken 回归（issue #1677）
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

type RefreshCallback = (
  refreshToken: string
) => Promise<{ accessToken: string; refreshToken: string }>;
type Internals = {
  storage: OAuthStorage;
  refreshCallbacks: Map<string, RefreshCallback>;
  revokeCallbacks: Map<string, unknown>;
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-refresh-fallback-'));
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

function makeProvider(getRefreshToken: () => string): OAuthProvider {
  return {
    id: 'p',
    name: 'Provider P',
    config: {} as never,
    authorize: async () => ({
      accessToken: 'old-at',
      refreshToken: 'old-rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['read'],
    }),
    refreshToken: async () => ({
      accessToken: 'new-at',
      refreshToken: getRefreshToken(),
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: [],
    }),
    revokeToken: async () => {},
    getUserInfo: async () => ({ id: '1', username: 'u', email: '' }),
  } as unknown as OAuthProvider;
}

describe('OAuthService 刷新 refreshToken 保留（issue #1677）', () => {
  it('刷新响应缺 refresh_token 时回调与手动刷新保留旧值，非空覆盖', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as Internals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    let refreshReturn = '';
    try {
      manager.clearAllTokens();
      const service = new OAuthService();
      service.registerProvider(
        'p',
        makeProvider(() => refreshReturn)
      );
      await service.authorize('p', { code: 'c', codeVerifier: 'v' });
      expect(manager.getCachedToken('p')?.refreshToken).toBe('old-rt');

      const callback = internals.refreshCallbacks.get('p');
      if (!callback) throw new Error('refresh callback missing');
      const cbRes = await callback('old-rt');
      expect(cbRes.refreshToken).toBe('old-rt');

      const refreshed = await service.refreshToken('p');
      expect(refreshed.refreshToken).toBe('old-rt');
      expect(manager.getCachedToken('p')?.refreshToken).toBe('old-rt');
      expect((await storage.loadToken('p'))?.refreshToken).toBe('old-rt');

      refreshReturn = 'new-rt';
      const refreshed2 = await service.refreshToken('p');
      expect(refreshed2.refreshToken).toBe('new-rt');
      expect(manager.getCachedToken('p')?.refreshToken).toBe('new-rt');
    } finally {
      internals.refreshCallbacks.delete('p');
      internals.revokeCallbacks.delete('p');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
