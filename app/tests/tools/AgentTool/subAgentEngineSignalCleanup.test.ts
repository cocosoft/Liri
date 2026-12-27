/**
 * SubAgentEngine 外部取消监听器卸载回归（issue #850）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AIProvider, ChatResponse } from '@modules/ai';
import { resetAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import { SubAgentEngine } from '@openliri/tool-agent/AgentTool/SubAgentEngine';

function makeFakeSignal(): {
  signal: AbortSignal;
  listeners: Set<() => void>;
} {
  const listeners = new Set<() => void>();
  const signal = {
    aborted: false,
    addEventListener: (_type: string, fn: () => void) => {
      listeners.add(fn);
    },
    removeEventListener: (_type: string, fn: () => void) => {
      listeners.delete(fn);
    },
  } as unknown as AbortSignal;
  return { signal, listeners };
}

function makeProvider(chat: () => Promise<ChatResponse>): AIProvider {
  return {
    id: 'fake-provider',
    displayName: 'fake',
    chat,
    chatStream: async function* (): AsyncGenerator<
      string,
      ChatResponse,
      unknown
    > {
      return { content: '' } as ChatResponse;
    },
    listModels: async () => ['fake-model'],
    validateConfig: () => ({ valid: true, errors: [], warnings: [] }),
  };
}

describe('SubAgentEngine 外部 signal 监听器清理（issue #850）', () => {
  beforeEach(() => {
    resetAgentRunLedger();
  });

  afterEach(() => {
    resetAgentRunLedger();
  });

  test('成功完成后卸载外部 abort 监听器', async () => {
    const { signal, listeners } = makeFakeSignal();
    const engine = new SubAgentEngine({
      llmClientOverride: makeProvider(
        async () =>
          ({
            content: 'done',
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }) as unknown as ChatResponse
      ),
    });

    const result = await engine.execute({
      agentId: 'sig-ok',
      systemPrompt: 'P',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      toolInstances: new Map(),
      maxTurns: 1,
      model: 'fake-model',
      signal,
    });

    expect(result.completed).toBe(true);
    expect(listeners.size).toBe(0);
  });

  test('异常失败出口同样卸载外部 abort 监听器', async () => {
    const { signal, listeners } = makeFakeSignal();
    const engine = new SubAgentEngine({
      llmClientOverride: makeProvider(async () => {
        throw new Error('provider boom');
      }),
    });

    const result = await engine.execute({
      agentId: 'sig-fail',
      systemPrompt: 'P',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      toolInstances: new Map(),
      maxTurns: 1,
      model: 'fake-model',
      signal,
    });

    expect(result.completed).toBe(false);
    expect(listeners.size).toBe(0);
  });
});
