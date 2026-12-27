/**
 * AgentSwarm synthesizer ok/timedOut fail-closed 回归（issue #989）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentSwarm } from '../../../src/tasks/swarm/AgentSwarm';

describe('AgentSwarm synthesizer 未完成结果校验（issue #989）', () => {
  test('synthesizer ok=false/timedOut=true 带部分输出 ⇒ 跳过合成', async () => {
    const result = await new AgentSwarm().run({
      tasks: [{ id: 'w1', description: '任务一' }],
      goal: 'g',
      executor: async ({ systemPrompt }) => {
        if (systemPrompt.includes('synthesizer')) {
          return {
            output: 'partial-synth',
            ok: false,
            timedOut: true,
          };
        }
        return { output: 'worker-out', ok: true, timedOut: false };
      },
      enableVerify: false,
      enableSynthesize: true,
    });

    expect(result.synthesized).toBe('');
    expect(result.workers[0]?.ok).toBe(true);
  });
});
