/**
 * #1267：启动流程接入 OAuthStartupManager.prefetch（非阻塞/失败降级/单次执行）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  resetOAuthPrefetchForTest,
  startOAuthPrefetch,
} from '@modules/bootstrap/prefetchSteps';
import { OAuthStartupManager } from '@openliri/infra/oauth/services/OAuthStartup';

function makeLogger() {
  const infoCalls: unknown[][] = [];
  const warningCalls: unknown[][] = [];
  return {
    info: (...args: unknown[]) => infoCalls.push(args),
    warning: (...args: unknown[]) => warningCalls.push(args),
    error: () => {},
    infoCalls,
    warningCalls,
  };
}

beforeEach(() => {
  resetOAuthPrefetchForTest();
});

afterEach(() => {
  resetOAuthPrefetchForTest();
});

describe('#1267 启动 OAuth 预加载接线', () => {
  it('非阻塞触发 prefetch，且重复调用只执行一次', async () => {
    const logger = makeLogger();
    let prefetchCalls = 0;
    const manager = {
      prefetch: async () => {
        prefetchCalls++;
        return {
          tokensLoaded: 2,
          prefetchSuccess: true,
          apiPreconnectSuccess: true,
          elapsedMs: 1,
        };
      },
      getPrefetchStatus: () => ({ enabled: true, maxWaitMs: 100 }),
    };
    await startOAuthPrefetch({ logger: logger as never }, manager as never);
    await startOAuthPrefetch({ logger: logger as never }, manager as never);
    expect(prefetchCalls).toBe(1);
    expect(logger.infoCalls.length).toBeGreaterThan(0);
  });

  it('禁用时不调用 prefetch；失败只告警不抛出', async () => {
    const logger = makeLogger();
    let disabledCalls = 0;
    const disabled = {
      prefetch: async () => {
        disabledCalls++;
        return {
          tokensLoaded: 0,
          prefetchSuccess: true,
          apiPreconnectSuccess: false,
          elapsedMs: 0,
        };
      },
      getPrefetchStatus: () => ({ enabled: false, maxWaitMs: 100 }),
    };
    await startOAuthPrefetch({ logger: logger as never }, disabled as never);
    expect(disabledCalls).toBe(0);

    resetOAuthPrefetchForTest();
    const failing = {
      prefetch: async () => {
        throw new Error('oauth down');
      },
      getPrefetchStatus: () => ({ enabled: true, maxWaitMs: 100 }),
    };
    await startOAuthPrefetch({ logger: logger as never }, failing as never);
    expect(logger.warningCalls.length).toBeGreaterThan(0);
  });

  it('OAuthStartupManager 支持环境变量开关（默认开启）', () => {
    const oldPrefetch = process.env['LIRI_OAUTH_PREFETCH'];
    const oldApi = process.env['LIRI_OAUTH_API_PRECONNECT'];
    try {
      delete process.env['LIRI_OAUTH_PREFETCH'];
      delete process.env['LIRI_OAUTH_API_PRECONNECT'];
      expect(new OAuthStartupManager().getPrefetchStatus().enabled).toBe(true);
      process.env['LIRI_OAUTH_PREFETCH'] = 'false';
      process.env['LIRI_OAUTH_API_PRECONNECT'] = '0';
      expect(new OAuthStartupManager().getPrefetchStatus().enabled).toBe(false);
    } finally {
      if (oldPrefetch === undefined) delete process.env['LIRI_OAUTH_PREFETCH'];
      else process.env['LIRI_OAUTH_PREFETCH'] = oldPrefetch;
      if (oldApi === undefined) delete process.env['LIRI_OAUTH_API_PRECONNECT'];
      else process.env['LIRI_OAUTH_API_PRECONNECT'] = oldApi;
    }
  });
});
