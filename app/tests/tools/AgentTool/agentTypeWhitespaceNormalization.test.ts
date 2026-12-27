/**
 * AgentTool 子代理类型空白归一回归（issue #871）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import { getAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import type { Tool } from '../../../src/tools/types/Tool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

describe('AgentTool 子代理类型空白归一（issue #871）', () => {
  beforeEach(() => {
    setAgentToolManager(() => [fakeTool('grep'), fakeTool('file_read')]);
  });

  afterEach(() => {
    setAgentToolManager(() => []);
  });

  test('subagent_type=" explore " ⇒ 归一为 explore 并保留探索代理提示词', async () => {
    const tool = new AgentTool();
    let capturedPrompt = '';
    Reflect.set(tool, 'engine', {
      execute: async (params: { systemPrompt: string }) => {
        capturedPrompt = params.systemPrompt;
        return { output: 'ok', completed: true, timedOut: false };
      },
      abort: () => true,
      ownerSessionId: () => undefined,
      getActiveAgents: () => [],
    });

    const result = await tool.execute({
      description: '探查',
      prompt: '看看代码结构',
      subagent_type: ' explore ',
    });
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    const meta = result.metadata as Record<string, unknown>;
    expect(meta['agentType']).toBe('explore');
    expect(getAgentRunLedger().view(String(meta['agentId']))?.type).toBe(
      'explore'
    );
    expect(capturedPrompt).toContain('探索代理');
  });
});
