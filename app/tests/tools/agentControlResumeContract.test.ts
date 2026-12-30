/**
 * resume_agent 输入约束与失败识别回归（issue #2606 / #2605）。
 */
import { describe, expect, it } from 'bun:test';
import {
  createAgentControlTools,
  type AgentControlBackend,
  type AgentControlDeps,
  type AgentControlRunRow,
} from '../../src/tools/agentControlTools';
import { ToolExecutionStatus } from '../../src/tools/types/ToolResult';

function setup(
  row: AgentControlRunRow,
  executeResult: Awaited<
    ReturnType<NonNullable<AgentControlBackend['execute']>>
  >
) {
  const executed: Array<Record<string, unknown>> = [];
  const deps: AgentControlDeps = {
    getBackend: () => ({
      getActiveAgents: () => [],
      stopAgent: async () => true,
      execute: async (input) => {
        executed.push(input);
        return executeResult;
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

describe('resume_agent 输入约束与失败识别（issue #2606 / #2605）', () => {
  it('历史 name 超过 100 字符时 description 截断到 100 字符内', async () => {
    const longName = 'n'.repeat(150);
    const { resume, executed } = setup(
      {
        toolCallId: 'old-long',
        status: 'completed',
        agentType: 'general',
        name: longName,
      },
      {
        success: true,
        status: ToolExecutionStatus.SUCCESS,
        metadata: { agentId: 'new-agent' },
      }
    );

    const res = await resume.execute(
      { agentId: 'old-long', prompt: '继续' },
      {} as never
    );

    expect(res.success).toBe(true);
    expect(executed).toHaveLength(1);
    const description = executed[0]!.description as string;
    expect(description.length).toBeLessThanOrEqual(100);
    expect(description.startsWith('resume ')).toBe(true);
  });

  it('backend 返回 ToolExecutionStatus.FAILURE（无 success 字段）时不得报成功', async () => {
    const { resume } = setup(
      {
        toolCallId: 'old-fail',
        status: 'completed',
        agentType: 'general',
        name: 'old',
      },
      {
        status: ToolExecutionStatus.FAILURE,
        error: 'engine failed',
        metadata: {},
      }
    );

    const res = await resume.execute(
      { agentId: 'old-fail', prompt: '继续' },
      {} as never
    );

    expect(res.success).toBe(false);
    expect(String(res.error)).toContain('AGENT_RESUME_FAILED');
  });

  it('backend 仅返回非空 error 且无 success=true 时不得报成功', async () => {
    const { resume } = setup(
      {
        toolCallId: 'old-error-only',
        status: 'completed',
        agentType: 'general',
        name: 'old',
      },
      { error: 'boom' }
    );

    const res = await resume.execute(
      { agentId: 'old-error-only', prompt: '继续' },
      {} as never
    );

    expect(res.success).toBe(false);
    expect(String(res.error)).toContain('AGENT_RESUME_FAILED');
  });
});
