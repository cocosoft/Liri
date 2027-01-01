/**
 * 2026-12-11：非流式 `sendMessage` 的**会话状态机收尾理由必须如实**。
 *
 * 修复前 `finally` 一律 `finish('sendMessage完成')` —— 异常/降级/中止路径都被审计成"完成"，
 * 与同轮已写的错误正文自相矛盾。现按 成功 / 失败 / 中止 三分：
 *  - 成功：`sendMessage完成`
 *  - 真失败：`sendMessage失败`
 *  - 预期中断（客户端断开 / 用户停止，判据 = `isAbortReason` 或本轮取消源已 abort）：
 *    `sendMessage已中止` —— 中止不是失败，说成"失败"会把"已按请求停止"误报成"服务出错"。
 *
 * 负向对照：中止用例同时断言**不得**落到"失败"分支（证明判据真的分家，而非都写同一个值）。
 */
import { describe, expect, it } from 'bun:test';
import { SessionStateMachine } from '@openliri/infra/state/session/SessionStateMachine';
import { ChatOrchestrator } from '../../../src/chat/orchestrator/ChatOrchestrator.js';
import type { ChatOrchestratorHost } from '../../../src/chat/orchestrator/ChatOrchestrator.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { Message } from '@modules/session/types/message.js';
import type { ToolAwareClient } from '@modules/ai';

const SESSION_ID = 'sess-machine-finish-reason';

/** 首响应含 tool_calls ⇒ 进入 TAOR 委托路径（收尾必经过 `finally`） */
const TOOL_CALL_RESPONSE = {
  content: '好的',
  stop_reason: 'tool_calls',
  tool_calls: [{ id: 'tc1', name: 'noop_tool', arguments: '{}' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
  model: 'test-model',
};

function createHost(opts: {
  machine: SessionStateMachine;
  sendMessage: () => Promise<Record<string, unknown>>;
}): ChatOrchestratorHost {
  const session = {
    id: SESSION_ID,
    messages: [],
    metadata: {},
    state: {},
  } as unknown as ChatSession;
  const client = {
    sendMessage: opts.sendMessage,
    getProviderId: () => 'test-provider',
    streamMessage: async function* (): AsyncGenerator<string> {
      yield '';
    },
  } as unknown as ToolAwareClient;
  const taorLoop = {
    reset: () => {},
    abort: async () => {},
    seedPendingToolCalls: () => {},
    runCollect: async () => ({
      turnCount: 1,
      totalTokens: 0,
      stopReason: 'completed',
    }),
  };

  return {
    chatSessions: new Map([[session.id, session]]),
    sessionMutexes: new Map(),
    sessionAbortControllers: new Map(),
    currentSessionIdRef: { get: () => session.id },
    pendingInteractions: new Map(),
    toolRoundCount: 0,
    incrementToolRoundCount: () => {},
    executingPlan: false,
    withExecutingPlan: async <T>(_f: boolean, fn: () => Promise<T>) => fn(),
    ENABLE_TELEMETRY: false,
    ENABLE_PLAN_DRIVEN_LOOP: true,
    MAX_TOOL_TURNS: 30,
    messageService: {
      createUserMessage: (c: string) =>
        ({ id: 'u1', role: 'user', content: c }) as unknown as Message,
      createAssistantMessage: (c: string) =>
        ({
          id: 'a1',
          role: 'assistant',
          content: c,
          metadata: {},
        }) as unknown as Message,
    } as unknown as ChatOrchestratorHost['messageService'],
    sessionLifecycle: {
      getOrLoadSession: async () => session,
    } as unknown as ChatOrchestratorHost['sessionLifecycle'],
    hookChainManager: {
      execute: async () => ({ before: [], after: [] }),
    } as unknown as ChatOrchestratorHost['hookChainManager'],
    unifiedTracker: {
      checkBeforeRequest: async () => ({
        ratio: 0,
        shouldCompact: false,
        shouldWarn: false,
      }),
      recordCompaction: () => {},
    } as unknown as ChatOrchestratorHost['unifiedTracker'],
    imageContextService: {
      confirmedPaths: [],
      registerImagePaths: () => {},
    } as unknown as ChatOrchestratorHost['imageContextService'],
    checkpointService: {} as ChatOrchestratorHost['checkpointService'],
    memoryManager: null,
    summarizer: null,
    pdcaLauncher: null,
    getLoopDetector:
      (() => ({})) as unknown as ChatOrchestratorHost['getLoopDetector'],
    getLLMClient: () => client,
    getClientForModel: () => client,
    getToolRegistry: () => null,
    buildToolDefinitions: (schemas: unknown[]) => schemas as never,
    recordToolsSnapshot: () => {},
    emitMessageProjection: () => Promise.resolve(),
    appendStreamEvent: async () => ({ ok: true, tailSeq: 0 }),
    getStreamTailSeq: async () => 0,
    getStreamMaxTurn: async () => 0,
    getSessionMachine: () => opts.machine,
    getOrAssembleSystemPrompt: async () => 'system prompt',
    extractFilePathsFromText: () => [],
    extractMemoryFromChat: async () => {},
    recordChatResponseUsage: () => {},
    sanitizeApiMessages: () => {},
    truncateApiMessages: async () => {},
    persistTurnSummary: () => {},
    flushPendingPersists: async () => {},
    shouldUseTAORLoop: () => true,
    getOrCreateTAORLoop: () => taorLoop,
    buildTAORContext: () => ({}),
    executeTool: async () => ({ status: 'success', result: '' }),
    executeStepPrompt: async () => {},
    executePlanSteps: async () => {},
    triggerCouncilDebate: async () => {},
    sendMessageDowngradePath: async () => ({}) as Message,
    shouldTriggerCouncil: () => false,
    triggerCouncilDebateAsync: async () => {},
    endTurnTelemetry: () => {},
    onTurnEnd: undefined,
    updateMessageBlocks: async () => {},
    consumePendingResumeIntent: () => false,
  } as unknown as ChatOrchestratorHost;
}

async function finishReasonsFor(
  sendMessage: () => Promise<Record<string, unknown>>
): Promise<string[]> {
  const machine = new SessionStateMachine(SESSION_ID);
  const orch = new ChatOrchestrator({
    host: createHost({ machine, sendMessage }),
  });
  await orch.sendMessage('hi', { sessionId: SESSION_ID });
  return machine
    .getHistory()
    .map((record) => record.reason)
    .filter((reason): reason is string => typeof reason === 'string');
}

describe('非流式 sendMessage 的状态机收尾理由', () => {
  it('正常完成 ⇒ sendMessage完成（既有行为不变）', async () => {
    const reasons = await finishReasonsFor(async () => TOOL_CALL_RESPONSE);

    expect(reasons).toContain('sendMessage完成');
    expect(reasons).not.toContain('sendMessage失败');
  });

  it('真失败 ⇒ sendMessage失败（不得再谎报"完成"）', async () => {
    const reasons = await finishReasonsFor(async () => {
      throw new Error('provider exploded');
    });

    expect(reasons).toContain('sendMessage失败');
    expect(reasons).not.toContain('sendMessage完成');
  });

  it('预期中断（AbortError）⇒ sendMessage已中止（中止 ≠ 失败）', async () => {
    const reasons = await finishReasonsFor(async () => {
      const abort = new Error('aborted by user');
      abort.name = 'AbortError';
      throw abort;
    });

    expect(reasons).toContain('sendMessage已中止');
    expect(reasons).not.toContain('sendMessage失败');
  });
});
