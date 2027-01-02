/**
 * P1（#2975）：工具轮持续产出非可见 chunk 时，顶层仍须给用户可见进度心跳。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { ChatOrchestrator } from '../../../src/chat/orchestrator/ChatOrchestrator.js';
import { createTestHost, createTestSession } from './helpers.js';
import type { ChatOrchestratorHost } from '../../../src/chat/orchestrator/ChatOrchestrator.js';
import type { ChatResponse, ToolAwareClient } from '@modules/ai';
import * as createAgentLoopModule from '../../../src/chat/createAgentLoop.js';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function makeSlowLoop(): Record<string, unknown> {
  return {
    async *run(): AsyncGenerator<Record<string, unknown>, void, unknown> {
      for (let i = 0; i < 8; i++) {
        await sleep(20);
        yield { type: 'reasoning_start' };
      }
    },
    getHeartbeatData: () => ({
      completedToolNames: [],
      totalCompletedToolCount: 0,
    }),
    getPendingTodos: () => [],
    getAssistantMessage: () => ({ id: 'm', content: '', metadata: {} }),
    getTerminationTip: () => null,
    getTerminationReason: () => undefined,
    getLongTaskSignal: () => ({
      isLongTask: false,
      pendingTodoCount: 0,
      consumedTurns: 0,
    }),
    flushTerminalSettlement: async () => {},
  };
}

function createToolCallClient(): ToolAwareClient {
  return {
    streamMessage: () =>
      (async function* (): AsyncGenerator<never, ChatResponse, unknown> {
        return {
          content: '',
          role: 'assistant',
          id: '',
          tool_calls: [{ id: 'tc1', name: 'file_read', arguments: {} }],
        } as unknown as ChatResponse;
      })(),
    sendMessage: async () =>
      ({ content: '', role: 'assistant', id: '' }) as unknown as ChatResponse,
    getProviderId: () => 'test-provider',
    getBaseUrl: () => 'http://localhost:test',
  } as unknown as ToolAwareClient;
}

function makeHost(
  session?: ReturnType<typeof createTestSession>
): ChatOrchestratorHost {
  const llmClient = createToolCallClient();
  return createTestHost({
    ...(session ? { session } : {}),
    getLLMClient: () => llmClient,
    getClientForModel: () => llmClient,
    startRollbackRound: async () => {},
    endRollbackRound: async () => {},
    persistSessionMetadata: async () => {},
    onLongTaskSignal: (async () => {}) as never,
  });
}

describe('P1 #2975 长工具轮的用户可见心跳', () => {
  let restoreLoop: (() => void) | undefined;
  let previousHeartbeat: string | undefined;

  afterEach(() => {
    restoreLoop?.();
    restoreLoop = undefined;
    if (previousHeartbeat === undefined) {
      delete process.env['STREAM_HEARTBEAT_MS'];
    } else {
      process.env['STREAM_HEARTBEAT_MS'] = previousHeartbeat;
    }
  });

  it('仅产出非可见状态块时，超过心跳间隔仍补发“仍在运行”', async () => {
    previousHeartbeat = process.env['STREAM_HEARTBEAT_MS'];
    process.env['STREAM_HEARTBEAT_MS'] = '40';
    const spy = spyOn(
      createAgentLoopModule,
      'createChatAgentLoop'
    ).mockImplementation(() => makeSlowLoop() as never);
    restoreLoop = () => spy.mockRestore();

    const session = createTestSession({ id: 'hb-tool-progress' });
    const orch = new ChatOrchestrator({ host: makeHost(session) });
    const chunks: unknown[] = [];
    for await (const chunk of orch.streamMessage('测试', {
      sessionId: session.id,
    })) {
      chunks.push(chunk);
    }

    const heartbeats = chunks.filter((chunk) => {
      if (chunk === null || typeof chunk !== 'object') return false;
      const value = chunk as { type?: string; content?: string };
      return (
        value.type === 'status' && (value.content ?? '').includes('仍在运行')
      );
    });
    expect(heartbeats.length).toBeGreaterThan(0);
  });
});
