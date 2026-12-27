/**
 * AgentTool.tasks[].model / tasks[].name 透传回归（issue #543）。
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import { getAgentRunStore } from '@openliri/tool-agent/AgentTool/AgentRunStore';
import type { Tool } from '../../../src/tools/types/Tool';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

interface EngineCallCapture {
  model?: string;
}

function installEngine(tool: AgentTool): EngineCallCapture[] {
  const calls: EngineCallCapture[] = [];
  Reflect.set(tool, 'engine', {
    execute: async (params: { model?: string }) => {
      calls.push({ model: params.model });
      return {
        output: 'ok',
        completed: true,
        timedOut: false,
        tokenUsage: { totalTokens: 1 },
      };
    },
    abort: () => true,
    ownerSessionId: () => undefined,
  });
  return calls;
}

function installRoleModelResolver(tool: AgentTool, model: string): void {
  Reflect.set(tool, 'resolveAgentDescriptor', async () => ({
    ok: true,
    source: 'role-store',
    systemPrompt: 'ROLE',
    model,
  }));
}

describe('AgentTool.tasks[].model / tasks[].name 透传（issue #543）', () => {
  beforeEach(() => {
    setAgentToolManager(() => [
      fakeTool('grep'),
      fakeTool('glob'),
      fakeTool('file_read'),
    ]);
  });

  afterEach(() => {
    setAgentToolManager(() => []);
  });

  test('逐任务 model/name 生效：引擎模型取 task.model，worker 台账行取 task.name', async () => {
    const tool = new AgentTool();
    const calls = installEngine(tool);
    installRoleModelResolver(tool, 'role-model');

    const result = await tool.execute({
      description: '批次',
      prompt: '总任务',
      tasks: [
        {
          id: 't1',
          description: '任务一',
          prompt: 'p1',
          subagent_type: 'architect',
          model: 'task-model',
          name: 'worker-custom',
        },
      ],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('task-model');

    const batchId = String(
      (result.metadata as Record<string, unknown>)['agentId']
    );
    const row = await getAgentRunStore().getRun(`${batchId}::t1`);
    expect(row).not.toBeNull();
    expect(row?.name).toBe('worker-custom');
  });

  test('缺省 model/name 行为不变：批次模型优先于角色模型，行名仍为 taskKey', async () => {
    const tool = new AgentTool();
    const calls = installEngine(tool);
    installRoleModelResolver(tool, 'role-model');

    const result = await tool.execute({
      description: '批次',
      prompt: '总任务',
      model: 'batch-model',
      tasks: [
        {
          id: 't2',
          description: '任务二',
          prompt: 'p2',
          subagent_type: 'architect',
        },
      ],
    });

    expect(calls[0].model).toBe('batch-model');
    const batchId = String(
      (result.metadata as Record<string, unknown>)['agentId']
    );
    const row = await getAgentRunStore().getRun(`${batchId}::t2`);
    expect(row?.name).toBe('t2');
  });
});
