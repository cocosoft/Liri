/**
 * AgentSwarm 回灌重试保留 tasks[].prompt 回归（issue #795）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentSwarm } from '../../../src/tasks/swarm/AgentSwarm';

describe('AgentSwarm 回灌重试任务提示词（issue #795）', () => {
  test('首轮与重试 worker 输入都包含 tasks[].prompt', async () => {
    const workerPrompts: string[] = [];
    let verifyCount = 0;

    const result = await new AgentSwarm().run({
      tasks: [
        {
          id: 'w1',
          description: '任务一',
          prompt: '必须包含XYZ约束',
        },
      ],
      goal: 'g',
      executor: async ({ userPrompt, agentType }) => {
        if (agentType === 'verification') {
          verifyCount++;
          return {
            output: JSON.stringify(
              verifyCount === 1
                ? { pass: false, feedback: '补充细节' }
                : { pass: true, feedback: '通过' }
            ),
            ok: true,
            timedOut: false,
            tokens: 1,
          };
        }
        workerPrompts.push(userPrompt);
        return {
          output: `draft-${workerPrompts.length}`,
          ok: true,
          timedOut: false,
          tokens: 1,
        };
      },
      enableVerify: true,
      enableVerifyRetry: true,
      enableSynthesize: false,
    });

    expect(workerPrompts).toHaveLength(2);
    expect(workerPrompts[0]).toContain('必须包含XYZ约束');
    expect(workerPrompts[1]).toContain('必须包含XYZ约束');
    expect(result.workers[0]?.verify).toBe('passed');
    expect(result.workers[0]?.retried).toBe(true);
  });
});
