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

  it('batchSize=0 时兜底为 1，不进入空转调度循环', async () => {
    const originalSetImmediate = globalThis.setImmediate;
    const queued: Array<() => void | Promise<void>> = [];
    globalThis.setImmediate = ((fn: () => void | Promise<void>) => {
      queued.push(fn);
      return 0 as unknown as ReturnType<typeof setImmediate>;
    }) as unknown as typeof setImmediate;
    try {
      const loader = new DeferredLoader();
      let called = 0;
      loader.schedule(
        ['m1-batch-zero'],
        async () => {
          called += 1;
        },
        0
      );

      for (let i = 0; i < 5 && queued.length > 0; i++) {
        const fn = queued.shift()!;
        await fn();
      }

      expect(called).toBe(1);
      expect(loader.getLoadedCount()).toBe(1);
      expect(loader.getStates()[0]?.status).toBe('loaded');
      expect(queued).toHaveLength(0);
    } finally {
      globalThis.setImmediate = originalSetImmediate;
    }
  });

  it('getStates 返回副本，外部修改状态不污染内部调度状态机', async () => {
    const loader = new DeferredLoader();
    loader.schedule(['m-state-copy'], async () => {});

    const states = loader.getStates();
    states[0]!.status = 'loaded';
    states[0]!.error = new Error('tampered');

    expect(loader.getStates()[0]!.status).toBe('pending');
    expect(loader.getStates()[0]!.error).toBeUndefined();

    await waitUntil(() => loader.getLoadedCount() === 1);
    expect(loader.getStates()[0]!.status).toBe('loaded');
  });
});
