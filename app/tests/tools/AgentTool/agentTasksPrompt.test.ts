/**
 * AgentTool.tasks[].prompt 透传到 worker 输入回归（issue #523）。
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import type { Tool } from '../../../src/tools/types/Tool';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

function installEngine(tool: AgentTool): string[] {
  const prompts: string[] = [];
  Reflect.set(tool, 'engine', {
    execute: async (params: {
      messages?: Array<{ role?: string; content?: string }>;
    }) => {
      prompts.push(params.messages?.[0]?.content ?? '');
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
  return prompts;
}

describe('AgentTool.tasks[].prompt 透传（issue #523）', () => {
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

  test('tasks[].prompt 出现在 worker 输入中，且保留既有子任务锚点', async () => {
    const tool = new AgentTool();
    const prompts = installEngine(tool);

    await tool.execute({
      description: '批次',
      prompt: '总任务',
      tasks: [
        {
          id: 't1',
          description: '简短描述',
          prompt: 'DETAILED-TASK-PROMPT-523',
        },
      ],
    });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('你的子任务: 简短描述');
    expect(prompts[0]).toContain('DETAILED-TASK-PROMPT-523');
  });
});
