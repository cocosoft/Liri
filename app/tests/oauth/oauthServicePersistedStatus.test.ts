/**
 * OAuthService/CLI 持久化令牌状态加载回归（issue #1172）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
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
  refreshCallbacks: Map<string, unknown>;
  revokeCallbacks: Map<string, unknown>;
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-status-'));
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

describe('OAuthService 与 CLI 持久化令牌状态（issue #1172）', () => {
  it('loadPersistedTokens 后状态反映磁盘令牌；CLI 三入口接线', async () => {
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
      const service = new OAuthService();
      service.registerProvider('p', {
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
          accessToken: 'at',
          refreshToken: 'rt',
          expiresAt: Date.now() + 60 * 60 * 1000,
          scopes: ['read'],
        }),
        revokeToken: async () => {},
        getUserInfo: async () => ({ id: '1', username: 'u', email: '' }),
      } as never);
      const loaded = await service.loadPersistedTokens();
      expect(loaded).toBe(1);
      expect(service.getTokenStatus('p').exists).toBe(true);
      expect(service.listAuthorizedProviders()).toContain('p');
    } finally {
      internals.refreshCallbacks.delete('p');
      internals.revokeCallbacks.delete('p');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }

    const src = readFileSync(
      new URL('../../src/cli/handlers/authHandler.ts', import.meta.url),
      'utf8'
    );
    expect(src).toContain('loadPersistedTokens()');
    expect(
      src.split('await this.ensurePersistedTokensLoaded();').length - 1
    ).toBeGreaterThanOrEqual(3);
  });
});
