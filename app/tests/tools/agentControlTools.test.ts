/**
 * 子代理控制面工具（Phase 2 Task 2-2）：
 * wait_agent 超时/完成/取消、interrupt_agent 祖先校验、followup_task 排队投递、close_agent 连后代关闭、resume_agent 新运行。
 */
import { describe, expect, it } from 'bun:test';
import {
  createAgentControlTools,
  type AgentControlDeps,
  type AgentControlRunRow,
} from '../../src/tools/agentControlTools';

function makeDeps(overrides: Partial<AgentControlDeps> = {}): AgentControlDeps {
  let now = 0;
  const rows = new Map<string, AgentControlRunRow>();
  const deps: AgentControlDeps = {
    getBackend: () => ({
      getActiveAgents: () => [],
      stopAgent: async () => true,
      execute: async () => ({
        success: true,
        metadata: { agentId: 'new-agent' },
      }),
    }),
    getRun: async (id) => rows.get(id) ?? null,
    listDescendants: async (id) => {
      if (id === 'root') {
        return [
          { toolCallId: 'child', status: 'running', parentAgentId: 'root' },
          { toolCallId: 'grand', status: 'running', parentAgentId: 'child' },
        ];
      }
      return [];
    },
    closeEdge: async () => true,
    deliverMessage: async () => ({ delivered: true, queued: true }),
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
    ...overrides,
  };
  return deps;
}

function toolMap(deps: AgentControlDeps) {
  return new Map(
    createAgentControlTools(deps).map((tool) => [tool.name, tool])
  );
}

