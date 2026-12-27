/**
 * AgentSwarm 并发上限归一回归（issue #471）：
 * 非法 maxConcurrency（0 / 负数 / NaN / 小数）不得死循环、空跑或挂死。
 */
import { describe, expect, test } from 'bun:test';
import { AgentSwarm } from '../../../src/tasks/swarm/AgentSwarm';

function makeExecutor() {
  const calls: string[] = [];
  const executor = async ({ userPrompt }: { userPrompt: string }) => {
    calls.push(userPrompt);
    return { output: 'ok', ok: true };
  };
  return { calls, executor };
}

const tasks = [
  { id: 't1', description: 'A' },
  { id: 't2', description: 'B' },
  { id: 't3', description: 'C' },
];

describe('AgentSwarm 并发上限归一（issue #471）', () => {
  test('maxConcurrency=NaN ⇒ 回退默认并发并执行全部 worker', async () => {
    const { executor, calls } = makeExecutor();
    const result = await new AgentSwarm().run({
      tasks,
      goal: 'g',
      executor,
      maxConcurrency: Number.NaN,
      enableVerify: false,
      enableSynthesize: false,
    });

    expect(result.workers).toHaveLength(tasks.length);
    expect(calls).toHaveLength(tasks.length);
    expect(result.allPassed).toBe(true);
  });

  test('maxConcurrency=0 / 负数 / 小数 ⇒ 归一为至少 1 并执行全部 worker', async () => {
    for (const maxConcurrency of [0, -2, 0.5]) {
      const { executor, calls } = makeExecutor();
      const result = await new AgentSwarm().run({
        tasks,
        goal: 'g',
        executor,
        maxConcurrency,
        enableVerify: false,
        enableSynthesize: false,
      });

      expect(result.workers).toHaveLength(tasks.length);
      expect(calls).toHaveLength(tasks.length);
      expect(result.allPassed).toBe(true);
    }
  });
});
