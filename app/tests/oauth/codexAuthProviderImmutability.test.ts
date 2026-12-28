/**
 * CodexAuthProvider currentToken 引用隔离回归（issue #1622）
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
  root = mkdtempSync(join(tmpdir(), 'liri-codex-immutable-'));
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

describe('CodexAuthProvider currentToken 引用隔离（issue #1622）', () => {
  it('修改 storeToken 入参或 getToken 返回值不影响内部令牌', async () => {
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
      const expiresAt = Date.now() + 60 * 60 * 1000;
      const input = {
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt,
        tokenType: 'Bearer',
      };
      provider.storeToken(input);
      input.accessToken = 'tampered';
      input.expiresAt = expiresAt + 60 * 1000;

      const got = await provider.getToken();
      expect(got?.accessToken).toBe('at');
      expect(got?.expiresAt).toBe(expiresAt);

      if (!got) throw new Error('token missing');
      got.accessToken = 'evil';
      got.expiresAt = 2;
      const again = await provider.getToken();
      expect(again?.accessToken).toBe('at');
      expect(again?.expiresAt).toBe(expiresAt);
    } finally {
      (
        CodexAuthProvider.getInstance() as unknown as CodexInternals
      ).currentToken = null;
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
