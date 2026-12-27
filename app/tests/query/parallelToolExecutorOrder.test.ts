import { describe, test, expect } from 'bun:test';
import { ParallelToolExecutor } from '@modules/query/ParallelToolExecutor';
import type { ToolExecutorFn } from '@modules/query/ParallelToolExecutor';

describe('ParallelToolExecutor 保持原始调用顺序', () => {
  test('write → read 按原始顺序执行并返回', async () => {
    const executor = new ParallelToolExecutor();
    const executed: string[] = [];
    const execute: ToolExecutorFn = async (tc) => {
      executed.push(tc.name);
      return `result-${tc.name}`;
    };

    const result = await executor.executeAll(
      [
        { id: 'w1', name: 'file_write', arguments: { path: '/tmp/a' } },
        { id: 'r1', name: 'file_read', arguments: { path: '/tmp/a' } },
      ],
      execute
    );

    expect(executed).toEqual(['file_write', 'file_read']);
    expect(result.results.map((r) => r.toolCallId)).toEqual(['w1', 'r1']);
    expect(result.results.map((r) => r.result)).toEqual([
      'result-file_write',
      'result-file_read',
    ]);
  });

  test('相邻只读调用并行执行且结果按输入顺序返回', async () => {
    const executor = new ParallelToolExecutor();
    let active = 0;
    let maxActive = 0;
    const execute: ToolExecutorFn = async (tc) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return tc.id;
    };

    const result = await executor.executeAll(
      [
        { id: 'r1', name: 'file_read', arguments: {} },
        { id: 'r2', name: 'glob', arguments: {} },
        { id: 'r3', name: 'grep', arguments: {} },
      ],
      execute
    );

    expect(maxActive).toBeGreaterThan(1);
    expect(result.results.map((r) => r.toolCallId)).toEqual(['r1', 'r2', 'r3']);
    expect(result.results.map((r) => r.result)).toEqual(['r1', 'r2', 'r3']);
  });

  test('写失败时 abortOnError 阻止后续调用', async () => {
    const executor = new ParallelToolExecutor({ abortOnError: true });
    const executed: string[] = [];
    const execute: ToolExecutorFn = async (tc) => {
      executed.push(tc.name);
      if (tc.name === 'file_write') {
        throw new Error('write failed');
      }
      return 'ok';
    };

    const result = await executor.executeAll(
      [
        { id: 'w1', name: 'file_write', arguments: {} },
        { id: 'r1', name: 'file_read', arguments: {} },
      ],
      execute
    );

    expect(executed).toEqual(['file_write']);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].success).toBe(false);
  });
});
