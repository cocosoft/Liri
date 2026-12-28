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

describe('followup_task 名称寻址投递目标（issue #670 / #1220）', () => {
  it('同名活跃 run 时按名称调用 ⇒ AGENT_AMBIGUOUS 拒绝且不投递', async () => {
    const { followup, delivered } = setup();
    const res = await followup.execute(
      {
        agentId: 'shared',
        prompt: 'next',
      },
      {} as never
    );
    expect(res.success).toBe(false);
    expect(res.failureKind).toBe('invalid_input');
    expect(String(res.error)).toContain('AGENT_AMBIGUOUS');
    expect(delivered).toEqual([]);
  });

  it('按 id 调用行为不变', async () => {
    const { followup, delivered } = setup();
    const res = await followup.execute(
      {
        agentId: 'run-b',
        prompt: 'next',
      },
      {} as never
    );
    expect(res.success).toBe(true);
    expect(delivered).toEqual(['run-b']);
  });
});
