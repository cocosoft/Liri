/**
 * OAuthService 未注册 Provider 撤销本地清理回归（issue #1596）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAuthService } from '@openliri/infra/oauth/services/OAuthService';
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
  root = mkdtempSync(join(tmpdir(), 'liri-oauth-revoke-unregistered-'));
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

describe('OAuthService 未注册 Provider 撤销清理（issue #1596）', () => {
  it('provider 未注册时 revokeToken 清理持久化令牌且不抛错', async () => {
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
      await expect(service.revokeToken('p')).resolves.toBeUndefined();
      expect(await storage.loadToken('p')).toBeNull();
      expect(service.getTokenStatus('p').exists).toBe(false);

      await expect(service.getToken('p')).rejects.toThrow(
        'OAuth provider p not registered'
      );
    } finally {
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
