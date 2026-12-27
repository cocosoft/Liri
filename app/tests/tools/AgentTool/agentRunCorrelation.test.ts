/**
 * AgentTool 内部 runId 关联（issue #136）
 *
 * Coordinator 传入 taskId 作为 runId，AgentTool 必须用它作为实际台账/引擎 run id，
 * 否则 stopAgent(taskId) 永远无法命中运行中的 run；同时 runId 不得出现在模型可见参数中。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import {
  getAgentRunLedger,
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

function installEngine(tool: AgentTool): { agentIds: string[] } {
  const capture = { agentIds: [] as string[] };
  Reflect.set(tool, 'engine', {
    execute: async (params: { agentId: string }) => {
      capture.agentIds.push(params.agentId);
      return { output: 'ok', completed: true, timedOut: false };
    },
    abort: () => true,
    ownerSessionId: () => undefined,
  });
  return capture;
}

function installResolver(tool: AgentTool): void {
  Reflect.set(tool, 'resolveAgentDescriptor', async () => ({
    ok: true,
    source: 'role-store',
    systemPrompt: 'ROLE',
    canDelegate: false,
  }));
}

describe('AgentTool runId 关联（issue #136）', () => {
  beforeEach(() => {
    resetAgentRunLedger();
    setAgentToolManager(() => ['grep', 'agent'].map(fakeTool));
  });

  afterEach(() => {
    resetAgentRunLedger();
    setAgentToolManager(() => []);
  });

  test('execute 使用传入 runId 作为实际 run id', async () => {
    const tool = new AgentTool();
    const capture = installEngine(tool);
    installResolver(tool);

    const result = await tool.execute({
      description: '关联任务',
      prompt: '做点事',
      subagent_type: 'architect',
      runId: 'task-136-correlated',
    });

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(capture.agentIds).toEqual(['task-136-correlated']);
  });

  test('runId 不暴露在模型可见参数 schema 中', () => {
    const tool = new AgentTool();
    const names = tool.params.map((p) => p.name);
    expect(names).not.toContain('runId');
    expect(getAgentRunLedger().listActive()).toHaveLength(0);
  });
});
