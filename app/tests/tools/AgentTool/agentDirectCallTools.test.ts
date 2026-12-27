/**
 * 简单任务直调路径 tools/tool_calls 回归（issue #1113）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AIProvider, ChatResponse } from '@modules/ai';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import { resetAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import {
  getAiRuntimePort,
  registerAiRuntimePort,
  type AiRuntimePort,
} from '@openliri/infra/utils/aiContract/runtimePort';
import type { Tool } from '../../../src/tools/types/Tool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

describe('简单任务直调路径 tools/tool_calls（issue #1113）', () => {
  let originalRuntime: AiRuntimePort;
  let previousDisableFork: string | undefined;

  beforeEach(() => {
    originalRuntime = getAiRuntimePort();
    previousDisableFork = process.env['DISABLE_FORK_SUBAGENT'];
    process.env['DISABLE_FORK_SUBAGENT'] = 'true';
    resetAgentRunLedger();
    setAgentToolManager(() => [fakeTool('grep'), fakeTool('file_read')]);
  });

  afterEach(() => {
    registerAiRuntimePort(originalRuntime);
    if (previousDisableFork === undefined) {
      delete process.env['DISABLE_FORK_SUBAGENT'];
    } else {
      process.env['DISABLE_FORK_SUBAGENT'] = previousDisableFork;
    }
    setAgentToolManager(() => []);
    resetAgentRunLedger();
  });

  function installProvider(
    chat: (options: Record<string, unknown>) => Promise<ChatResponse>
  ): void {
    const provider = {
      id: 'fake-provider',
      displayName: 'fake-provider',
      chat: async (
        _messages: unknown,
        options?: Record<string, unknown>
      ) => chat(options ?? {}),
      chatStream: async function* () {
        return { content: '' } as ChatResponse;
      },
      listModels: async () => ['chat-model'],
      validateConfig: () => ({ valid: true, errors: [], warnings: [] }),
    } as unknown as AIProvider;
    registerAiRuntimePort({
      ...originalRuntime,
      resolveModelRoute: async () => 'chat-model',
      providerRegistry: {
        get: () => provider,
        getByModel: (model: string) =>
          model === 'chat-model' ? provider : undefined,
        getDefaultProvider: () => provider,
      },
    });
  }

  test('直调 chat 不传入 tools', async () => {
    let captured: Record<string, unknown> | undefined;
    installProvider(async (options) => {
      captured = options;
      return {
        content: 'ok',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      } as unknown as ChatResponse;
    });

    const tool = new AgentTool();
    const result = await tool.execute({
      description: '简单任务',
      prompt: '做个简单事',
    });

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(captured).toBeDefined();
    expect(captured?.['tools']).toBeUndefined();
  });

  test('provider 返回 tool_calls ⇒ 直调 fail-closed 不报成功', async () => {
    installProvider(async () => {
      return {
        content: '',
        tool_calls: [{ id: 'tc-1', name: 'grep', arguments: {} }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      } as unknown as ChatResponse;
    });

    const tool = new AgentTool();
    const result = await tool.execute({
      description: '简单任务',
      prompt: '做个简单事',
    });

    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect((result.metadata as Record<string, unknown>)['completed']).toBe(
      false
    );
    expect(String(result.error)).toContain('tool_calls');
  });
});
