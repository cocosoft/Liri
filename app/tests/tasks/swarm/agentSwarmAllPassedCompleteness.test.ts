/**
 * AgentSwarm.allPassed 未投递任务完整性回归（issue #876）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentSwarm } from '../../../src/tasks/swarm/AgentSwarm';

describe('AgentSwarm allPassed 任务覆盖完整性（issue #876）', () => {
  test('部分任务因取消未投递 ⇒ allPassed=false（verify=false）', async () => {
    const controller = new AbortController();
    const result = await new AgentSwarm().run({
      tasks: [
        { id: 't1', description: 'A' },
        { id: 't2', description: 'B' },
        { id: 't3', description: 'C' },
      ],
      goal: 'g',
      executor: async () => {
        controller.abort();
        return { output: 'ok', ok: true };
      },
      maxConcurrency: 1,
      enableVerify: false,
      enableSynthesize: false,
      signal: controller.signal,
    });

    expect(result.cancelled).toBe(true);
    expect(result.workers).toHaveLength(1);
    expect(result.allPassed).toBe(false);
  });
});
