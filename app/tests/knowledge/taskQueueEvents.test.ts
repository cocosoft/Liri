/**
 * TaskQueue 后台任务事件回归（二次评估改进项）
 */
import { describe, it, expect } from 'bun:test';
import { TaskQueue } from '@openliri/knowledge/TaskQueue';
import { getBackgroundTaskLog } from '@openliri/infra/monitoring';

describe('TaskQueue 后台任务事件', () => {
  it('run 记录 start/complete 事件并携带队列名与计数', async () => {
    const queueId = `kb-queue-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    const queue = new TaskQueue({ queueId });
    queue.enqueue('a', '任务A', async () => 1);
    queue.enqueue('b', '任务B', async () => 2);

    await queue.run();

    const events = getBackgroundTaskLog(100).filter(
      (e) => e.task === `task-queue:${queueId}`
    );
    expect(events.some((e) => e.phase === 'start')).toBe(true);
    expect(events.some((e) => e.phase === 'complete')).toBe(true);
    expect(events.find((e) => e.phase === 'complete')?.metadata).toMatchObject({
      total: 2,
      done: 2,
      failed: 0,
    });
  });

  it('运行中取消后记录 skip 事件', async () => {
    const queueId = `kb-queue-cancel-${Date.now()}`;
    const queue = new TaskQueue({ queueId });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    queue.enqueue('a', '任务A', async () => {
      await gate;
      return 1;
    });
    queue.enqueue('b', '任务B', async () => 2);
    const runPromise = queue.run();
    await new Promise((resolve) => setTimeout(resolve, 2));
    queue.cancelAll();
    release();
    await runPromise;

    const events = getBackgroundTaskLog(100).filter(
      (e) => e.task === `task-queue:${queueId}`
    );
    expect(events.some((e) => e.phase === 'skip')).toBe(true);
  });
});
