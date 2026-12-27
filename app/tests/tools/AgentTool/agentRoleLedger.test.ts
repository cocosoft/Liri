/**
 * Agent 运行台账与角色运行态关联（issue #272）
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import {
  AgentRunLedger,
  resetAgentRunLedger,
} from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';
import type { Tool } from '../../../src/tools/types/Tool';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

beforeEach(() => {
  resetAgentRunLedger();
  setAgentToolManager(() => ['grep', 'agent'].map(fakeTool));
});

afterEach(() => {
  resetAgentRunLedger();
  setAgentToolManager(() => []);
});

describe('AgentRunLedger roleAgentId（issue #272）', () => {
  test('setRoleAgentId 投影生效、幂等、未知 run 返回 false', () => {
    const ledger = new AgentRunLedger();
    ledger.register({ id: 'run-1', name: 'A', type: 'custom' });
    ledger.register({ id: 'run-2', name: 'B', type: 'custom' });

    expect('roleAgentId' in (ledger.viewActive('run-1') ?? {})).toBe(false);
    expect(ledger.setRoleAgentId('run-1', 'architect')).toBe(true);
    expect(ledger.viewActive('run-1')?.roleAgentId).toBe('architect');
    expect(ledger.setRoleAgentId('run-1', 'architect')).toBe(true);
    expect(ledger.setRoleAgentId('ghost', 'x')).toBe(false);
  });

  test('AgentTool 以 DB 角色执行时活跃投影带 roleAgentId', async () => {
    const tool = new AgentTool();
    let active: Array<{ id: string; roleAgentId?: string }> = [];
    Reflect.set(tool, 'engine', {
      execute: async () => {
        active = tool.getActiveAgents() as Array<{
          id: string;
          roleAgentId?: string;
        }>;
        return { output: 'ok', completed: true, timedOut: false };
      },
      abort: () => true,
      ownerSessionId: () => undefined,
    });
    Reflect.set(tool, 'resolveAgentDescriptor', async () => ({
      ok: true,
      source: 'role-store',
      systemPrompt: 'ROLE',
      canDelegate: false,
    }));

    const result = await tool.execute({
      description: '角色任务',
      prompt: '做点事',
      subagent_type: 'Architect',
      runId: 'role-run-272',
    });

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(active.find((a) => a.id === 'role-run-272')?.roleAgentId).toBe(
      'architect'
    );
  });
});
