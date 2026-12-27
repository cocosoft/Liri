/**
 * CLI auth logout 无 provider 时清理持久化令牌回归（issue #1219）
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthHandler } from '../../src/cli/handlers/authHandler.js';
import { oauthService } from '@openliri/infra/oauth';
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
  root = mkdtempSync(join(tmpdir(), 'liri-cli-logout-clean-'));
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

describe('CLI auth logout 持久化清理（issue #1219）', () => {
  it('无已注册 provider 时仍清理磁盘持久化令牌', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    const listSpy = spyOn(oauthService, 'listProviders').mockReturnValue([]);
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      manager.clearAllTokens();
      await storage.saveToken('github', {
        accessToken: 'disk-at',
        refreshToken: 'disk-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: ['read'],
      });
      const handler = new AuthHandler({
        providerStore: { resolveProvider: () => null } as never,
      });
      await handler.handleLogout([]);
      expect(await storage.loadToken('github')).toBeNull();
    } finally {
      listSpy.mockRestore();
      logSpy.mockRestore();
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
