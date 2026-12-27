/**
 * followup_task 名称寻址的投递目标回归（issue #670）。
 */
import { describe, expect, it } from 'bun:test';
import {
  createAgentControlTools,
  type AgentControlDeps,
} from '../../src/tools/agentControlTools';

function setup() {
  const delivered: string[] = [];
  const deps: AgentControlDeps = {
    getBackend: () => ({
      getActiveAgents: () => [
        { id: 'run-a', name: 'shared', status: 'running' },
        { id: 'run-b', name: 'shared', status: 'running' },
      ],
    }),
    getRun: async () => null,
    listDescendants: async () => [],
    closeEdge: async () => true,
    deliverMessage: async (id) => {
      delivered.push(id);
      return { delivered: true, queued: true };
    },
    sleep: async () => undefined,
    now: () => 0,
  };
  const followup = createAgentControlTools(deps).find(
    (t) => t.name === 'followup_task'
  )!;
  return { followup, delivered };
}

describe('followup_task 名称寻址投递目标（issue #670）', () => {
  it('同名活跃 run 时按名称定位后投递到已校验的 matched.id', async () => {
    const { followup, delivered } = setup();
    const res = await followup.execute({
      agentId: 'shared',
      prompt: 'next',
    });
    expect(res.success).toBe(true);
    expect(delivered).toEqual(['run-a']);
    expect((res.data as { agentId?: string }).agentId).toBe('run-a');
  });

  it('按 id 调用行为不变', async () => {
    const { followup, delivered } = setup();
    const res = await followup.execute({
      agentId: 'run-b',
      prompt: 'next',
    });
    expect(res.success).toBe(true);
    expect(delivered).toEqual(['run-b']);
  });
});
