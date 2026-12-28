/**
 * CodexAuthProvider 令牌持久化恢复与清理回归（issue #1104）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAuthProvider } from '../../src/ai/auth/CodexAuthProvider.js';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';
import {
  createOAuthStorage,
  type OAuthStorage,
} from '@openliri/infra/oauth/services/OAuthStorage';

type TokenManagerInternals = { storage: OAuthStorage };
type CodexInternals = { currentToken: unknown };

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-codex-auth-'));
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

describe('CodexAuthProvider 令牌持久化（issue #1104）', () => {
  it('getToken 从磁盘恢复未过期令牌，过期令牌不返回', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      const codex =
        CodexAuthProvider.getInstance() as unknown as CodexInternals;
      codex.currentToken = null;
      await storage.saveToken('codex', {
        accessToken: 'disk-at',
        refreshToken: 'disk-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: [],
      });
      const restored = await CodexAuthProvider.getInstance().getToken();
      expect(restored?.accessToken).toBe('disk-at');

      codex.currentToken = null;
      manager.clearAllTokens();
      await storage.saveToken('codex', {
        accessToken: 'expired-at',
        refreshToken: 'expired-rt',
        expiresAt: Date.now() - 1000,
        scopes: [],
      });
      const expired = await CodexAuthProvider.getInstance().getToken();
      expect(expired).toBeNull();
    } finally {
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });

  it('clearToken 清除内存与持久化令牌', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    try {
      manager.clearAllTokens();
      const provider = CodexAuthProvider.getInstance();
      const codex = provider as unknown as CodexInternals;
      codex.currentToken = null;
      provider.storeToken({
        accessToken: 'new-at',
        refreshToken: 'new-rt',
        expiresAt: Date.now() + 60 * 60 * 1000,
        tokenType: 'Bearer',
      });
      const waitUntil = async (
        predicate: () => Promise<boolean>,
        timeoutMs = 2000
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };
      await waitUntil(async () => (await storage.loadToken('codex')) !== null);
      expect(await storage.loadToken('codex')).not.toBeNull();

      provider.clearToken();
      expect(codex.currentToken).toBeNull();
      await waitUntil(async () => (await storage.loadToken('codex')) === null);
      expect(await storage.loadToken('codex')).toBeNull();
      expect(await provider.getToken()).toBeNull();
    } finally {
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
