/**
 * Swarm worker 角色定义侧 allowedTools 白名单回归（issue #833）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import type { Tool } from '../../../src/tools/types/Tool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

describe('Swarm worker 角色工具白名单（issue #833）', () => {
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

  test('router 白名单与只读类别池无交集 ⇒ 空池 fail-closed，不调用引擎', async () => {
    const tool = new AgentTool();
    let engineCalls = 0;
    Reflect.set(tool, 'engine', {
      execute: async () => {
        engineCalls++;
        return { output: 'should-not-run', completed: true, timedOut: false };
      },
      abort: () => true,
      ownerSessionId: () => undefined,
      getActiveAgents: () => [],
    });

    const result = await tool.execute({
      description: '分诊批次',
      prompt: '总任务',
      tasks: [
        {
          id: 't1',
          description: '分诊任务',
          prompt: '判断该派给谁',
          subagent_type: 'router',
        },
      ],
    });

    expect(engineCalls).toBe(0);
    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect((result.metadata as Record<string, unknown>)['completed']).toBe(
      false
    );
  });
});
