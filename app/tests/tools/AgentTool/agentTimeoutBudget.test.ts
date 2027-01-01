// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * #2935 / O0-2：agent 超时预算同源（AgentTool ⇄ SubAgentEngine ⇄ 外部包装器）。
 *
 * 锁定：
 *  1. AgentTool 校验 `timeoutMs` 入参；非法值 fail-closed；
 *  2. AgentTool 把解析后的预算（入参 > settings.agentTimeoutMs > env > 600s，夹紧 [1s,24h]）
 *     透传给 SubAgentEngine.execute；
 *  3. SubAgentEngine 尊重请求级 `timeoutMs`，超时后以 timeoutSource=agent_engine 如实归因。
 */
import { afterEach, describe, expect, test, spyOn } from 'bun:test';
import { configManager } from '@openliri/infra/config';
import {
  ABSOLUTE_SHELL_TIMEOUT_CAP_MS,
  AGENT_TIMEOUT_SETTINGS_KEY,
  DEFAULT_AGENT_TOOL_TIMEOUT_MS,
  SHELL_TIMEOUT_GRACE_MS,
} from '@openliri/infra/config/shellTimeoutPolicy';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';
import { SubAgentEngine } from '@openliri/tool-agent/AgentTool/SubAgentEngine';
import { resetAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import type { AIProvider, ChatResponse } from '@modules/ai';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()!();
  resetAgentRunLedger();
});

function makeTool(): AgentTool {
  return new AgentTool();
}

async function captureEngineRequest(inputExtra: Record<string, unknown>): Promise<{
  timeoutMs?: number;
}> {
  const tool = makeTool();
  const engine = tool.getEngine();
  let timeoutMs: number | undefined;
  const execSpy = spyOn(engine, 'execute').mockImplementation(
    async (request: { timeoutMs?: number }) => {
      timeoutMs = request.timeoutMs;
      return {
        output: 'ok',
        completed: true,
        tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      } as never;
    }
  );
  const poolSpy = spyOn(
    tool as unknown as {
      getInheritableToolPool: (options?: unknown) => unknown[];
    },
    'getInheritableToolPool'
  ).mockReturnValue([]);
  restores.push(
    () => execSpy.mockRestore(),
    () => poolSpy.mockRestore()
  );
  await (
    tool as unknown as {
      runWithEngine: (...args: unknown[]) => Promise<unknown>;
    }
  ).runWithEngine(
    { description: 'd', prompt: 'p', ...inputExtra },
    'agent-timeout',
    'system prompt',
    false,
    undefined,
    null,
    [],
    { sessionId: 'sess-timeout' } as unknown as ToolUseContext,
    false,
    [],
    []
  );
  return { timeoutMs };
}

describe('AgentTool 超时预算（#2935 / O0-2）', () => {
  test('validateInput：非法 timeoutMs fail-closed', () => {
    const tool = makeTool();
    expect(
      tool.validateInput({ description: 'd', prompt: 'p', timeoutMs: 0 })
        .result
    ).toBe(false);
    expect(
      tool.validateInput({ description: 'd', prompt: 'p', timeoutMs: -1 })
        .result
    ).toBe(false);
    expect(
      tool.validateInput({ description: 'd', prompt: 'p', timeoutMs: 'abc' })
        .result
    ).toBe(false);
    expect(
      tool.validateInput({ description: 'd', prompt: 'p', timeoutMs: 60_000 })
        .result
    ).toBe(true);
  });

  test('默认预算 = 600s 并透传给引擎', async () => {
    configManager.deleteConfigValue(AGENT_TIMEOUT_SETTINGS_KEY);
    const { timeoutMs } = await captureEngineRequest({});
    expect(timeoutMs).toBe(DEFAULT_AGENT_TOOL_TIMEOUT_MS);
  });

  test('settings.agentTimeoutMs 生效；入参 timeoutMs 覆盖设置；超上限被夹紧', async () => {
    const prev = configManager.getConfigValue(AGENT_TIMEOUT_SETTINGS_KEY);
    restores.push(() => {
      if (prev === undefined) {
        configManager.deleteConfigValue(AGENT_TIMEOUT_SETTINGS_KEY);
      } else {
        configManager.setConfigValue(AGENT_TIMEOUT_SETTINGS_KEY, prev);
      }
    });
    configManager.setConfigValue(AGENT_TIMEOUT_SETTINGS_KEY, 90_000);
    expect((await captureEngineRequest({})).timeoutMs).toBe(90_000);
    expect(
      (await captureEngineRequest({ timeoutMs: 120_000 })).timeoutMs
    ).toBe(120_000);
    expect(
      (await captureEngineRequest({ timeoutMs: 999_999_999 })).timeoutMs
    ).toBe(ABSOLUTE_SHELL_TIMEOUT_CAP_MS - SHELL_TIMEOUT_GRACE_MS);
  });
});

describe('SubAgentEngine 请求级超时预算（#2935 / O0-2）', () => {
  test('request.timeoutMs 优先于引擎配置；超时以 timeoutSource=agent_engine 归因并中止底层', async () => {
    let providerSignal: AbortSignal | undefined;
    const provider = {
      id: 'fake-provider',
      displayName: 'fake',
      chat: async (
        _messages: unknown,
        options?: { signal?: AbortSignal }
      ): Promise<ChatResponse> => {
        providerSignal = options?.signal;
        await new Promise<void>((_resolve, reject) => {
          if (options?.signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          options?.signal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true }
          );
        });
        return { content: 'late' } as ChatResponse;
      },
      chatStream: async function* (): AsyncGenerator<
        string,
        ChatResponse,
        unknown
      > {
        return { content: '' } as ChatResponse;
      },
      listModels: async () => ['fake-model'],
      validateConfig: () => ({ valid: true, errors: [], warnings: [] }),
    } as unknown as AIProvider;

    const engine = new SubAgentEngine({
      llmClientOverride: provider,
      timeoutMs: 60_000,
    });
    const started = Date.now();
    const result = await engine.execute({
      agentId: 'timeout-budget-agent',
      systemPrompt: 'P',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      toolInstances: new Map(),
      maxTurns: 1,
      model: 'fake-model',
      timeoutMs: 40,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.completed).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.error).toContain('timeoutSource=agent_engine');
    expect(result.error).toContain('40ms');
    expect(providerSignal?.aborted).toBe(true);
  });
});
