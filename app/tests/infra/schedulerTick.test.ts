/**
 * SchedulerTick —— 统一 due 驱动源（P3-1，2026-12-03）
 *
 * 锁定四条契约：
 * ① 登记后由 `run()` 驱动，状态可观测；
 * ② `minIntervalMs` 门控（未到期不执行）；
 * ③ 单个监听器失败 fail-open，不影响其它监听器；
 * ④ 不重入（同一监听器上一次未结束时跳过）。
 */
import { describe, it, expect } from 'bun:test';
import { SchedulerTick } from '@openliri/infra/system/schedulerTick';

describe('SchedulerTick（P3-1）', () => {
  it('登记后由 run 驱动，并在状态中记录执行信息；注销后不再执行', async () => {
    const tick = new SchedulerTick();
    let runs = 0;
    const dispose = tick.register('demo', () => {
      runs += 1;
    });

    await tick.run();
    expect(runs).toBe(1);
    expect(tick.getStatus().lastRunAt).toBeGreaterThan(0);
    const entry = tick.getStatus().listeners.find((l) => l.name === 'demo');
    expect(entry?.lastRunAt).toBeGreaterThan(0);
    expect(entry?.lastError).toBeUndefined();

    dispose();
    await tick.run();
    expect(runs).toBe(1);
    expect(tick.size).toBe(0);
  });

  it('minIntervalMs 门控：未到期不执行，到期后执行', async () => {
    const tick = new SchedulerTick();
    let runs = 0;
    tick.register(
      'slow',
      () => {
        runs += 1;
      },
      { minIntervalMs: 60_000 }
    );

    const t0 = Date.now();
    await tick.run(t0);
    expect(runs).toBe(0);

    await tick.run(t0 + 60_000);
    expect(runs).toBe(1);
  });

  it('单个监听器失败不影响其它监听器，并记录 lastError', async () => {
    const tick = new SchedulerTick();
    let okRuns = 0;
    tick.register('bad', () => {
      throw new Error('boom');
    });
    tick.register('good', () => {
      okRuns += 1;
    });

    await tick.run();
    expect(okRuns).toBe(1);
    const bad = tick.getStatus().listeners.find((l) => l.name === 'bad');
    expect(bad?.lastError).toContain('boom');
  });

  it('不重入：上一次未结束时跳过该监听器，结束后可再次执行', async () => {
    const tick = new SchedulerTick();
    let runs = 0;
    let release: (() => void) | undefined;
    tick.register('busy', () => {
      runs += 1;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    const first = tick.run();
    await Promise.resolve(); // 让监听器开始
    await tick.run(); // 第二次：running ⇒ 跳过
    expect(runs).toBe(1);

    release?.();
    await first;

    const second = tick.run();
    await Promise.resolve();
    expect(runs).toBe(2);
    release?.();
    await second;
  });

  it('监听器重名直接拒绝（防止重复登记导致重复执行）', () => {
    const tick = new SchedulerTick();
    tick.register('dup', () => {});
    expect(() => tick.register('dup', () => {})).toThrow();
  });
});
