/**
 * PTC 子调用并发调度（Phase 1）
 *
 * - concurrencySafe 工具最多并行 maxParallel；
 * - 非并发安全工具独占执行（等活跃 safe 调用清空，期间新 safe 调用排队）；
 * - 非并发安全工具之间严格串行。
 */
import { describe, expect, it } from 'bun:test';
import { PtcSubcallScheduler } from '@openliri/tool-code/CodeRunner/ptcScheduler';

function deferred<T = string>() {
  let resolve!: (v?: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = (v?: T) => r(v as T);
  });
  return { promise, resolve };
}

describe('PtcSubcallScheduler', () => {
  it('并发安全工具可并行到上限，超出排队', async () => {
    const scheduler = new PtcSubcallScheduler(2);
    const d1 = deferred();
    const d2 = deferred();
    const d3 = deferred();
    let started = 0;
    const p1 = scheduler.run(true, () => {
      started += 1;
      return d1.promise;
    });
    const p2 = scheduler.run(true, () => {
      started += 1;
      return d2.promise;
    });
    const p3 = scheduler.run(true, () => {
      started += 1;
      return d3.promise;
    });
    await Promise.resolve();
    expect(started).toBe(2);
    d1.resolve('a');
    await p1;
    await Promise.resolve();
    expect(started).toBe(3);
    d2.resolve('b');
    d3.resolve('c');
    expect(await Promise.all([p1, p2, p3])).toEqual(['a', 'b', 'c']);
  });

  it('非并发安全工具独占：等待活跃 safe 完成，期间新 safe 排队', async () => {
    const scheduler = new PtcSubcallScheduler(2);
    const safe = deferred();
    const exclusive = deferred();
    const after = deferred();
    const order: string[] = [];

    const pSafe = scheduler.run(true, async () => {
      order.push('safe-start');
      await safe.promise;
      order.push('safe-end');
    });
    const pExclusive = scheduler.run(false, async () => {
      order.push('exclusive-start');
      await exclusive.promise;
      order.push('exclusive-end');
    });
    const pAfter = scheduler.run(true, async () => {
      order.push('after-start');
      await after.promise;
      order.push('after-end');
    });

    await Promise.resolve();
    expect(order).toEqual(['safe-start']);

    safe.resolve();
    await pSafe;
    await Promise.resolve();
    expect(order).toEqual(['safe-start', 'safe-end', 'exclusive-start']);

    // exclusive 未结束时，新的 safe 不得启动
    exclusive.resolve();
    await pExclusive;
    await Promise.resolve();
    expect(order).toEqual([
      'safe-start',
      'safe-end',
      'exclusive-start',
      'exclusive-end',
      'after-start',
    ]);

    after.resolve();
    await pAfter;
    expect(order).toEqual([
      'safe-start',
      'safe-end',
      'exclusive-start',
      'exclusive-end',
      'after-start',
      'after-end',
    ]);
  });

  it('非并发安全工具之间严格串行', async () => {
    const scheduler = new PtcSubcallScheduler(2);
    const d1 = deferred();
    const d2 = deferred();
    const order: string[] = [];
    const p1 = scheduler.run(false, () => {
      order.push('first-start');
      return d1.promise;
    });
    const p2 = scheduler.run(false, () => {
      order.push('second-start');
      return d2.promise;
    });
    await Promise.resolve();
    expect(order).toEqual(['first-start']);
    d1.resolve('1');
    await p1;
    await Promise.resolve();
    expect(order).toEqual(['first-start', 'second-start']);
    d2.resolve('2');
    await p2;
  });
});
