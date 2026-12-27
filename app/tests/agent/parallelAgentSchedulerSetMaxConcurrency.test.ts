/**
 * ParallelAgentScheduler 动态 setMaxConcurrency 回归（issue #614）：
 * 上限变更不得丢失在途计数与等待队列。
 */
import { describe, expect, test } from 'bun:test';
import {
  ParallelAgentScheduler,
  type ScheduledAgentTask,
} from '@openliri/agent/moa/ParallelAgentScheduler';

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeTasks(ids: string[]): ScheduledAgentTask[] {
  return ids.map((id) => ({
    agentId: id,
    description: `task-${id}`,
    prompt: `p-${id}`,
    timeoutMs: 5000,
  }));
}

function makeScheduler(
  gates: Record<string, Deferred>,
  started: string[],
  maxConcurrency: number
): ParallelAgentScheduler {
  return new ParallelAgentScheduler(
    {
      execute: async (task) => {
        started.push(task.agentId);
        await gates[task.agentId]!.promise;
        return { content: `ok-${task.agentId}`, tokensUsed: 1 };
      },
    },
    5000,
    maxConcurrency
  );
}

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

describe('ParallelAgentScheduler.setMaxConcurrency 状态保持（issue #614）', () => {
  test('上调并发上限：立即唤醒旧队列中的等待任务', async () => {
    const gates = { a0: deferred(), a1: deferred(), a2: deferred() };
    const started: string[] = [];
    const scheduler = makeScheduler(gates, started, 1);

    const run = scheduler.executeAll(makeTasks(['a0', 'a1', 'a2']));
    await flush();
    expect(started).toEqual(['a0']);

    scheduler.setMaxConcurrency(3);
    await flush();
    expect(started).toEqual(['a0', 'a1', 'a2']);

    for (const gate of Object.values(gates)) gate.resolve();
    const result = await run;
    expect(result.results).toHaveLength(3);
    expect(result.completedCount).toBe(3);
  });

  test('下调并发上限：保留在途计数，不唤醒超限任务', async () => {
    const gates = { a0: deferred(), a1: deferred(), a2: deferred() };
    const started: string[] = [];
    const scheduler = makeScheduler(gates, started, 2);

    const run = scheduler.executeAll(makeTasks(['a0', 'a1', 'a2']));
    await flush();
    expect(started).toEqual(['a0', 'a1']);

    scheduler.setMaxConcurrency(1);
    gates.a0.resolve();
    await flush();
    // 在途仍有 a1（1 个），新上限 1 ⇒ a2 不得启动
    expect(started).toEqual(['a0', 'a1']);

    gates.a1.resolve();
    await flush();
    expect(started).toEqual(['a0', 'a1', 'a2']);

    gates.a2.resolve();
    const result = await run;
    expect(result.results).toHaveLength(3);
    expect(result.completedCount).toBe(3);
  });
});