describe('agentControlTools', () => {
  it('wait_agent：活跃态超时返回 timeout；磁盘终态返回 completed', async () => {
    let active = true;
    const deps = makeDeps({
      getBackend: () => ({
        getActiveAgents: () =>
          active ? [{ id: 'a1', status: 'running' }] : [],
      }),
      getRun: async (id) =>
        id === 'a1'
          ? {
              toolCallId: 'a1',
              status: 'completed',
            }
          : null,
    });
    const tools = toolMap(deps);
    const wait = tools.get('wait_agent')!;

    const timedOut = await wait.execute(
      { agentId: 'a1', timeoutMs: 100 },
      {} as never
    );
    expect(timedOut.success).toBe(true);
    expect(timedOut.data).toMatchObject({ status: 'timeout' });

    active = false;
    const done = await wait.execute(
      { agentId: 'a1', timeoutMs: 100 },
      {} as never
    );
    expect(done.data).toMatchObject({ status: 'completed' });
  });

  it('interrupt_agent：非祖先被拒；根会话调用 stopAgent 透传 requesterSessionId', async () => {
    const stopCalls: unknown[][] = [];
    const deps = makeDeps({
      getBackend: () => ({
        getActiveAgents: () => [],
        stopAgent: async (id, opts) => {
          stopCalls.push([id, opts]);
          return true;
        },
      }),
      getRun: async (id) =>
        id === 'child'
          ? { toolCallId: 'child', status: 'running', parentAgentId: 'root' }
          : id === 'root'
            ? { toolCallId: 'root', status: 'running' }
            : null,
    });
    const tools = toolMap(deps);
    const interrupt = tools.get('interrupt_agent')!;

    const forbidden = await interrupt.execute({ agentId: 'child' }, {
      agentId: 'other',
      sessionId: 's1',
    } as never);
    expect(forbidden.success).toBe(false);
    expect(forbidden.error).toContain('AGENT_INTERRUPT_FORBIDDEN');

    const allowed = await interrupt.execute({ agentId: 'child' }, {
      agentId: 'root',
      sessionId: 's1',
    } as never);
    expect(allowed.success).toBe(true);
    expect(stopCalls[0]).toEqual([
      'child',
      expect.objectContaining({ requesterSessionId: 's1' }),
    ]);
  });

  it('followup_task：活跃代理投递成功；非活跃拒绝（不伪造）', async () => {
    let active = true;
    const delivered: string[] = [];
    const deps = makeDeps({
      getBackend: () => ({
        getActiveAgents: () =>
          active ? [{ id: 'a1', status: 'running' }] : [],
      }),
      deliverMessage: async (id, prompt) => {
        delivered.push(`${id}:${prompt}`);
        return { delivered: true, queued: true };
      },
    });
    const tools = toolMap(deps);
    const followup = tools.get('followup_task')!;

    const ok = await followup.execute({ agentId: 'a1', prompt: 'next' }, {
      sessionId: 's1',
    } as never);
    expect(ok.success).toBe(true);
    expect(delivered).toEqual(['a1:next']);

    active = false;
    const inactive = await followup.execute({ agentId: 'a1', prompt: 'next' }, {
      sessionId: 's1',
    } as never);
    expect(inactive.success).toBe(false);
    expect(inactive.error).toContain('AGENT_NOT_ACTIVE');
  });

  it('close_agent：连后代一起停止并关闭父子边', async () => {
    const stopped: string[] = [];
    const closed: string[] = [];
    const deps = makeDeps({
      getBackend: () => ({
        getActiveAgents: () => [{ id: 'root', status: 'running' }],
        stopAgent: async (id) => {
          stopped.push(id);
          return true;
        },
      }),
      getRun: async (id) =>
        id === 'root' ? { toolCallId: 'root', status: 'running' } : null,
      closeEdge: async (id) => {
        closed.push(id);
        return true;
      },
    });
    const tools = toolMap(deps);
    const close = tools.get('close_agent')!;
    const res = await close.execute({ agentId: 'root' }, {
      sessionId: 's1',
    } as never);
    expect(res.success).toBe(true);
    expect(stopped.sort()).toEqual(['child', 'grand', 'root']);
    expect(closed.sort()).toEqual(['child', 'grand', 'root']);
  });

  it('resume_agent：历史记录存在 ⇒ 启动续跑并返回新 agentId；不存在 ⇒ not_found', async () => {
    const deps = makeDeps({
      getBackend: () => ({
        getActiveAgents: () => [],
        execute: async () => ({
          success: true,
          executionId: 'new-agent',
          metadata: { agentId: 'new-agent' },
        }),
      }),
      getRun: async (id) =>
        id === 'old'
          ? {
              toolCallId: 'old',
              status: 'completed',
              agentType: 'general',
              name: 'old',
            }
          : null,
    });
    const tools = toolMap(deps);
    const resume = tools.get('resume_agent')!;

    const ok = await resume.execute({ agentId: 'old', prompt: 'continue' }, {
      sessionId: 's1',
    } as never);
    expect(ok.success).toBe(true);
    expect(ok.data).toMatchObject({
      resumed: true,
      previousAgentId: 'old',
      agentId: 'new-agent',
    });

    const missing = await resume.execute(
      { agentId: 'missing', prompt: 'continue' },
      { sessionId: 's1' } as never
    );
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('AGENT_NOT_FOUND');
  });

  it('控制链路（注入后端行为）：followup → wait → interrupt → close → resume', async () => {
    const active = new Set(['root', 'child']);
    const rows = new Map<string, AgentControlRunRow>([
      ['root', { toolCallId: 'root', status: 'running' }],
      [
        'child',
        {
          toolCallId: 'child',
          status: 'running',
          parentAgentId: 'root',
        },
      ],
    ]);
    const delivered: string[] = [];
    const deps = makeDeps({
      getBackend: () => ({
        getActiveAgents: () =>
          [...active].map((id) => ({ id, status: 'running' })),
        stopAgent: async (id) => {
          active.delete(id);
          return true;
        },
        execute: async () => ({
          success: true,
          metadata: { agentId: 'resumed-agent' },
        }),
      }),
      getRun: async (id) => rows.get(id) ?? null,
      listDescendants: async (id) =>
        id === 'root'
          ? [{ toolCallId: 'child', status: 'running', parentAgentId: 'root' }]
          : [],
      deliverMessage: async (id, prompt) => {
        delivered.push(`${id}:${prompt}`);
        return { delivered: true, queued: true };
      },
    });
    const tools = toolMap(deps);
    const ctx = { agentId: 'root', sessionId: 's1' } as never;

    expect(
      (
        await tools
          .get('followup_task')!
          .execute({ agentId: 'child', prompt: '继续' }, ctx)
      ).success
    ).toBe(true);
    expect(delivered).toEqual(['child:继续']);

    // child 终态后 wait 立即返回 completed（保留 parentAgentId 供祖先校验）
    rows.set('child', {
      toolCallId: 'child',
      status: 'completed',
      parentAgentId: 'root',
    });
    active.delete('child');
    const waited = await tools
      .get('wait_agent')!
      .execute({ agentId: 'child', timeoutMs: 10 }, ctx);
    expect(waited.data).toMatchObject({ status: 'completed' });

    const interrupted = await tools
      .get('interrupt_agent')!
      .execute({ agentId: 'root' }, {
        agentId: 'root',
        sessionId: 's1',
      } as never);
    expect(interrupted.success).toBe(true);

    const closed = await tools
      .get('close_agent')!
      .execute({ agentId: 'root' }, ctx);
    expect(closed.success).toBe(true);

    rows.set('root', { toolCallId: 'root', status: 'completed' });
    const resumed = await tools
      .get('resume_agent')!
      .execute({ agentId: 'root', prompt: '继续' }, {
        sessionId: 's1',
      } as never);
    expect(resumed.success).toBe(true);
    expect(resumed.data).toMatchObject({ agentId: 'resumed-agent' });
  });

  it('跨会话/非祖先控制被拒：wait/followup/close/resume fail-closed', async () => {
    const stopped: string[] = [];
    const closed: string[] = [];
    const executed: string[] = [];
    const deps = makeDeps({
      getBackend: () => ({
        getActiveAgents: () => [
          { id: 'victim', name: 'victim', status: 'running' },
        ],
        stopAgent: async (id) => {
          stopped.push(id);
          return true;
        },
        execute: async (input) => {
          executed.push(String(input.description));
          return { success: true, metadata: { agentId: 'new' } };
        },
      }),
      getRun: async (id) =>
        id === 'victim'
          ? {
              toolCallId: 'victim',
              status: 'completed',
              sessionId: 'sess-owner',
              agentType: 'general',
              name: 'victim',
            }
          : null,
      closeEdge: async (id) => {
        closed.push(id);
        return true;
      },
    });
    const tools = toolMap(deps);
    const stranger = { sessionId: 'sess-stranger' } as never;

    const waited = await tools
      .get('wait_agent')!
      .execute({ agentId: 'victim', timeoutMs: 10 }, stranger);
    expect(waited.success).toBe(false);
    expect(waited.error).toContain('AGENT_WAIT_FORBIDDEN');

    const followed = await tools
      .get('followup_task')!
      .execute({ agentId: 'victim', prompt: 'x' }, stranger);
    expect(followed.success).toBe(false);
    expect(followed.error).toContain('AGENT_FOLLOWUP_FORBIDDEN');

    const closedRes = await tools
      .get('close_agent')!
      .execute({ agentId: 'victim' }, stranger);
    expect(closedRes.success).toBe(false);
    expect(closedRes.error).toContain('AGENT_CLOSE_FORBIDDEN');
    expect(stopped).toEqual([]);
    expect(closed).toEqual([]);

    const resumed = await tools
      .get('resume_agent')!
      .execute({ agentId: 'victim', prompt: 'continue' }, stranger);
    expect(resumed.success).toBe(false);
    expect(resumed.error).toContain('AGENT_RESUME_FORBIDDEN');
    expect(executed).toEqual([]);

    const owner = { sessionId: 'sess-owner' } as never;
    const ownerClosed = await tools
      .get('close_agent')!
      .execute({ agentId: 'victim' }, owner);
    expect(ownerClosed.success).toBe(true);
    expect(closed).toEqual(['victim']);
  });

  it('agents_list 提供 list_agents 别名（单一实现）', async () => {
    const { AgentsListTool } = await import('@openliri/tool-agent');
    expect(new AgentsListTool().aliases).toEqual(['list_agents']);
  });
});
