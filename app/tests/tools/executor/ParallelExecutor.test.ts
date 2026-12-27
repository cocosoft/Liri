import { describe, test, expect, spyOn } from 'bun:test';
import { ParallelExecutor } from '@openliri/tool-base/executor/ParallelExecutor';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('ParallelExecutor', () => {
  test('concurrency=1 时等待队列中的全部任务完成并保持顺序', async () => {
    const executor = new ParallelExecutor({ maxConcurrency: 1 });
    const started: number[] = [];

    const results = await executor.execute([
      {
        execute: async () => {
          started.push(0);
          await sleep(10);
          return 'first';
        },
      },
      {
        execute: async () => {
          started.push(1);
          await sleep(10);
          return 'second';
        },
      },
    ]);

    expect(started).toEqual([0, 1]);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.index)).toEqual([0, 1]);
    expect(results.map((r) => r.data)).toEqual(['first', 'second']);
  });

  test('任务数大于并发度时全部返回，并发数不超过上限且顺序稳定', async () => {
    const executor = new ParallelExecutor({ maxConcurrency: 2 });
    const delays = [30, 5, 20, 5, 10];
    let active = 0;
    let maxActive = 0;

    const results = await executor.execute(
      delays.map((delay, index) => ({
        execute: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await sleep(delay);
          active -= 1;
          return index;
        },
      }))
    );

    expect(results).toHaveLength(delays.length);
    expect(results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(results.map((r) => r.data)).toEqual([0, 1, 2, 3, 4]);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  test('单任务失败或超时不阻塞其余任务', async () => {
    const executor = new ParallelExecutor();

    const results = await executor.execute(
      [
        { execute: async () => 'ok-0' },
        {
          execute: async () => {
            throw new Error('boom');
          },
        },
        {
          execute: async () => {
            await sleep(50);
            return 'late';
          },
        },
        { execute: async () => 'ok-3' },
      ],
      { maxConcurrency: 2, defaultTimeout: 20 }
    );

    expect(results).toHaveLength(4);
    expect(results[0].index).toBe(0);
    expect(results[0].data).toBe('ok-0');
    expect(results[1].index).toBe(1);
    expect(results[1].error?.message).toBe('boom');
    expect(results[2].index).toBe(2);
    expect(results[2].error?.message).toContain('timed out');
    expect(results[3].index).toBe(3);
    expect(results[3].data).toBe('ok-3');
  });

  test('非法并发度（0 / 负数 / NaN）不会静默丢任务', async () => {
    for (const maxConcurrency of [0, -2, Number.NaN]) {
      const executor = new ParallelExecutor({ maxConcurrency });
      const results = await executor.execute([
        { execute: async () => 'a' },
        { execute: async () => 'b' },
      ]);

      expect(results.map((r) => r.data)).toEqual(['a', 'b']);
    }
  });

  test('任务提前完成时清理超时定时器', async () => {
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout');
    try {
      const executor = new ParallelExecutor({
        maxConcurrency: 1,
        defaultTimeout: 60_000,
      });
      const results = await executor.execute([{ execute: async () => 'fast' }]);

      expect(results[0].data).toBe('fast');
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    } finally {
      clearTimeoutSpy.mockRestore();
    }
  });

  test('单任务 timeout 生效且不影响同批其他任务', async () => {
    const executor = new ParallelExecutor({
      maxConcurrency: 2,
      defaultTimeout: 0,
    });
    const results = await executor.execute([
      {
        execute: async () => {
          await sleep(30);
          return 'slow';
        },
        timeout: 10,
      },
      { execute: async () => 'fast' },
    ]);

    expect(results[0].error?.message).toContain('timed out after 10ms');
    expect(results[1].data).toBe('fast');
  });

  test('单任务 timeout 覆盖 executor 默认超时', async () => {
    const executor = new ParallelExecutor({
      maxConcurrency: 2,
      defaultTimeout: 5000,
    });
    const results = await executor.execute([
      {
        execute: async () => {
          await sleep(40);
          return 'slow';
        },
        timeout: 10,
      },
      { execute: async () => 'fast' },
    ]);

    expect(results[0].error?.message).toContain('timed out after 10ms');
    expect(results[1].data).toBe('fast');
  });

  test('单任务 timeout=0 不使用默认超时', async () => {
    const executor = new ParallelExecutor({
      maxConcurrency: 2,
      defaultTimeout: 10,
    });
    const results = await executor.execute([
      {
        execute: async () => {
          await sleep(30);
          return 'slow';
        },
        timeout: 0,
      },
      { execute: async () => 'fast' },
    ]);

    expect(results[0].data).toBe('slow');
    expect(results[0].error).toBeUndefined();
    expect(results[1].data).toBe('fast');
  });

  test('executeAllSettled 保留返回 undefined 的成功任务并过滤失败任务', async () => {
    const executor = new ParallelExecutor();
    const results = await executor.executeAllSettled<string | undefined>([
      { execute: async () => 'ok' },
      { execute: async () => undefined },
      {
        execute: async () => {
          throw new Error('fail');
        },
      },
    ]);

    expect(results).toHaveLength(2);
    expect(results[0]).toBe('ok');
    expect(results[1]).toBeUndefined();
  });
});
