/**
 * GitHub #258：MemoryPrefetchQueue 重试定时器受 stop/clear/enqueue 生命周期控制。
 */
import { describe, expect, it } from 'bun:test';
import { MemoryPrefetchQueue } from '@openliri/infra/memory/services/MemoryPrefetchQueue';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('MemoryPrefetchQueue 生命周期（#258）', () => {
  it('stop 后不会继续执行失败重试', async () => {
    const queue = new MemoryPrefetchQueue({
      maxConcurrency: 1,
      batchSize: 1,
      prefetchIntervalMs: 10_000,
      maxRetries: 2,
      retryDelayMs: 30,
    });
    let calls = 0;
    queue.enqueue('stop-task', async () => {
      calls += 1;
      throw new Error('boom');
    });
    queue.start();
    await sleep(10);
    queue.stop();
    await sleep(60);
    expect(calls).toBe(1);
  });

  it('clear 后已清任务不会在重试定时器到期后复活', async () => {
    const queue = new MemoryPrefetchQueue({
      maxConcurrency: 1,
      batchSize: 1,
      prefetchIntervalMs: 10_000,
      maxRetries: 2,
      retryDelayMs: 30,
    });
    let calls = 0;
    queue.enqueue('clear-task', async () => {
      calls += 1;
      throw new Error('boom');
    });
    queue.start();
    await sleep(10);
    queue.clear();
    await sleep(60);
    expect(calls).toBe(1);
    queue.stop();
  });

  it('等待重试期间重新 enqueue 同 id 会取消旧重试，不重复执行旧任务', async () => {
    const queue = new MemoryPrefetchQueue({
      maxConcurrency: 1,
      batchSize: 1,
      prefetchIntervalMs: 10,
      maxRetries: 2,
      retryDelayMs: 30,
    });
    let calls = 0;
    queue.enqueue('dup-task', async () => {
      calls += 1;
      throw new Error('boom');
    });
    queue.start();
    await sleep(10);
    queue.enqueue('dup-task', async () => {
      calls += 100;
    });
    await sleep(70);
    queue.stop();
    expect(calls).toBe(101);
  });
});
