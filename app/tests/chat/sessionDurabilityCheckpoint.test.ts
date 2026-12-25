/**
 * 语义耐久检查点（DSH session-checkpoint-policy 对齐）：
 * 模型请求与顶层工具执行前必须先把会话事件 flush 到持久层，失败即 fail-closed。
 */
import { describe, expect, it } from 'bun:test';
import {
  SessionDurabilityError,
  ensureSessionDurabilityBarrier,
} from '../../src/chat/manager/sessionDurabilityCheckpoint';
import { buildToolLoopContext } from '../../src/chat/orchestrator/streamMessageToolLoopContext';
import type { ChatOrchestratorHost } from '../../src/chat/orchestrator/ChatOrchestratorHost';


describe('sessionDurabilityCheckpoint', () => {
  it('先 flush 正文缓冲，再 flush 内核句柄', async () => {
    const calls: string[] = [];
    await ensureSessionDurabilityBarrier({
      sessionId: 's1',
      boundary: 'before_model_request',
      flushStreamBuffer: async () => {
        calls.push('text');
      },
      flush: async () => {
        calls.push('kernel');
      },
    });
    expect(calls).toEqual(['text', 'kernel']);
  });

  it('flush 失败时抛出 SessionDurabilityError（fail-closed）', async () => {
    await expect(
      ensureSessionDurabilityBarrier({
        sessionId: 's2',
        boundary: 'before_tool_execution',
        flushStreamBuffer: async () => {},
        flush: async () => {
          throw new Error('disk full');
        },
      })
    ).rejects.toBeInstanceOf(SessionDurabilityError);
  });

  it('工具执行前屏障顺序先于 host.executeTool', async () => {
    const order: string[] = [];
    const session = {
      id: 's3',
      metadata: {},
    } as never;
    const host = {
      MAX_TOOL_TURNS: 10,
      pendingInteractions: new Map(),
      messageService: {
        createToolResultMessage: () => ({}) as never,
        createAssistantMessage: () => ({}) as never,
      },
      getToolRegistry: () => ({ getToolSchemas: () => [] }),
      getLoopDetector: () => ({
        detect: () => ({ stuck: false }),
        recordToolCallOutcome: () => {},
        recordTurn: () => {},
        reset: () => {},
      }),
      ensureDurabilityBarrier: async () => {
        order.push('barrier');
      },
      executeTool: async () => {
        order.push('execute');
        return { toolUseID: 't', content: 'ok' };
      },
      getToolRegistryForExpand: () => [],
    } as unknown as ChatOrchestratorHost;
    const ctx = buildToolLoopContext({
      host,
      session,
      options: undefined,
      abortSignal: new AbortController().signal,
      streamingCheckpoint: {
        onToolCompleted: async () => undefined,
        suspend: async () => undefined,
      } as never,
      activeClient: {} as never,
      toolDefinitions: [],
      toolCallSeqMap: new Map(),
      toolResultRegistry: {
        storeResult: () => {},
        getCurrentRound: () => 0,
        nextRound: () => 1,
      } as never,
    });
    await ctx.executeTool({
      id: 'call-1',
      name: 'demo',
      arguments: {},
      sessionId: 's3',
    });
    expect(order).toEqual(['barrier', 'execute']);
  });
});
