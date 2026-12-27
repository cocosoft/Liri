import { describe, expect, it } from 'bun:test';

import { DIContainer } from '../src/core/di/DIContainer';
import { DeferredLoader } from '../src/core/LazyModuleStrategy';
import { registerStartupProfilerSpi } from '../src/core/spi/ProfilerService';

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 300
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitUntil timeout');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('DeferredLoader.isAllLoaded 判定', () => {
  it('模块加载中返回 false，加载完成后返回 true', async () => {
    const loader = new DeferredLoader();
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    loader.schedule(['m1'], async () => {
      started = true;
      await gate;
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(started).toBe(true);
    expect(loader.getStates()[0]?.status).toBe('loading');
    expect(loader.isAllLoaded()).toBe(false);

    release();
    await waitUntil(() => loader.getLoadedCount() === 1);
    expect(loader.isAllLoaded()).toBe(true);
  });

  it('存在初始化失败的模块时返回 false', async () => {
    const loader = new DeferredLoader();
    loader.schedule(['bad'], async () => {
      throw new Error('boom');
    });

    await waitUntil(() => loader.getErrorCount() === 1);
    expect(loader.getStates()[0]?.status).toBe('error');
    expect(loader.isAllLoaded()).toBe(false);
  });

  it('空列表 schedule([]) 视为已全部加载', () => {
    const loader = new DeferredLoader();
    loader.schedule([], async () => {});

    expect(loader.isAllLoaded()).toBe(true);
  });

  it('初始化失败也成对结束对应的 profile phase', async () => {
    const events: string[] = [];
    await registerStartupProfilerSpi(new DIContainer(), {
      profileCheckpoint: () => {},
      profilePhaseStart: (phase) => {
        events.push(`start:${phase}`);
      },
      profilePhaseEnd: (phase) => {
        events.push(`end:${phase}`);
        return 0;
      },
    });

    const loader = new DeferredLoader();
    loader.schedule(['bad-profile'], async () => {
      throw new Error('boom');
    });
    await waitUntil(() => loader.getErrorCount() === 1);

    expect(events).toEqual([
      'start:deferred:bad-profile',
      'end:deferred:bad-profile',
    ]);
  });
});
