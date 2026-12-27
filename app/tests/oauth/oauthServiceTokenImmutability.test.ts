/**
 * OAuthService 令牌返回引用隔离回归（issue #1602）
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

type Internals = {
  storage: OAuthStorage;
  refreshCallbacks: Map<string, unknown>;
  revokeCallbacks: Map<string, unknown>;
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-token-immutable-'));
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

function makeProvider(): OAuthProvider {
  return {
    id: 'p',
    name: 'Provider P',
    config: {} as never,
    authorize: async () => ({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['read'],
    }),
    refreshToken: async () => ({
      accessToken: 'new-at',
      refreshToken: 'new-rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['write'],
    }),
    revokeToken: async () => {},
    getUserInfo: async () => ({ id: '1', username: 'u', email: '' }),
  } as unknown as OAuthProvider;
}

describe('OAuthService 令牌返回引用隔离（issue #1602）', () => {
  it('修改 authorize/getToken/refreshToken 返回值 scopes 不影响缓存', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as Internals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      const service = new OAuthService();
      service.registerProvider('p', makeProvider());

      const auth = await service.authorize('p', {
        code: 'c',
        codeVerifier: 'v',
      });
      expect(manager.getCachedToken('p')?.scopes).toEqual(['read']);
      auth.scopes?.push('admin');
      expect(manager.getCachedToken('p')?.scopes).toEqual(['read']);

      const got = await service.getToken('p');
      expect(got?.scopes).toEqual(['read']);
      got?.scopes?.push('admin');
      expect(manager.getCachedToken('p')?.scopes).toEqual(['read']);

      const refreshed = await service.refreshToken('p');
      expect(refreshed.scopes).toEqual(['write']);
      refreshed.scopes?.push('admin');
      expect(manager.getCachedToken('p')?.scopes).toEqual(['write']);
      expect((await storage.loadToken('p'))?.scopes).toEqual(['write']);
    } finally {
      internals.refreshCallbacks.delete('p');
      internals.revokeCallbacks.delete('p');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
