/**
 * AgentSwarm 回灌重试 token 统计回归（issue #1164）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentSwarm } from '../../../src/tasks/swarm/AgentSwarm';

describe('AgentSwarm 回灌重试 token 统计（issue #1164）', () => {
  test('重试 worker 消耗 token 后复检 verifier 抛错仍计入 totalTokens', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const result = await new AgentSwarm().run({
      tasks: [{ id: 'w1', description: '任务一' }],
      goal: 'g',
      executor: async ({ systemPrompt }) => {
        if (systemPrompt.includes('verifier')) {
          verifierCalls++;
          if (verifierCalls === 1) {
            return {
              output: '{"pass":false,"feedback":"请修正"}',
              ok: true,
              timedOut: false,
            };
          }
          throw new Error('verifier crash after retry');
        }
        workerCalls++;
        if (workerCalls === 1) {
          return { output: 'v1', ok: true, timedOut: false, tokens: 10 };
        }
        return { output: 'v2', ok: true, timedOut: false, tokens: 100 };
      },
      enableVerify: true,
      enableVerifyRetry: true,
      enableSynthesize: false,
    });

    expect(result.workers[0]?.retried).toBe(true);
    expect(result.totalTokens).toBe(110);
  });
});
