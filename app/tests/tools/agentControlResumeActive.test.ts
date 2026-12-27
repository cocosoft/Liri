/**
 * resume_agent 活跃目标拒绝回归（issue #919）。
 */
import { describe, expect, test } from 'bun:test';
import {
  createAgentControlTools,
  type AgentControlDeps,
  type AgentControlRunRow,
} from '../../src/tools/agentControlTools';

function setup(options: {
  rowStatus: string;
  active: boolean;
}): { deps: AgentControlDeps; executed: string[] } {
  const executed: string[] = [];
  const row: AgentControlRunRow = {
    toolCallId: 'old-run',
    status: options.rowStatus,
    agentType: 'general',
    name: 'old',
  };
  const deps: AgentControlDeps = {
    getBackend: () => ({
      getActiveAgents: () =>
        options.active ? [{ id: 'old-run', status: 'running' }] : [],
      execute: async () => {
        executed.push('called');
        return { success: true, metadata: { agentId: 'new-agent' } };
      },
    }),
    getRun: async (id) => (id === 'old-run' ? row : null),
    listDescendants: async () => [],
    closeEdge: async () => true,
    deliverMessage: async () => ({ delivered: true, queued: true }),
    sleep: async () => undefined,
    now: () => 0,
  };
  return { deps, executed };
}

function resumeTool(deps: AgentControlDeps) {
  return createAgentControlTools(deps).find(
    (t) => t.name === 'resume_agent'
  )!;
}

describe('resume_agent 活跃目标拒绝（issue #919）', () => {
  test('历史行 running ⇒ 拒绝且不启动续跑', async () => {
    const { deps, executed } = setup({ rowStatus: 'running', active: false });
    const resume = resumeTool(deps);
    const res = await resume.execute(
      { agentId: 'old-run', prompt: 'continue' },
      { sessionId: 's1' } as never
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain('AGENT_ALREADY_ACTIVE');
    expect(executed).toEqual([]);
  });

  test('历史行 completed 但仍在活跃列表 ⇒ 拒绝', async () => {
    const { deps, executed } = setup({ rowStatus: 'completed', active: true });
    const resume = resumeTool(deps);
    const res = await resume.execute(
      { agentId: 'old-run', prompt: 'continue' },
      { sessionId: 's1' } as never
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain('AGENT_ALREADY_ACTIVE');
    expect(executed).toEqual([]);
  });

  test('终态且不活跃 ⇒ 正常启动续跑', async () => {
    const { deps, executed } = setup({ rowStatus: 'completed', active: false });
    const resume = resumeTool(deps);
    const res = await resume.execute(
      { agentId: 'old-run', prompt: 'continue' },
      { sessionId: 's1' } as never
    );
    expect(res.success).toBe(true);
    expect(executed).toHaveLength(1);
  });
});
