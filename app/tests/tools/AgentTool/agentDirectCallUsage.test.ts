/**
 * 简单任务直调 tokenUsage 回传回归（issue #1209）。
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
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

describe('简单任务直调 tokenUsage（issue #1209）', () => {
  let originalRuntime: AiRuntimePort;
  let previousDisableFork: string | undefined;

  beforeEach(() => {
    originalRuntime = getAiRuntimePort();
    previousDisableFork = process.env['DISABLE_FORK_SUBAGENT'];
    process.env['DISABLE_FORK_SUBAGENT'] = 'true';
    resetAgentRunLedger();
    setAgentToolManager(() => []);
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

  function installProvider(usage: unknown): void {
    const provider = {
      id: 'fake-provider',
      displayName: 'fake-provider',
      chat: async () =>
        ({
          content: 'ok',
          ...(usage === undefined ? {} : { usage }),
        }) as unknown as ChatResponse,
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

  test('直调 provider usage 透出到 metadata.tokenUsage', async () => {
    installProvider({
      prompt_tokens: 5,
      completion_tokens: 7,
      total_tokens: 12,
    });
    const tool = new AgentTool();
    const result = await tool.execute({
      description: '简单任务',
      prompt: '做个简单事',
    });

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(
      (result.metadata as Record<string, unknown>)['tokenUsage']
    ).toEqual({
      promptTokens: 5,
      completionTokens: 7,
      totalTokens: 12,
    });
  });

  test('usage 缺 total_tokens 时用 prompt+completion 兜底', async () => {
    installProvider({ prompt_tokens: 4, completion_tokens: 6 });
    const tool = new AgentTool();
    const result = await tool.execute({
      description: '简单任务',
      prompt: '做个简单事',
    });

    expect(
      (result.metadata as Record<string, unknown>)['tokenUsage']
    ).toEqual({
      promptTokens: 4,
      completionTokens: 6,
      totalTokens: 10,
    });
  });
});
