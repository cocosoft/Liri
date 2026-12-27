/**
 * AgentSwarm verifier ok/timedOut fail-closed 回归（issue #913）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentSwarm } from '../../../src/tasks/swarm/AgentSwarm';

describe('AgentSwarm verifier 未完成结果校验（issue #913）', () => {
  test('verifier ok=false/timedOut=true 但输出含 pass:true ⇒ 判不过', async () => {
    const result = await new AgentSwarm().run({
      tasks: [{ id: 'w1', description: '任务一' }],
      goal: 'g',
      executor: async ({ agentType }) => {
        if (agentType === 'verification') {
          return {
            output: '{"pass":true,"feedback":"通过"}',
            ok: false,
            timedOut: true,
          };
        }
        return { output: 'draft', ok: true, timedOut: false };
      },
      enableVerify: true,
      enableVerifyRetry: false,
      enableSynthesize: false,
    });

    expect(result.workers[0]?.verify).toBe('failed');
    expect(result.workers[0]?.ok).toBe(false);
    expect(result.workers[0]?.feedback).toContain('verifier 执行未完成');
    expect(result.allPassed).toBe(false);
  });
});
