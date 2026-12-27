import { describe, expect, it } from 'bun:test';

import { LazyModuleLoader } from '../src/core/utils/LazyModuleLoader';

type Deferred = {
  resolve: (value: { id: number }) => void;
  reject: (error: unknown) => void;
};

function createDeferredLoader() {
  let calls = 0;
  const pending: Deferred[] = [];
  const loader = new LazyModuleLoader<{ id: number }>(() => {
    calls++;
    return new Promise<{ id: number }>((resolve, reject) => {
      pending.push({ resolve, reject });
    });
  });
  return { loader, pending, getCalls: () => calls };
}

describe('LazyModuleLoader.reset 与在途加载', () => {
  it('在途加载中 reset 后旧结果不回填缓存，下次 get 重新执行 factory', async () => {
    const { loader, pending, getCalls } = createDeferredLoader();

    const p1 = loader.get();
    loader.reset();
    pending[0]!.resolve({ id: 1 });
    await expect(p1).resolves.toEqual({ id: 1 });

    expect(loader.isLoaded()).toBe(false);
    const p2 = loader.get();
    expect(getCalls()).toBe(2);
    pending[1]!.resolve({ id: 2 });
    await expect(p2).resolves.toEqual({ id: 2 });
    expect(loader.getSync()).toEqual({ id: 2 });
  });

  it('reset 后立即新 get：旧加载迟到 resolve 不覆盖新实例', async () => {
    const { loader, pending, getCalls } = createDeferredLoader();

    const p1 = loader.get();
    loader.reset();
    const p2 = loader.get();
    expect(getCalls()).toBe(2);

    pending[1]!.resolve({ id: 2 });
    await expect(p2).resolves.toEqual({ id: 2 });
    expect(loader.getSync()).toEqual({ id: 2 });

    pending[0]!.resolve({ id: 1 });
    await expect(p1).resolves.toEqual({ id: 1 });

    expect(loader.isLoaded()).toBe(true);
    expect(await loader.get()).toEqual({ id: 2 });
    expect(getCalls()).toBe(2);
  });

  it('未 reset 时并发 get 仍只执行一次 factory', async () => {
    const { loader, pending, getCalls } = createDeferredLoader();

    const p1 = loader.get();
    const p2 = loader.get();
    expect(getCalls()).toBe(1);

    pending[0]!.resolve({ id: 1 });
    await expect(p1).resolves.toEqual({ id: 1 });
    await expect(p2).resolves.toEqual({ id: 1 });
    expect(loader.getSync()).toEqual({ id: 1 });
  });

  it('factory 返回 null/undefined 也视为已加载并缓存', async () => {
    let calls = 0;
    const loader = new LazyModuleLoader<null>(() => {
      calls++;
      return null;
    });
    expect(await loader.get()).toBeNull();
    expect(loader.isLoaded()).toBe(true);
    expect(loader.getSync()).toBeNull();
    expect(await loader.get()).toBeNull();
    expect(calls).toBe(1);

    const syncLoader = new LazyModuleLoader<undefined>(() => undefined);
    expect(syncLoader.loadSync()).toBeUndefined();
    expect(syncLoader.isLoaded()).toBe(true);
    expect(syncLoader.getSync()).toBeUndefined();
  });
});
