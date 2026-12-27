/**
 * TokenManager 自动刷新接线回归（issue #116）
 *
 * 锁两件事：
 * ① cacheToken 调度到期刷新时必须使用 registerProvider 注册的 refreshCallback；
 * ② 未注册 refreshCallback 时不调度空转任务（避免固定抛 "Token refresh function not provided"）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { TokenManager } from '@openliri/infra/oauth';

const REFRESH_BUFFER_MS = 5 * 60 * 1000;

function installFakeStorage(manager: TokenManager): void {
  const fakeStorage = {
    saveToken: async () => {},
    loadToken: async () => null,
    deleteToken: async () => {},
    deleteAllTokens: async () => {},
    listKeys: async () => [],
  };
  (
    manager as unknown as { storage: typeof fakeStorage }
  ).storage = fakeStorage;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  const manager = TokenManager.getInstance();
  manager.reset();
  installFakeStorage(manager);
});

afterEach(() => {
  const manager = TokenManager.getInstance();
  manager.reset();
});

describe('TokenManager 自动刷新回调（issue #116）', () => {
  it('到期前自动调用已注册 provider 刷新回调并更新缓存', async () => {
    const manager = TokenManager.getInstance();
    let calls = 0;
    manager.setProviderRefreshCallback('p-refresh', async () => {
      calls += 1;
      return {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scopes: ['read'],
      };
    });

    await manager.cacheToken('p-refresh', {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresAt: Date.now() + REFRESH_BUFFER_MS + 30,
      scopes: ['read'],
    });

    await sleep(120);

    expect(calls).toBe(1);
    expect(manager.getCachedToken('p-refresh')?.accessToken).toBe(
      'new-access'
    );
  });

  it('未注册刷新回调时不调度空转任务', async () => {
    const manager = TokenManager.getInstance();

    await manager.cacheToken('p-no-callback', {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: Date.now() + REFRESH_BUFFER_MS + 5000,
      scopes: [],
    });

    expect(manager.getStatus().scheduledRefreshes).toBe(0);
  });
});
