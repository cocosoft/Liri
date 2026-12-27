/**
 * SubAgentEngine 取消信号透传 LLM 请求回归（issue #970）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AIProvider, ChatResponse } from '@modules/ai';
import { resetAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import { SubAgentEngine } from '@openliri/tool-agent/AgentTool/SubAgentEngine';

describe('SubAgentEngine 中止信号透传（issue #970）', () => {
  beforeEach(() => {
    resetAgentRunLedger();
  });

  afterEach(() => {
    resetAgentRunLedger();
  });

  test('engine.abort 后 provider.chat 收到已中止 signal', async () => {
    let capturedSignal: AbortSignal | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const provider = {
      id: 'fake-provider',
      displayName: 'fake',
      chat: async (
        _messages: unknown,
        options?: { signal?: AbortSignal }
      ): Promise<ChatResponse> => {
        capturedSignal = options?.signal;
        startedResolve();
        await new Promise<void>((resolve, reject) => {
          if (options?.signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          const timer = setTimeout(resolve, 2000);
          options?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            },
            { once: true }
          );
          gate.then(() => {
            clearTimeout(timer);
            resolve();
          });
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
    const run = engine.execute({
      agentId: 'abort-signal-agent',
      systemPrompt: 'P',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      toolInstances: new Map(),
      maxTurns: 1,
      model: 'fake-model',
    });
    await started;
    expect(engine.abort('abort-signal-agent')).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    try {
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      release();
    }
    const result = await run;
    expect(result.completed).toBe(false);
  });
});
