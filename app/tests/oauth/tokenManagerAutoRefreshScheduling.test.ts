/**
 * TokenManager 持久化令牌自动刷新调度回归（issue #1231）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';
import {
  createOAuthStorage,
  type OAuthStorage,
} from '@openliri/infra/oauth/services/OAuthStorage';

type Internals = {
  storage: OAuthStorage;
  refreshCallbacks: Map<string, unknown>;
};

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-token-schedule-'));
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

async function seedToken(
  storage: OAuthStorage,
  key: string
): Promise<void> {
  await storage.saveToken(key, {
    accessToken: `${key}-at`,
    refreshToken: `${key}-rt`,
    expiresAt: Date.now() + 60 * 60 * 1000,
    scopes: ['read'],
  });
}

describe('TokenManager 持久化令牌自动刷新调度（issue #1231）', () => {
  it('load/setProviderRefreshCallback 按注册顺序补调度，clear 清理', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as Internals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    const refreshFn = async () => ({
      accessToken: 'new-at',
      refreshToken: 'new-rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['read'],
    });
    try {
      manager.clearAllTokens();
      await seedToken(storage, 'p');
      manager.setProviderRefreshCallback('p', refreshFn);
      await manager.loadTokenFromStorage('p');
      expect(manager.getStatus().scheduledRefreshes).toBe(1);
      manager.clearAllTokens();

      await seedToken(storage, 'q');
      await manager.loadTokenFromStorage('q');
      expect(manager.getStatus().scheduledRefreshes).toBe(0);
      manager.setProviderRefreshCallback('q', refreshFn);
      expect(manager.getStatus().scheduledRefreshes).toBe(1);
      manager.clearAllTokens();

      await seedToken(storage, 'w');
      await manager.loadTokenFromStorage('w');
      expect(manager.getStatus().scheduledRefreshes).toBe(0);
      manager.setProviderRefreshCallback('*', refreshFn);
      expect(manager.getStatus().scheduledRefreshes).toBe(1);
      manager.clearAllTokens();
      expect(manager.getStatus().scheduledRefreshes).toBe(0);
    } finally {
      internals.refreshCallbacks.delete('p');
      internals.refreshCallbacks.delete('q');
      internals.refreshCallbacks.delete('w');
      internals.refreshCallbacks.delete('*');
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
