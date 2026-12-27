/**
 * router 内置代理类型归一回归（issue #806）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import { getAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import { AgentsListTool } from '@openliri/tool-agent';
import type { Tool } from '../../../src/tools/types/Tool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

describe('AgentTool router 类型归一（issue #806）', () => {
  beforeEach(() => {
    setAgentToolManager(() => [
      fakeTool('agent'),
      fakeTool('ask_user_question'),
      fakeTool('task_list'),
      fakeTool('task_stop'),
    ]);
  });

  afterEach(() => {
    setAgentToolManager(() => []);
  });

  test('subagent_type=router ⇒ metadata 与活跃台账类型均为 router', async () => {
    const tool = new AgentTool();
    Reflect.set(tool, 'engine', {
      execute: async () => ({
        output: 'router-ok',
        completed: true,
        timedOut: false,
      }),
      abort: () => true,
      ownerSessionId: () => undefined,
      getActiveAgents: () => [],
    });

    const result = await tool.execute({
      description: '分诊',
      prompt: '把任务分给合适角色',
      subagent_type: 'router',
    });
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    const meta = result.metadata as Record<string, unknown>;
    expect(meta['agentType']).toBe('router');
    const view = getAgentRunLedger().view(String(meta['agentId']));
    expect(view?.type).toBe('router');
  });

  test('agents_list type 枚举与 AgentType 对齐（含 router/custom/statusline-setup）', () => {
    const typeParam = new AgentsListTool().params.find(
      (p) => p.name === 'type'
    );
    expect(typeParam?.enum).toEqual(
      expect.arrayContaining(['router', 'custom', 'statusline-setup'])
    );
  });
});
