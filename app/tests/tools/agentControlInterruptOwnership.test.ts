/**
 * interrupt_agent 工具层归属校验回归（issue #685）。
 */
import { describe, expect, it } from 'bun:test';
import {
  createAgentControlTools,
  type AgentControlDeps,
} from '../../src/tools/agentControlTools';

function setup() {
  const stopped: Array<{ id: string; opts?: unknown }> = [];
  const deps: AgentControlDeps = {
    getBackend: () => ({
      getActiveAgents: () => [
        { id: 'victim', name: 'victim', status: 'running' },
      ],
      stopAgent: async (id, opts) => {
        stopped.push({ id, opts });
        return true;
      },
    }),
    getRun: async (id) =>
      id === 'victim'
        ? {
            toolCallId: 'victim',
            status: 'running',
            sessionId: 'sess-owner',
          }
        : null,
    listDescendants: async () => [],
    closeEdge: async () => true,
    deliverMessage: async () => ({ delivered: true, queued: true }),
    sleep: async () => undefined,
    now: () => 0,
  };
  const interrupt = createAgentControlTools(deps).find(
    (t) => t.name === 'interrupt_agent'
  )!;
  return { interrupt, stopped };
}

describe('interrupt_agent 工具层归属校验（issue #685）', () => {
  it('根会话跨会话中断 ⇒ fail-closed 且不调用 stopAgent', async () => {
    const { interrupt, stopped } = setup();
    const res = await interrupt.execute(
      { agentId: 'victim' },
      { sessionId: 'sess-stranger' } as never
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain('AGENT_INTERRUPT_FORBIDDEN');
    expect(stopped).toEqual([]);
  });

  it('归属会话调用 ⇒ 放行并透传 requesterSessionId', async () => {
    const { interrupt, stopped } = setup();
    const res = await interrupt.execute(
      { agentId: 'victim' },
      { sessionId: 'sess-owner' } as never
    );
    expect(res.success).toBe(true);
    expect(stopped[0]?.id).toBe('victim');
    expect(stopped[0]?.opts).toMatchObject({
      requesterSessionId: 'sess-owner',
    });
  });

  it('无身份（CLI/测试直调）保持既有放行', async () => {
    const { interrupt, stopped } = setup();
    const res = await interrupt.execute({ agentId: 'victim' });
    expect(res.success).toBe(true);
    expect(stopped[0]?.id).toBe('victim');
  });
});
