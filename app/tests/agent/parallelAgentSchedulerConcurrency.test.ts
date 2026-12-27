/**
 * ParallelAgentScheduler 并发上限归一回归（issue #471）：
 * 构造 / setMaxConcurrency 传入 0 / 负数 / NaN / 小数不得永久挂起。
 */
import { describe, expect, test } from 'bun:test';
import {
  ParallelAgentScheduler,
  type ScheduledAgentTask,
} from '@openliri/agent/moa/ParallelAgentScheduler';

function makeTasks(count: number): ScheduledAgentTask[] {
  return Array.from({ length: count }, (_, i) => ({
    agentId: `a${i}`,
    description: `task-${i}`,
    prompt: `p${i}`,
    timeoutMs: 1000,
  }));
}

function makeExecutor() {
  return {
    execute: async (task: ScheduledAgentTask) => ({
      content: `ok-${task.agentId}`,
      tokensUsed: 1,
    }),
  };
}

async function withDeadline<T>(promise: Promise<T>, ms = 500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`scheduler hung > ${ms}ms`)),
          ms
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe('ParallelAgentScheduler 并发上限归一（issue #471）', () => {
  test('构造 maxConcurrency=NaN / 0 / 负数 / 小数 ⇒ 在期限内执行完成全部任务', async () => {
    for (const maxConcurrency of [Number.NaN, 0, -2, 0.5]) {
      const scheduler = new ParallelAgentScheduler(
        makeExecutor(),
        1000,
        maxConcurrency
      );
      const result = await withDeadline(scheduler.executeAll(makeTasks(3)));
      expect(result.results).toHaveLength(3);
      expect(result.completedCount).toBe(3);
      expect(result.failedCount).toBe(0);
    }
  });

  test('setMaxConcurrency(0 / 负数) ⇒ 归一后仍可完成后续调度', async () => {
    for (const maxConcurrency of [0, -2]) {
      const scheduler = new ParallelAgentScheduler(makeExecutor(), 1000, 2);
      scheduler.setMaxConcurrency(maxConcurrency);
      const result = await withDeadline(scheduler.executeAll(makeTasks(2)));
      expect(result.results).toHaveLength(2);
      expect(result.completedCount).toBe(2);
    }
  });
});
