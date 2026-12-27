import { describe, test, expect, spyOn } from 'bun:test';
import { ParallelToolExecutor } from '@modules/query/ParallelToolExecutor';

describe('ParallelToolExecutor 资源清理', () => {
  test('快速任务完成后清理超时定时器', async () => {
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout');
    try {
      const executor = new ParallelToolExecutor({ timeoutMs: 60_000 });
      const result = await executor.executeAll(
        [{ id: 't1', name: 'file_read', arguments: {} }],
        async () => 'ok'
      );

      expect(result.results[0].success).toBe(true);
      expect(clearTimeoutSpy).toHaveBeenCalled();
    } finally {
      clearTimeoutSpy.mockRestore();
    }
  });

  test('快速任务完成后移除 abort 监听器', async () => {
    const removeListenerSpy = spyOn(
      AbortSignal.prototype,
      'removeEventListener'
    );
    try {
      const executor = new ParallelToolExecutor();
      const result = await executor.executeAll(
        [{ id: 't1', name: 'file_read', arguments: {} }],
        async () => 'ok'
      );

      expect(result.results[0].success).toBe(true);
      const calls = removeListenerSpy.mock.calls;
      expect(calls.some((call) => call[0] === 'abort')).toBe(true);
    } finally {
      removeListenerSpy.mockRestore();
    }
  });
});
