/**
 * resume_agent 对历史 run 的 agentType 透传回归（issue #659）。
 */
import { describe, expect, it } from 'bun:test';
import {
  createAgentControlTools,
  type AgentControlDeps,
  type AgentControlRunRow,
} from '../../src/tools/agentControlTools';

function setup(row: AgentControlRunRow) {
  const executed: Array<Record<string, unknown>> = [];
  const deps: AgentControlDeps = {
    getBackend: () => ({
      getActiveAgents: () => [],
      stopAgent: async () => true,
      execute: async (input) => {
        executed.push(input);
        return { success: true, metadata: { agentId: 'new-agent' } };
      },
    }),
    getRun: async (id) => (id === row.toolCallId ? row : null),
    listDescendants: async () => [],
    closeEdge: async () => true,
    deliverMessage: async () => ({ delivered: true, queued: true }),
    sleep: async () => undefined,
    now: () => 0,
  };
  const resume = createAgentControlTools(deps).find(
    (t) => t.name === 'resume_agent'
  )!;
  return { resume, executed };
}

describe('resume_agent 类型透传（issue #659）', () => {
  it('历史 fork run ⇒ 不传内部伪类型 subagent_type', async () => {
    const { resume, executed } = setup({
      toolCallId: 'old-fork',
      status: 'completed',
      agentType: 'fork',
    });
    const res = await resume.execute(
      {
        agentId: 'old-fork',
        prompt: '继续',
      },
      {} as never
    );
    expect(res.success).toBe(true);
    expect(executed).toHaveLength(1);
    expect('subagent_type' in executed[0]!).toBe(false);
  });

  it('历史 custom run ⇒ 不传内部伪类型 subagent_type', async () => {
    const { resume, executed } = setup({
      toolCallId: 'old-custom',
      status: 'completed',
      agentType: 'custom',
    });
    const res = await resume.execute(
      {
        agentId: 'old-custom',
        prompt: '继续',
      },
      {} as never
    );
    expect(res.success).toBe(true);
    expect('subagent_type' in executed[0]!).toBe(false);
  });

  it('具体角色/内置类型仍原样透传', async () => {
    const { resume, executed } = setup({
      toolCallId: 'old-role',
      status: 'completed',
      agentType: 'architect',
    });
    const res = await resume.execute(
      {
        agentId: 'old-role',
        prompt: '继续',
      },
      {} as never
    );
    expect(res.success).toBe(true);
    expect(executed[0]?.subagent_type).toBe('architect');
  });
});
