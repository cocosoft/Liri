/**
 * AgentSwarm 回灌重试预算并发回归（issue #663）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentSwarm } from '../../../src/tasks/swarm/AgentSwarm';

describe('AgentSwarm 回灌重试预算并发（issue #663）', () => {
  test('并发门禁下预算检查原子：首个回灌超预算后其余 worker 不再回灌', async () => {
    const calls = { workers: 0, verifiers: 0, retries: 0 };
    const executor = async ({ userPrompt }: { userPrompt: string }) => {
      if (userPrompt.includes('上一轮未通过门禁')) {
        calls.retries++;
        return { output: 'fixed', ok: true, timedOut: false, tokens: 15 };
      }
      if (userPrompt.includes('你的子任务')) {
        calls.workers++;
        return {
          output: `draft-${calls.workers}`,
          ok: true,
          timedOut: false,
          tokens: 1,
        };
      }
      if (userPrompt.includes('worker 输出')) {
        calls.verifiers++;
        const passed = userPrompt.includes('worker 输出:\nfixed');
        return {
          output: JSON.stringify({
            pass: passed,
            feedback: passed ? '通过' : '缺少结论',
          }),
          ok: true,
          timedOut: false,
          tokens: 1,
        };
      }
      return { output: 'synth', ok: true, timedOut: false, tokens: 1 };
    };

    const result = await new AgentSwarm().run({
      tasks: [
        { id: 'w1', description: '任务一' },
        { id: 'w2', description: '任务二' },
      ],
      goal: 'g',
      executor,
      maxConcurrency: 2,
      enableVerify: true,
      enableVerifyRetry: true,
      verifyRetryTokenBudget: 10,
      enableSynthesize: false,
    });

    expect(calls.retries).toBe(1);
    expect(result.workers.filter((w) => w.retried === true)).toHaveLength(1);
    expect(result.workers.filter((w) => w.verify === 'passed')).toHaveLength(1);
    expect(result.workers.filter((w) => w.verify === 'failed')).toHaveLength(1);
    expect(result.totalTokens).toBe(17);
    expect(result.allPassed).toBe(false);
  });
});
